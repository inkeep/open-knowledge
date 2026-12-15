import type { HocuspocusProvider } from '@hocuspocus/provider';
import { useLingui } from '@lingui/react/macro';
import {
  createContext,
  type ReactNode,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { EntityName } from '@/components/entity-name';
import { getEditorForDoc } from '@/editor/active-editor';
import { currentDocumentIndex } from '@/editor/page-list-cache';
import { publicApiBrainId } from '@/lib/brain-capabilities';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { chunkLoadCopy } from '@/lib/chunk-load-copy';
import { isChunkLoadError } from '@/lib/chunk-load-error';
import { hashFromListedDoc, navigateToHash } from '@/lib/doc-hash';
import {
  clientOutdatedGuidance,
  gatewayFailureGuidance,
  unreadableAnswerGuidance,
} from '@/lib/public-api-guidance';
import { abortableDelay } from '@/lib/publish/abortable-delay';
import { drawDiagrams } from '@/lib/publish/diagrams';
import type { PageSummary } from '@/lib/publish/page-summary';
import { summaryOnDemand } from '@/lib/publish/page-summary-loader';
import {
  publishPage,
  readPageForDocument,
  readSnapshot,
  type SiteFailureReason,
  type SitePage,
  type SiteResult,
  type SiteSnapshot,
  unpublishPage,
  waitForSnapshot,
} from '@/lib/publish/site-api';
import { unpublishOutcomeOf } from '@/lib/publish/unpublish-outcome';
import { toDate } from '@/lib/time';
import { type ToastId, toast } from '@/lib/toast';
import {
  type AwaitedBuild,
  adoptsBuild,
  type BuildWarnings,
  IDLE_ATTEMPT,
  isPublishing,
  type PublishAttempt,
  type PublishAttemptEvent,
  type PublishFailure,
  type PublishMode,
  type RequestFailure,
  type WaitUnconfirmed,
} from './publish-attempt-state';
import {
  attemptOf,
  createPublishSiteStore,
  type PublicationPage,
  pageReadOf,
  publishAccessOf,
  readVersionOf,
  type SiteReadState,
  UNREAD_SITE,
} from './publish-site-state';
import { recordPublishTransition } from './publish-telemetry';

async function drawCardOnDemand(title: string, description: string): Promise<string> {
  const { drawCard } = await import('@/lib/publish/card');
  return drawCard(title, description);
}

const REWAIT_FIRST_MS = 30_000;
const REWAIT_MAX_MS = 300_000;
const REWAIT_TOTAL_MS = 75 * 60_000;

interface ObservedPage {
  readers: number;
  readonly controller: AbortController;
  appliedRead: SiteReadState | undefined;
}

export type UnpublishOutcome = 'unpublished' | 'still-live' | 'unconfirmed' | 'not-done';

type RewaitPause =
  | { readonly kind: 'running' }
  | { readonly kind: 'woken' }
  | { readonly kind: 'paused'; readonly cancel: () => void };

interface RewaitLatch {
  readonly docId: string;
  pause(ms: number, signal: AbortSignal): Promise<void>;
  wake(): void;
}

function rewaitLatch(docId: string): RewaitLatch {
  let state: RewaitPause = { kind: 'running' };
  return {
    docId,
    pause(ms, signal) {
      if (state.kind === 'woken') {
        state = { kind: 'running' };
        return Promise.resolve();
      }
      return abortableDelay(ms, signal, (cancel) => {
        state = { kind: 'paused', cancel };
      }).then(() => {
        state = { kind: 'running' };
      });
    },
    wake() {
      if (state.kind === 'paused') state.cancel();
      else state = { kind: 'woken' };
    },
  };
}

function isUnpublished(page: PublicationPage | null): boolean {
  return page?.status === 'unpublished' || page?.status === 'taken_down';
}

function isLivePage(page: PublicationPage | null): boolean {
  return (
    page !== null &&
    page.liveSnapshotId !== null &&
    !isUnpublished(page) &&
    page.status !== 'failed'
  );
}

type DetailsToastId = ToastId;

const shownDetailsToasts = new Map<string, DetailsToastId>();

function forgetDetailsToast(docId: string, toastId: DetailsToastId): boolean {
  return shownDetailsToasts.get(docId) === toastId && shownDetailsToasts.delete(docId);
}

function dismissDetailsToast(docId: string): void {
  const toastId = shownDetailsToasts.get(docId);
  if (toastId === undefined) return;
  shownDetailsToasts.delete(docId);
  toast.clear(toastId);
}

registerBrainScopeReset(() => {
  for (const toastId of shownDetailsToasts.values()) toast.clear(toastId);
  shownDetailsToasts.clear();
});

function runningBuildOf(
  brainId: string | null,
  page: PublicationPage | null,
  docName: string,
): AwaitedBuild | null {
  if (brainId === null || page === null) return null;
  if (page.status !== 'publishing' || page.lastSnapshotId === null) return null;
  return {
    brainId,
    pageId: page.id,
    snapshotId: page.lastSnapshotId,
    mode: page.liveSnapshotId === null ? 'page' : 'changes',
    pageTitle: page.title || docName,
    docName,
  };
}

function rewaitDelay(round: number): number {
  const ceiling = Math.min(REWAIT_FIRST_MS * 2 ** round, REWAIT_MAX_MS);
  return ceiling / 2 + Math.random() * (ceiling / 2);
}

type WatchEnd =
  | { readonly kind: 'live'; readonly warnings: BuildWarnings }
  | { readonly kind: 'failed'; readonly errorCode: string | null }
  | { readonly kind: 'unconfirmed'; readonly cause: WaitUnconfirmed }
  | { readonly kind: 'aborted' };

const ABORTED: WatchEnd = { kind: 'aborted' };

const UNCONFIRMED_WAIT_LOG: Readonly<Record<WaitUnconfirmed, string>> = {
  'site-unreadable': 'the site could not be read',
  'build-not-running': 'the page no longer shows the build running',
  'wait-allowance-spent': 'the build ran past the wait allowance',
};

function endedUnconfirmed(
  target: AwaitedBuild,
  cause: WaitUnconfirmed,
  evidence: Readonly<Record<string, string | number | null>>,
): WatchEnd {
  console.warn(`[publish] the wait for a build ended unconfirmed: ${UNCONFIRMED_WAIT_LOG[cause]}`, {
    brainId: target.brainId,
    snapshotId: target.snapshotId,
    ...evidence,
  });
  return { kind: 'unconfirmed', cause };
}

async function recoveredWarnings(
  target: AwaitedBuild,
  signal: AbortSignal,
): Promise<BuildWarnings> {
  const confirmed = await readSnapshot(target.brainId, target.snapshotId, signal);
  if (confirmed.ok) return confirmed.value.warnings ?? [];
  if (!signal.aborted)
    console.warn(
      '[publish] the warnings of a live build could not be read',
      confirmed.reason,
      confirmed.status ?? 'no status',
    );
  return 'unread';
}

async function watchUntilSettled(
  target: AwaitedBuild,
  docId: string,
  signal: AbortSignal,
  latch: RewaitLatch,
  {
    refresh,
    confirm,
  }: {
    readonly refresh: (
      docId: string,
      signal: AbortSignal,
    ) => Promise<SiteResult<SitePage | null> | undefined>;
    readonly confirm: (url: string) => void;
  },
): Promise<WatchEnd> {
  let startedAt = Date.now();
  const noteRead = (snapshot: SiteSnapshot) => {
    const at = toDate(snapshot.startedAt)?.getTime();
    if (at !== undefined) startedAt = Math.min(startedAt, at);
  };
  for (let round = 0; ; round += 1) {
    const settled = await waitForSnapshot(target.brainId, target.snapshotId, signal, noteRead);
    if (signal.aborted) return ABORTED;
    if (settled.ok && settled.value.status === 'ready' && settled.value.url !== null)
      confirm(settled.value.url);
    const answer = await refresh(docId, signal);
    if (signal.aborted) return ABORTED;
    if (settled.ok)
      return settled.value.status === 'ready'
        ? { kind: 'live', warnings: settled.value.warnings ?? [] }
        : { kind: 'failed', errorCode: settled.value.errorCode };
    const current = answer?.ok ? answer.value : null;
    if (current?.liveSnapshotId === target.snapshotId) {
      const warnings = await recoveredWarnings(target, signal);
      return signal.aborted ? ABORTED : { kind: 'live', warnings };
    }
    if (!answer?.ok)
      return endedUnconfirmed(target, 'site-unreadable', {
        reason: answer?.reason ?? 'no project',
        status: answer?.status ?? null,
      });
    if (current?.status !== 'publishing' || current.lastSnapshotId !== target.snapshotId)
      return endedUnconfirmed(target, 'build-not-running', {
        pageStatus: current?.status ?? null,
        pageLastSnapshotId: current?.lastSnapshotId ?? null,
      });
    const elapsed = Date.now() - startedAt;
    if (elapsed >= REWAIT_TOTAL_MS)
      return endedUnconfirmed(target, 'wait-allowance-spent', {
        minutesElapsed: Math.round(elapsed / 60_000),
      });
    await latch.pause(rewaitDelay(round), signal);
    if (signal.aborted) return ABORTED;
  }
}

export function usePublishCopy() {
  const { t } = useLingui();
  const ownersOnly = t`Only brain owners can publish this page.`;
  const unavailable = t`Publishing is unavailable right now. Try again in a moment.`;

  const messageForReason = (reason: SiteFailureReason): string => {
    switch (reason) {
      case 'forbidden':
        return ownersOnly;
      case 'unauthenticated':
        return t`Sign in again to publish this page.`;
      case 'publish-in-progress':
        return t`Another publish of this brain is still running. Try again in a moment.`;
      case 'unavailable':
      case 'unreachable':
        return unavailable;
      case 'client-outdated':
        return clientOutdatedGuidance();
      case 'gateway':
        return gatewayFailureGuidance();
      case 'unreadable':
        return unreadableAnswerGuidance();
      case 'unconfirmed':
        return t`Could not confirm the change. Check the page's publish status before trying again.`;
      case 'not-found':
      case 'request-failed':
        return t`The publish did not finish. Try again.`;
      default: {
        const exhaustive: never = reason;
        return exhaustive;
      }
    }
  };

  const messageForRead = (reason: SiteFailureReason): string => {
    switch (reason) {
      case 'unauthenticated':
        return t`Sign in again to publish this page.`;
      case 'client-outdated':
        return clientOutdatedGuidance();
      case 'gateway':
        return gatewayFailureGuidance();
      case 'unreadable':
        return unreadableAnswerGuidance();
      default:
        return unavailable;
    }
  };

  const messageForBuild = (code: string): string => {
    switch (code) {
      case 'document_missing':
      case 'document_closed':
        return t`The document could not be read.`;
      case 'page_refused':
        return t`This page cannot be published as written.`;
      case 'publish_unavailable':
        return t`Publishing is not set up for this brain yet. Contact support@inkeep.com, then publish again.`;
      case 'snapshot_stale':
        return t`The page changed while it was being built. Try again.`;
      case 'render_failed':
        return t`This page could not be rendered as written. Edit the page, then publish it again.`;
      case 'activation_expired':
        return t`The build finished, but the page did not go live in time. Try again.`;
      case 'batch_limit':
        return t`The build was interrupted. Try again.`;
      case 'asset_copy_failed':
        return t`A file on this page could not be copied. Check that every file the page shows still exists, then publish again.`;
      default:
        return t`The publish did not finish. Try again.`;
    }
  };

  const messageForUnpublish = (reason: SiteFailureReason): string => {
    switch (reason) {
      case 'forbidden':
        return t`You can't unpublish this page.`;
      case 'unauthenticated':
        return t`Sign in again to unpublish this page.`;
      case 'unavailable':
      case 'unreachable':
        return t`Unpublishing is unavailable right now. Try again in a moment.`;
      case 'not-found':
      case 'request-failed':
        return t`Could not unpublish the page. Try again.`;
      default:
        return messageForReason(reason);
    }
  };

  const messageForFailure = (failure: PublishFailure): string => {
    switch (failure.kind) {
      case 'refused':
        return messageForReason(failure.reason);
      case 'not-sent':
        return messageForReason('request-failed');
      case 'app-outdated':
        return chunkLoadCopy().summary;
      case 'build-failed':
        return messageForBuild(failure.errorCode ?? '');
      default:
        return failure satisfies never;
    }
  };

  return {
    ownersOnly,
    ownersOnlyUnpublish: t`Only brain owners can unpublish this page.`,
    unconfirmed: messageForReason('unconfirmed'),
    messageForReason,
    messageForUnpublish,
    messageForRead,
    messageForFailure,
  };
}

function usePublishSiteState() {
  const { t } = useLingui();
  const copy = usePublishCopy();
  const brainId = publicApiBrainId();
  const [store] = useState(() => createPublishSiteStore({ onTransition: recordPublishTransition }));
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [detailsFor, setDetailsFor] = useState<string | null>(null);
  const readSequence = useRef(0);
  const openPages = useRef(new Map<string, ObservedPage>());
  const runs = useRef(0);
  const latches = useRef(new Map<string, RewaitLatch>());
  const lifetime = useRef<AbortController | null>(null);
  const shownTab = useRef<string | null>(null);

  const lifetimeSignal = (): AbortSignal => {
    const held = lifetime.current;
    if (held !== null) return held.signal;
    const controller = new AbortController();
    lifetime.current = controller;
    return controller.signal;
  };

  useEffect(() => {
    if (brainId === null) return;
    return () => {
      lifetime.current?.abort();
      lifetime.current = null;
    };
  }, [brainId]);

  const sendAttempt = (docId: string, event: PublishAttemptEvent) => {
    const from = attemptOf(store.getSnapshot(), docId);
    const to = attemptOf(store.send({ kind: 'attempt', docId, event }), docId);
    return { to, moved: from !== to };
  };

  const refresh = async (docId: string, signal?: AbortSignal) => {
    if (brainId === null) return undefined;
    const page = openPages.current.get(docId);
    if (page === undefined) return readPageForDocument(brainId, docId, signal);
    page.appliedRead = undefined;
    readSequence.current += 1;
    const read = readSequence.current;
    store.send({ kind: 'page-read-started', docId, read });
    const answer = await readPageForDocument(brainId, docId, signal);
    if (signal?.aborted) {
      store.send({ kind: 'page-read-abandoned', docId, read });
      return undefined;
    }
    const before = store.getSnapshot();
    const after = store.send({ kind: 'page-read-answered', docId, read, answer });
    if (answer.ok && after !== before) page.appliedRead = pageReadOf(after, docId);
    return answer;
  };

  const observePage = (docId: string) => {
    let page = openPages.current.get(docId);
    if (page === undefined) {
      page = { readers: 0, controller: new AbortController(), appliedRead: undefined };
      openPages.current.set(docId, page);
      void refresh(docId, page.controller.signal);
    }
    page.readers++;
    return () => {
      page.readers--;
      if (page.readers > 0) return;
      openPages.current.delete(docId);
      page.controller.abort();
      store.send({ kind: 'page-closed', docId });
    };
  };

  const outcomeDetail = (pageTitle: string, reason: string) => (
    <>
      <span className="block">
        <EntityName>{pageTitle}</EntityName>
      </span>
      <span className="block">{reason}</span>
    </>
  );

  const reportFailure = (pageTitle: string, failure: PublishFailure) => {
    toast.show({
      title: t`Could not publish the page`,
      tone: 'error',
      description: outcomeDetail(pageTitle, copy.messageForFailure(failure)),
    });
  };

  const reportUnconfirmed = (pageTitle: string) => {
    toast.show({
      title: copy.unconfirmed,
      tone: 'warning',
      description: <EntityName>{pageTitle}</EntityName>,
    });
  };

  const reportLive = (id: string, build: AwaitedBuild, warnings: BuildWarnings) => {
    const heading = build.mode === 'changes' ? t`Page updated` : t`Page published`;
    const unseen =
      warnings !== 'unread' && warnings.length > 0 && shownTab.current !== build.docName;
    dismissDetailsToast(id);
    if (!unseen) {
      toast.show({
        title: heading,
        tone: 'success',
        description: <EntityName>{build.pageTitle}</EntityName>,
      });
      return;
    }
    const showDetails = () => {
      if (!forgetDetailsToast(id, toastId)) return;
      setDetailsFor(build.docName);
      const hash = hashFromListedDoc(currentDocumentIndex(), build.docName);
      if (hash !== null) navigateToHash(hash);
    };
    const toastId = toast.show({
      title: heading,
      tone: 'success',
      description: <EntityName>{build.pageTitle}</EntityName>,
      lifetime: { kind: 'until-closed' },
      actions: { main: { kind: 'page', label: t`Show details`, onSelect: showDetails } },
      onDismiss: () => {
        forgetDetailsToast(id, toastId);
      },
    });
    shownDetailsToasts.set(id, toastId);
  };

  const reportSettled = (id: string, build: AwaitedBuild, to: PublishAttempt) => {
    switch (to.kind) {
      case 'live':
        reportLive(id, build, to.warnings);
        return;
      case 'failed':
        reportFailure(build.pageTitle, to.failure);
        return;
      case 'unconfirmed':
        reportUnconfirmed(build.pageTitle);
        return;
      case 'idle':
      case 'preparing':
      case 'building':
        return;
      default:
        return to satisfies never;
    }
  };

  const settleWatch = (
    id: string,
    build: AwaitedBuild,
    end: Exclude<WatchEnd, { readonly kind: 'aborted' }>,
  ) => {
    const event: PublishAttemptEvent =
      end.kind === 'live'
        ? {
            kind: 'build-live',
            snapshotId: build.snapshotId,
            warnings: end.warnings,
            at: Date.now(),
          }
        : end.kind === 'failed'
          ? { kind: 'build-failed', snapshotId: build.snapshotId, errorCode: end.errorCode }
          : { kind: 'build-unconfirmed', snapshotId: build.snapshotId, cause: end.cause };
    const { to, moved } = sendAttempt(id, event);
    if (moved) reportSettled(id, build, to);
  };

  const watch = (id: string, build: AwaitedBuild) => {
    if (latches.current.has(build.snapshotId)) return;
    const signal = lifetimeSignal();
    const latch = rewaitLatch(id);
    const readVersion = readVersionOf(pageReadOf(store.getSnapshot(), id));
    latches.current.set(build.snapshotId, latch);
    void watchUntilSettled(build, id, signal, latch, {
      refresh,
      confirm: (url) => {
        store.send({
          kind: 'snapshot-live',
          docId: id,
          snapshotId: build.snapshotId,
          url,
          readVersion,
        });
      },
    }).then((end) => {
      if (latches.current.get(build.snapshotId) === latch) latches.current.delete(build.snapshotId);
      if (end.kind !== 'aborted') settleWatch(id, build, end);
    });
  };

  const adopt = (id: string, build: AwaitedBuild) => {
    if (sendAttempt(id, { kind: 'build-adopted', build }).moved) watch(id, build);
  };

  const runPublish = async (
    id: string,
    name: string,
    source: HocuspocusProvider,
    mode: PublishMode,
    nameOf: (userId: string) => string,
  ) => {
    if (brainId === null) return;
    runs.current += 1;
    const run = runs.current;
    if (!sendAttempt(id, { kind: 'publish-started', run }).moved) return;
    dismissDetailsToast(id);
    const signal = lifetimeSignal();
    let pageTitle = name;
    const failRequest = (failure: RequestFailure) => {
      if (signal.aborted) return;
      if (sendAttempt(id, { kind: 'publish-failed', run, failure }).moved)
        reportFailure(pageTitle, failure);
    };
    try {
      const editor = getEditorForDoc(name);
      const titledCard = async () => {
        const summary = await summaryOnDemand(source, editor, name, t`Untitled`, nameOf);
        pageTitle = summary.title;
        return drawCardOnDemand(summary.title, summary.description);
      };
      const [card, diagrams] = await Promise.all([
        titledCard(),
        editor === null ? Promise.resolve([]) : drawDiagrams(editor),
      ]);
      if (signal.aborted) return;
      const accepted = await publishPage(
        { brainId, documentId: id, card, diagrams, idempotencyKey: crypto.randomUUID() },
        signal,
      );
      if (signal.aborted) return;
      if (!accepted.ok) {
        if (accepted.reason !== 'unconfirmed')
          return failRequest({ kind: 'refused', reason: accepted.reason });
        await refresh(id, signal);
        if (signal.aborted) return;
        if (sendAttempt(id, { kind: 'publish-unconfirmed', run }).moved)
          reportUnconfirmed(pageTitle);
        return;
      }
      void refresh(id, signal);
      const build: AwaitedBuild = {
        brainId,
        pageId: accepted.value.pageId,
        snapshotId: accepted.value.id,
        mode,
        pageTitle,
        docName: name,
      };
      if (sendAttempt(id, { kind: 'publish-accepted', run, build }).moved) watch(id, build);
    } catch (error) {
      console.warn(
        '[publish] the publish did not complete',
        error instanceof Error ? `${error.name}: ${error.message}` : typeof error,
      );
      failRequest(isChunkLoadError(error) ? { kind: 'app-outdated' } : { kind: 'not-sent' });
    }
  };

  const unpublish = async (id: string): Promise<UnpublishOutcome> => {
    const read = pageReadOf(store.getSnapshot(), id);
    if (brainId === null || read.kind !== 'read' || read.page === null) return 'not-done';
    const page = read.page;
    const result = await unpublishPage({ brainId, pageId: page.id });
    if (!result.ok && result.reason !== 'unconfirmed' && result.status !== 503) {
      toast.show({ title: copy.messageForUnpublish(result.reason), tone: 'error' });
      return 'not-done';
    }

    const answer = result.ok ? result.value : undefined;
    const answeredOutcome = unpublishOutcomeOf(answer);
    const current = pageReadOf(store.getSnapshot(), id);
    if (answer && answeredOutcome !== 'unknown') {
      store.send({
        kind: 'unpublish-answered',
        docId: id,
        liveSnapshotId: page.liveSnapshotId,
        page: answer,
      });
    }
    let outcome = answeredOutcome;
    if (answeredOutcome === 'unknown' || current.reading !== null || current !== read) {
      await refresh(id);
      const latest = pageReadOf(store.getSnapshot(), id);
      outcome =
        latest.kind === 'read' && openPages.current.get(id)?.appliedRead === latest
          ? unpublishOutcomeOf(latest.page)
          : 'unknown';
      if (answeredOutcome === 'unknown' && outcome === 'still-live') outcome = 'unknown';
    }
    if (outcome === 'unknown') {
      toast.show({ title: copy.unconfirmed, tone: 'warning' });
      return answeredOutcome === 'unknown' ? 'not-done' : 'unconfirmed';
    }
    if (outcome === 'still-live') {
      toast.show({
        title: t`The page was published again in the meantime, so it stays live.`,
        tone: 'warning',
      });
      return 'still-live';
    }
    toast.show({ title: t`Page unpublished`, tone: 'success' });
    dismissDetailsToast(id);
    sendAttempt(id, { kind: 'unpublished' });
    return 'unpublished';
  };

  const rearm = (id: string) => {
    for (const latch of latches.current.values()) if (latch.docId === id) latch.wake();
    sendAttempt(id, { kind: 'tab-shown' });
  };

  const settleShown = (id: string, pageLive: boolean) => {
    dismissDetailsToast(id);
    sendAttempt(id, { kind: 'tab-hidden', pageLive });
  };

  return {
    projectId: brainId,
    state,
    detailsFor,
    setDetailsFor,
    markShown: (docName: string | null) => {
      shownTab.current = docName;
    },
    markHidden: (docName: string | null) => {
      if (shownTab.current === docName) shownTab.current = null;
    },
    observePage,
    refresh,
    adopt,
    runPublish,
    unpublish,
    rearm,
    settleShown,
  };
}

type PublishSiteModel = ReturnType<typeof usePublishSiteState>;

const PublishSiteContext = createContext<PublishSiteModel | null>(null);

export function PublishSiteProvider({ children }: { children: ReactNode }) {
  const model = usePublishSiteState();
  return <PublishSiteContext value={model}>{children}</PublishSiteContext>;
}

export type PublishIndicator = 'live' | 'failed' | null;

export function usePublishDocument(
  docName: string | null,
  docId: string | null,
  provider: HocuspocusProvider | null,
  canPublish: boolean | undefined,
) {
  const { t } = useLingui();
  const model = use(PublishSiteContext);
  if (model === null) throw new Error('usePublishDocument must be used within PublishSiteProvider');
  const { projectId: brainId, state } = model;

  const observePage = useEffectEvent((documentId: string) => model.observePage(documentId));

  useEffect(() => {
    if (brainId === null || docName === null || docId === null) return;
    return observePage(docId);
  }, [brainId, docName, docId]);

  const known = docName !== null && docId !== null;
  const read = known ? pageReadOf(state, docId) : UNREAD_SITE;
  const page = read.kind === 'read' ? read.page : null;
  const isLive = isLivePage(page);
  const held = known ? attemptOf(state, docId) : IDLE_ATTEMPT;
  const running = docName === null ? null : runningBuildOf(brainId, page, docName);
  const resumed =
    canPublish === true && running !== null && adoptsBuild(held, running) ? running : null;
  const attempt: PublishAttempt = resumed !== null ? { kind: 'building', build: resumed } : held;

  const adoptResumed = useEffectEvent(() => {
    if (docId !== null && resumed !== null) model.adopt(docId, resumed);
  });
  const resumedSnapshotId = resumed?.snapshotId ?? null;

  useEffect(() => {
    if (resumedSnapshotId !== null) adoptResumed();
  }, [resumedSnapshotId]);

  const indicator: PublishIndicator = !isLive
    ? null
    : attempt.kind === 'failed'
      ? 'failed'
      : 'live';

  return {
    docName,
    page,
    isLive,
    indicator,
    access: publishAccessOf(canPublish, read),
    attempt,
    detailsRequested: docName !== null && model.detailsFor === docName,
    takeDetails: () => model.setDetailsFor(null),
    publish: (mode: PublishMode, nameOf: (userId: string) => string) => {
      if (docId === null || docName === null || provider === null) return;
      if (isPublishing(attempt)) return;
      void model.runPublish(docId, docName, provider, mode, nameOf);
    },
    unpublish: (): Promise<UnpublishOutcome> =>
      docId === null ? Promise.resolve('not-done') : model.unpublish(docId),
    reread: () => {
      if (known) void model.refresh(docId);
    },
    source: provider?.document.getText('source') ?? null,
    summarize: (nameOf: (userId: string) => string): Promise<PageSummary | null> =>
      docName === null || provider === null
        ? Promise.resolve(null)
        : summaryOnDemand(provider, getEditorForDoc(docName), docName, t`Untitled`, nameOf),
    showTab: () => {
      if (!known) return;
      model.rearm(docId);
      void model.refresh(docId);
    },
    hideTab: () => {
      if (docId !== null) model.settleShown(docId, isLive);
    },
    markShown: (name: string) => model.markShown(name),
    markHidden: (name: string) => model.markHidden(name),
  };
}

export type PublishDocument = ReturnType<typeof usePublishDocument>;
