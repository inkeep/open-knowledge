import { isManagedArtifactDocName } from '@inkeep/openknowledge-core/constants/cc1';
import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import { t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { RefreshCw } from 'lucide-react';
import {
  type ReactNode,
  type RefObject,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { EntityName } from '@/components/entity-name';
import { Spinner } from '@/components/ui/spinner';
import { type PoolEntrySnapshot, useDocumentContext } from '@/editor/DocumentContext';
import { DOCUMENT_SCROLL_HOST_CLASS } from '@/editor/document-scrollports';
import { evictTiptapView, peekRenameSnapshot, setActivityMountList } from '@/editor/editor-cache';
import { isSystemDoc } from '@/editor/is-system-doc';
import type { LandingHandle } from '@/editor/landing-controller';
import { clearMountId, getMountId, setMountId } from '@/editor/mount-id-registry';
import { PendingBrainPresence } from '@/editor/PendingBrainPresence';
import type { ServerRestartRecoveryState } from '@/editor/provider-pool';
import { publishRenameFocusIdentity } from '@/editor/rename-focus-intent';
import {
  BODY_ANCHOR_ATTR,
  consumeAnchorPreservingTopScroll,
  forgetDocScrollState,
  getDocScrollState,
  isScrollRestoreSuppressed,
  rememberDocScrollState,
  scrollFraction,
  scrollSuppressionHolder,
  setScrollTopPreservingAnchor,
} from '@/editor/scroll-restore-coordination';
import { loadSourceEditorModule } from '@/editor/source-editor-module';
import { rememberPendingSourceNavigation } from '@/editor/source-editor-navigation';
import { TiptapEditor } from '@/editor/TiptapEditor';
import type { EditorModeValue } from '@/editor/use-editor-mode';
import {
  captureViewportAnchor,
  landOnViewportAnchor,
  type ViewportAnchor,
} from '@/editor/viewport-anchor';
import { useDocConflict } from '@/hooks/use-conflicts';
import { ParkingActivity } from '@/lib/activity-park';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { claimScroll, holdScrollClaim } from '@/lib/local-diagnostics/scroll-claims';
import { parseBrainSkillContentDocName } from '@/lib/managed-artifact-doc-name';
import { mark, ProfilerBoundary } from '@/lib/perf';
import { readNumericOverride } from '@/lib/perf/env-override';
import { useStudioDocNames } from '@/lib/studio-doc-views';
import { useDeckSource } from '@/lib/use-deck-source';
import { cn } from '@/lib/utils';
import { DocumentBoundary } from './DocumentBoundary';
import { DocumentErrorBoundary } from './DocumentErrorBoundary';
import {
  type DocumentEditorKind,
  documentEditorKind,
  editorKindKnown,
} from './document-editor-kind';
import { EditorSkeleton } from './EditorSkeleton';
import {
  focusDestinationEditor,
  onDestinationFocusAbandoned,
  useEditorFocusAfterServerRestart,
} from './editor-destination-focus';
import { ListingFailedState } from './ListingFailedState';
import { type Announce, LiveAnnouncement, useAnnouncement } from './LiveAnnouncement';
import { PageHeader } from './PageHeader';
import { type ListingRefreshOutcome, usePageList } from './PageListContext';
import { PropertyPanel } from './PropertyPanel';
import {
  blockAnchorTarget,
  clampTargetToContent,
  computeRestoreTarget,
  hasLandedAt,
  hasRestoreRunway,
  isExternalScroll,
  measureAnchor,
  measureBlockAnchor,
  measureContentExtent,
  RESTORE_BACKSTOP_MS,
  shouldRecordScrollPosition,
} from './scroll-restore';
import { SLIDE_DECK_GRID_CLASS, SLIDE_DECK_SOURCE_CLASS } from './slide-deck-layout';
import { Button } from './ui/base-button';
import {
  useDocumentEditorKind,
  useListedDocExt,
  useListingPlaced,
} from './use-document-editor-kind';
import { WarmContentFallback } from './WarmContentFallback';

const LazyDiffViewBoundary = lazyWithPreload(async () => {
  const mod = await import('./DiffViewBoundary');
  return { default: mod.DiffViewBoundary };
});

const SlidePreview = lazyWithPreload(async () => ({
  default: (await import('./SlidePreview')).SlidePreview,
}));

const ManagedArtifactProperties = lazyWithPreload(async () => ({
  default: (await import('./ManagedArtifactProperties')).ManagedArtifactProperties,
}));

const MermaidDocEditor = lazyWithPreload(async () => ({
  default: (await import('./MermaidDocEditor')).MermaidDocEditor,
}));
const ExcalidrawDocEditor = lazyWithPreload(async () => ({
  default: (await import('./ExcalidrawDocEditor')).ExcalidrawDocEditor,
}));
const TextDocEditor = lazyWithPreload(async () => ({
  default: (await import('./TextDocEditor')).TextDocEditor,
}));

/**
 * Above this, the non-active editor is defer-mounted on cold load instead of pre-mounting both per
 * precedent #activity-suspense-use-promise(warm-activity-cold-suspense)'s small-to-medium-doc default.
 */
export const LARGE_DOC_CHAR_THRESHOLD = readNumericOverride('LARGE_DOC_CHAR_THRESHOLD', 500_000);

/** Below the threshold: always both (pre-mount-both, precedent #activity-suspense-use-promise(warm-activity-cold-suspense) default). */
interface EditorMountGateArgs {
  ytextLength: number;
  isSourceMode: boolean;
  visitedSource: boolean;
  visitedVisual: boolean;
  threshold?: number;
}

interface EditorMountGate {
  renderSource: boolean;
  renderVisual: boolean;
  isLarge: boolean;
}

export function computeEditorMountGate(args: EditorMountGateArgs): EditorMountGate {
  const threshold = args.threshold ?? LARGE_DOC_CHAR_THRESHOLD;
  const isLarge = args.ytextLength > threshold;
  if (!isLarge) {
    return { renderSource: true, renderVisual: true, isLarge: false };
  }
  const renderSource = args.isSourceMode || args.visitedSource;
  const renderVisual = !args.isSourceMode || args.visitedVisual;
  return { renderSource, renderVisual, isLarge: true };
}

interface ShouldEmitFirstToggleArgs {
  isActive: boolean;
  isLarge: boolean;
  renderSource: boolean;
  renderVisual: boolean;
  hasEmittedFirstToggle: boolean;
}

export function shouldEmitFirstToggle(args: ShouldEmitFirstToggleArgs): boolean {
  if (args.hasEmittedFirstToggle) return false;
  if (!args.isActive) return false;
  if (!args.isLarge) return false;
  return args.renderSource && args.renderVisual;
}

export function computeEffectiveSourceMode(
  isActive: boolean,
  isSourceMode: boolean,
  lastActiveIsSourceMode: boolean,
): boolean {
  return isActive ? isSourceMode : lastActiveIsSourceMode;
}

export function computeIsNewDoc(args: {
  docName: string;
  pages: ReadonlySet<string>;
  loading: boolean;
}): boolean {
  const { docName, pages, loading } = args;
  return (
    !loading &&
    !pages.has(docName) &&
    !isManagedArtifactDocName(docName) &&
    documentEditorKind(docName) === 'markdown'
  );
}

/**
 * `ACTIVITY_MOUNT_LIMIT` and `MAX_POOL` in `provider-pool.ts` are coupled by design; changing
 * either requires auditing the other (precedent #activity-suspense-use-promise(bounded-activity-mounts) / precedent #per-session-actor-identity).
 */
export const ACTIVITY_MOUNT_LIMIT = readNumericOverride('ACTIVITY_MOUNT_LIMIT', 3);

const LazySourceEditor = lazyWithPreload(async () => {
  const mod = await loadSourceEditorModule();
  return { default: mod.SourceEditor };
});

interface EditorActivityPoolProps {
  activeDocName: string;
  focusedDocName?: string;
  visibleDocNames?: ReadonlySet<string>;
  presentedDocNames?: ReadonlySet<string>;
  activityHosts?: ReadonlyMap<string, HTMLElement>;
  parkingHost?: HTMLElement | null;
  renderToolbar?: (docName: string, provider: PoolEntrySnapshot['provider']) => ReactNode;
  isSourceMode: boolean;
  editorPlaceholder?: string;
  previousDocName?: string;
  onNavigateBack?: (previousDocName: string) => void;
  onRecycle: (docName: string) => void | Promise<void>;
}

export function computeActivityMountList<T extends { docName: string; lastAccessedAt: number }>(
  entries: ReadonlyArray<T>,
  visibleDocNames: ReadonlySet<string> | string | null,
  limit: number,
): ReadonlyArray<T> {
  if (limit <= 0) return [];
  const filtered = entries.filter((e) => !isSystemDoc(e.docName));
  const sorted = [...filtered].sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);

  if (typeof visibleDocNames === 'string' || visibleDocNames === null) {
    const top = sorted.slice(0, limit);
    if (visibleDocNames === null || top.some((entry) => entry.docName === visibleDocNames)) {
      return top;
    }
    const active = filtered.find((entry) => entry.docName === visibleDocNames);
    return active === undefined ? top : [...top.slice(0, limit - 1), active];
  }

  const visibleNames = visibleDocNames;
  const entriesByDocName = new Map(filtered.map((entry) => [entry.docName, entry]));
  const visible = [...visibleNames]
    .filter((docName) => !isSystemDoc(docName))
    .map((docName) => entriesByDocName.get(docName))
    .filter((entry): entry is T => entry !== undefined);
  const mountedDocNames = new Set(visible.map((entry) => entry.docName));
  const targetSize = Math.max(limit, visible.length);

  for (const entry of sorted) {
    if (mountedDocNames.size >= targetSize) break;
    if (mountedDocNames.has(entry.docName)) continue;
    visible.push(entry);
    mountedDocNames.add(entry.docName);
  }

  return visible;
}

type ServerRestartRecoveryView =
  | {
      kind: 'recovering';
      title: string;
      summary: ReactNode;
    }
  | {
      kind: 'failed';
      title: string;
      summary: ReactNode;
      actionLabel: string;
    };

export function getServerRestartRecoveryView(
  docName: string,
  state: ServerRestartRecoveryState,
): ServerRestartRecoveryView | null {
  if (state.kind === 'idle') return null;
  const name = <EntityName>{docName}</EntityName>;

  if (state.kind === 'failed' && state.failedDocNames.includes(docName)) {
    return {
      kind: 'failed',
      title: t`Couldn't reconnect after server restart`,
      summary:
        state.reason === 'clear-data-timeout' ? (
          <Trans>
            Local collaboration data for {name} could not be cleared in time. Reload to retry.
          </Trans>
        ) : (
          <Trans>Local collaboration data for {name} could not be cleared. Reload to retry.</Trans>
        ),
      actionLabel: t`Reload`,
    };
  }

  if (state.kind === 'recovering' && state.docNames.includes(docName)) {
    return {
      kind: 'recovering',
      title: t`Reconnecting after server restart`,
      summary:
        state.phase === 'clearing-local-cache' ? (
          <Trans>Clearing local collaboration data for {name} before reconnecting.</Trans>
        ) : (
          <Trans>Reopening {name} with a fresh local collaboration cache.</Trans>
        ),
    };
  }

  return null;
}

export function EditorActivityPool(props: EditorActivityPoolProps) {
  return (
    <ProfilerBoundary name="activity-pool">
      <EditorActivityPoolInner {...props} />
    </ProfilerBoundary>
  );
}

function EditorActivityPoolInner({
  activeDocName,
  focusedDocName,
  visibleDocNames,
  presentedDocNames,
  activityHosts,
  parkingHost,
  renderToolbar,
  isSourceMode,
  editorPlaceholder,
  previousDocName,
  onNavigateBack,
  onRecycle,
}: EditorActivityPoolProps) {
  const { poolEntries, providerPool, serverRestartRecovery, focusedPaneId, fileTreeOpenFocus } =
    useDocumentContext();
  const { pages, loading, error: listingError, refetch: retryListing } = usePageList();
  const [paneAnnouncement, announce] = useAnnouncement();
  const focusedHost = focusedDocName ? activityHosts?.get(focusedDocName) : undefined;
  useEditorFocusAfterServerRestart(providerPool, focusedDocName, focusedHost);
  const effectiveVisibleDocNames = visibleDocNames ?? new Set([activeDocName]);
  const effectivePresentedDocNames = presentedDocNames ?? effectiveVisibleDocNames;
  const focusedEditorKind = useDocumentEditorKind(focusedDocName ?? null);
  const focusedMode =
    focusedEditorKind === null
      ? null
      : focusedEditorKind === 'text'
        ? 'text'
        : isSourceMode
          ? 'source'
          : 'wysiwyg';
  useLayoutEffect(() => {
    publishRenameFocusIdentity(
      focusedDocName && focusedMode ? { docName: focusedDocName, mode: focusedMode } : null,
    );
  }, [focusedDocName, focusedMode]);
  const mountList = computeActivityMountList(
    poolEntries,
    effectiveVisibleDocNames,
    ACTIVITY_MOUNT_LIMIT,
  );

  const priorMountKeyRef = useRef<string>('');
  const mountKey = mountList.map((e) => e.docName).join(',');
  const poolEntriesRef = useRef(poolEntries);
  useLayoutEffect(() => {
    poolEntriesRef.current = poolEntries;
  }, [poolEntries]);
  useLayoutEffect(() => {
    if (priorMountKeyRef.current === mountKey) return;
    const prior = priorMountKeyRef.current ? priorMountKeyRef.current.split(',') : [];
    const mounted = mountKey ? mountKey.split(',') : [];
    const evicted = prior.filter((d) => !mounted.includes(d));
    const newlyMounted = mounted.filter((d) => !prior.includes(d));
    for (const docName of evicted) {
      clearMountId(docName);
    }
    for (const docName of newlyMounted) {
      const entry = poolEntriesRef.current.find((e) => e.docName === docName);
      const adopted = entry?.poolEventId;
      const mountId = adopted && adopted.length > 0 ? adopted : randomUUID();
      setMountId(docName, mountId);
    }
    mark('ok/activity/mount-list-change', {
      active: activeDocName,
      mounted,
      evicted,
    });
    priorMountKeyRef.current = mountKey;
    /**
     * Drives provider connect/disconnect for cached-but-not-Activity-mounted editors, bounding
     * remote-peer CRDT load to the top ACTIVITY_MOUNT_LIMIT (precedent #editor-cache-and-chunked-render(size-aware-cache-gate)).
     */
    setActivityMountList(mounted);
  }, [mountKey, activeDocName]);

  return (
    <>
      <LiveAnnouncement announcement={paneAnnouncement} slot="editor-pane-announcement" />
      {mountList.map((entry) => (
        <ActivityEntryHost
          key={entry.docName}
          docName={entry.docName}
          hostMount={activityHosts?.get(entry.docName) ?? parkingHost ?? null}
        >
          <ActivityEntry
            entry={entry}
            isVisible={effectiveVisibleDocNames.has(entry.docName)}
            isPresented={effectivePresentedDocNames.has(entry.docName)}
            ownsFocusedInput={focusedDocName === entry.docName}
            finishFileTreeOpen={
              fileTreeOpenFocus?.docName === entry.docName &&
              fileTreeOpenFocus.paneId === focusedPaneId
                ? fileTreeOpenFocus.finish
                : undefined
            }
            toolbar={
              effectiveVisibleDocNames.has(entry.docName)
                ? renderToolbar?.(entry.docName, entry.provider)
                : null
            }
            isSourceMode={isSourceMode}
            editorPlaceholder={editorPlaceholder}
            isNewDoc={computeIsNewDoc({ docName: entry.docName, pages, loading })}
            previousDocName={previousDocName}
            onNavigateBack={onNavigateBack}
            onRecycle={onRecycle}
            serverRestartRecovery={serverRestartRecovery}
            listingError={listingError}
            onRetryListing={retryListing}
            announce={announce}
          />
        </ActivityEntryHost>
      ))}
    </>
  );
}

interface ActivityEntryProps {
  entry: PoolEntrySnapshot;
  isVisible: boolean;
  isPresented: boolean;
  ownsFocusedInput: boolean;
  finishFileTreeOpen?: () => boolean;
  toolbar?: ReactNode;
  isSourceMode: boolean;
  editorPlaceholder?: string;
  isNewDoc: boolean;
  previousDocName?: string;
  onNavigateBack?: (previousDocName: string) => void;
  onRecycle: (docName: string) => void | Promise<void>;
  serverRestartRecovery: ServerRestartRecoveryState;
  listingError: string | null;
  onRetryListing: () => Promise<ListingRefreshOutcome>;
  announce: Announce;
}

function geometry(el: HTMLElement, contentBottom: number | null) {
  return {
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    ...(contentBottom !== null ? { contentBottom } : {}),
  };
}

function ActivityEntryHost({
  docName,
  hostMount,
  children,
}: {
  docName: string;
  hostMount: HTMLElement | null;
  children: ReactNode;
}) {
  const [host] = useState<HTMLDivElement>(() => {
    const element = document.createElement('div');
    element.setAttribute('data-ok-activity-host', docName);
    element.className = 'relative h-full min-h-0';
    return element;
  });
  const lastScrollTop = useRef<number | null>(null);

  useLayoutEffect(() => {
    const recordScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLElement && target.dataset.testid === 'editor-scroll-container') {
        lastScrollTop.current = target.scrollTop;
      }
    };
    host.addEventListener('scroll', recordScroll, true);
    return () => host.removeEventListener('scroll', recordScroll, true);
  }, [host]);

  useLayoutEffect(() => {
    if (hostMount === null) return;
    hostMount.append(host);
    const scrollContainer = host.querySelector<HTMLElement>(
      '[data-testid="editor-scroll-container"]',
    );
    if (scrollContainer && lastScrollTop.current !== null) {
      claimScroll(scrollContainer);
      scrollContainer.scrollTop = lastScrollTop.current;
    }
    return () => host.remove();
  }, [host, hostMount]);

  return hostMount === null ? children : createPortal(children, host);
}

export function ScrollPreservingContainer({
  isActive,
  docName,
  mode,
  initialScrollTop,
  bodyAnchorRef,
  children,
}: {
  isActive: boolean;
  docName: string;
  mode: EditorModeValue;
  initialScrollTop?: number;
  bodyAnchorRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const savedScrollTop = useRef<number>(initialScrollTop ?? 0);
  const savedAnchorPos = useRef<number | null>(null);
  const viewportAnchor = useRef<ViewportAnchor | null>(null);
  const observedWidth = useRef(0);

  const isActiveRef = useRef(isActive);
  const isRestoringRef = useRef(false);
  useLayoutEffect(() => {
    isActiveRef.current = isActive;
  }, [isActive]);

  const modeRef = useRef(mode);
  useLayoutEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const recordViewportAnchor = () => {
      if (el.clientWidth !== observedWidth.current) return;
      const viewIsAnchorable =
        isActiveRef.current && modeRef.current === 'wysiwyg' && el.scrollTop > 0;
      viewportAnchor.current = viewIsAnchorable
        ? captureViewportAnchor(docName, el, viewportAnchor.current)
        : null;
    };
    const recordScrollPosition = (event?: Event) => {
      recordViewportAnchor();
      const { scrollTop } = el;
      const trustedScroll = event?.isTrusted === true;
      const preserveAnchor =
        (trustedScroll || scrollTop > 0) && consumeAnchorPreservingTopScroll(el);
      if (!isActiveRef.current || isRestoringRef.current) return;
      if (scrollTop < 0) return;
      const atTop = scrollTop === 0;
      if (
        atTop &&
        (!trustedScroll ||
          preserveAnchor ||
          el.clientHeight === 0 ||
          el.scrollHeight <= el.clientHeight ||
          scrollSuppressionHolder(docName) === 'landing')
      ) {
        return;
      }
      const anchor = measureAnchor(el, bodyAnchorRef?.current);
      if (!shouldRecordScrollPosition(anchor)) return;
      savedScrollTop.current = scrollTop;
      if (atTop) {
        savedAnchorPos.current = null;
        forgetDocScrollState(docName);
        return;
      }
      savedAnchorPos.current = anchor.kind === 'measured' ? anchor.contentPos : null;
      if (anchor.kind === 'measured') {
        rememberDocScrollState(docName, {
          offset: scrollTop - anchor.contentPos,
          mode: modeRef.current,
          fraction: scrollFraction(scrollTop, el.scrollHeight, el.clientHeight),
          block: modeRef.current === 'wysiwyg' ? measureBlockAnchor(el) : undefined,
        });
      }
    };
    let layoutFrame = 0;
    const onBlockLayoutChange = () => {
      if (layoutFrame !== 0) return;
      layoutFrame = requestAnimationFrame(() => {
        layoutFrame = 0;
        recordScrollPosition();
      });
    };
    el.addEventListener('scroll', recordScrollPosition, { passive: true });
    el.addEventListener('contentvisibilityautostatechange', onBlockLayoutChange, true);
    return () => {
      el.removeEventListener('scroll', recordScrollPosition);
      el.removeEventListener('contentvisibilityautostatechange', onBlockLayoutChange, true);
      cancelAnimationFrame(layoutFrame);
    };
  }, [bodyAnchorRef, docName]);

  useLayoutEffect(() => {
    if (!isActive) return;
    const el = ref.current;
    if (!el) return;
    if (scrollSuppressionHolder(docName) === 'landing') return;

    const saved = getDocScrollState(docName);
    if (saved && saved.mode !== modeRef.current) {
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      const target = Math.round(saved.fraction * maxScroll);
      const applicable = maxScroll > 0;
      if (applicable) {
        claimScroll(el);
        setScrollTopPreservingAnchor(el, target);
      }
      mark('ok/scroll-restore/cross-mode', {
        docName,
        savedMode: saved.mode,
        mode: modeRef.current,
        fraction: Number(saved.fraction.toFixed(4)),
        target,
        applied: applicable && el.scrollTop === target,
        ...geometry(el, measureContentExtent(el)),
      });
      return;
    }

    const rawTarget = savedScrollTop.current;

    const sharedOffset = saved?.offset;
    const instanceOffset =
      savedAnchorPos.current !== null ? rawTarget - savedAnchorPos.current : null;
    const bodyOffset: number | null = sharedOffset ?? instanceOffset;
    if (rawTarget === 0 && bodyOffset === null) return;
    const measureFrame = (): { target: number | null; contentBottom: number | null } => {
      const contentBottom = measureContentExtent(el);
      const target =
        blockAnchorTarget(el, saved?.block) ??
        computeRestoreTarget(rawTarget, bodyOffset, measureAnchor(el, bodyAnchorRef?.current));
      return {
        target:
          target === null ? null : clampTargetToContent(target, contentBottom, el.clientHeight),
        contentBottom,
      };
    };
    isRestoringRef.current = true;
    const releaseScrollClaim = holdScrollClaim(el);
    const priorOverflowAnchor = el.style.overflowAnchor;
    el.style.overflowAnchor = 'none';

    const startTs = performance.now();
    let phase2Marked = false;
    let hasLandedOnce = false;

    let frame = measureFrame();
    if (frame.target !== null) {
      setScrollTopPreservingAnchor(el, frame.target);
      if (
        hasLandedAt(el.scrollTop, frame.target) &&
        hasRestoreRunway(frame.target, frame.contentBottom, el.scrollHeight)
      ) {
        hasLandedOnce = true;
        mark('ok/scroll-restore/phase1-success', {
          docName,
          target: frame.target,
          elapsedMs: performance.now() - startTs,
          ...geometry(el, frame.contentBottom),
        });
      }
    }
    let prevScrollTop = el.scrollTop;

    let done = false;
    let raf = 0;
    const finish = () => {
      if (done) return;
      done = true;
      isRestoringRef.current = false;
      releaseScrollClaim();
      el.style.overflowAnchor = priorOverflowAnchor;
      cancelAnimationFrame(raf);
      clearTimeout(safetyTimer);
      el.removeEventListener('wheel', yieldToUser);
      el.removeEventListener('touchstart', yieldToUser);
      el.removeEventListener('mousedown', yieldToUser);
      el.removeEventListener('keydown', yieldToUser);
    };
    const yieldToUser = () => {
      if (!hasLandedOnce) {
        mark('ok/scroll-restore/yielded', {
          docName,
          reason: 'user',
          elapsedMs: performance.now() - startTs,
          ...geometry(el, null),
        });
      }
      finish();
    };
    el.addEventListener('wheel', yieldToUser, { passive: true });
    el.addEventListener('touchstart', yieldToUser, { passive: true });
    el.addEventListener('mousedown', yieldToUser);
    el.addEventListener('keydown', yieldToUser);
    const tick = () => {
      if (done) return;
      const holder = scrollSuppressionHolder(docName);
      if (holder) {
        mark('ok/scroll-restore/superseded', {
          docName,
          holder,
          elapsedMs: performance.now() - startTs,
          finalScrollTop: el.scrollTop,
        });
        if (!hasLandedOnce) {
          mark('ok/scroll-restore/yielded', {
            docName,
            reason: holder,
            elapsedMs: performance.now() - startTs,
            ...geometry(el, null),
          });
        }
        finish();
        return;
      }
      if (isExternalScroll(prevScrollTop, el.scrollTop)) {
        if (!hasLandedOnce) {
          mark('ok/scroll-restore/yielded', {
            docName,
            reason: 'external',
            elapsedMs: performance.now() - startTs,
            ...geometry(el, null),
          });
        }
        finish();
        return;
      }
      frame = measureFrame();
      if (
        frame.target !== null &&
        !hasLandedAt(el.scrollTop, frame.target) &&
        hasRestoreRunway(frame.target, frame.contentBottom, el.scrollHeight)
      ) {
        setScrollTopPreservingAnchor(el, frame.target);
        if (hasLandedAt(el.scrollTop, frame.target) && !phase2Marked) {
          mark('ok/scroll-restore/phase2-success', {
            docName,
            target: frame.target,
            elapsedMs: performance.now() - startTs,
            ...geometry(el, frame.contentBottom),
          });
          phase2Marked = true;
          hasLandedOnce = true;
        }
      }
      prevScrollTop = el.scrollTop;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    const safetyTimer = setTimeout(() => {
      if (done) return;
      const final = measureFrame();
      const finalTarget = final.target;
      if (
        finalTarget === null ||
        (!hasLandedAt(el.scrollTop, finalTarget) &&
          hasRestoreRunway(finalTarget, final.contentBottom, el.scrollHeight))
      ) {
        mark('ok/scroll-restore/abandoned', {
          docName,
          ...(finalTarget !== null ? { target: finalTarget } : {}),
          anchorMeasurable: finalTarget !== null,
          elapsedMs: performance.now() - startTs,
          ...geometry(el, final.contentBottom),
        });
      }
      finish();
    }, RESTORE_BACKSTOP_MS);

    return finish;
  }, [isActive, bodyAnchorRef, docName]);

  useEffect(() => {
    const el = ref.current;
    if (!isActive || !el) return;
    observedWidth.current = el.clientWidth;
    let landing: LandingHandle | null = null;
    const observer = new ResizeObserver(() => {
      const previousWidth = observedWidth.current;
      const width = el.clientWidth;
      observedWidth.current = width;
      const anchor = viewportAnchor.current;
      if (previousWidth === 0 || width === 0 || width === previousWidth || anchor === null) return;
      if (
        modeRef.current !== 'wysiwyg' ||
        isRestoringRef.current ||
        isScrollRestoreSuppressed(docName)
      ) {
        return;
      }
      landing = landOnViewportAnchor(docName, el, anchor);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      landing?.cancel('superseded');
    };
  }, [isActive, docName]);

  return (
    <div
      ref={ref}
      data-testid="editor-scroll-container"
      className={`${DOCUMENT_SCROLL_HOST_CLASS} subtle-scrollbar h-full overflow-y-auto scroll-pt-0`}
      style={{ overflowAnchor: 'auto' }}
    >
      {children}
    </div>
  );
}

function SourceEditorSlot({
  entry,
  isActive,
  isSourceMode,
  isSlideDeck,
  editorPlaceholder,
  canClaimRenameFocus,
}: {
  entry: PoolEntrySnapshot;
  isActive: boolean;
  isSourceMode: boolean;
  isSlideDeck: boolean;
  canClaimRenameFocus: boolean;
  editorPlaceholder?: string;
}) {
  const sourceModeRequested = isActive && isSourceMode;
  const [hasLoadedSourceEditor, setHasLoadedSourceEditor] = useState(sourceModeRequested);

  useEffect(() => {
    if (sourceModeRequested) {
      setHasLoadedSourceEditor(true);
    }
  }, [sourceModeRequested]);

  if (!hasLoadedSourceEditor && !sourceModeRequested) {
    return null;
  }

  return (
    <Suspense fallback={<EditorSkeleton />}>
      <LazySourceEditor
        docName={entry.docName}
        ytext={entry.provider.document.getText('source')}
        provider={entry.provider}
        placeholder={editorPlaceholder}
        isSourceModeActive={sourceModeRequested}
        isSlideDeck={isSlideDeck}
        canClaimRenameFocus={canClaimRenameFocus}
      />
    </Suspense>
  );
}

function ServerRestartRecoveryPanel({ view }: { view: ServerRestartRecoveryView }) {
  const isFailed = view.kind === 'failed';
  return (
    <div
      data-slot="server-restart-recovery"
      role={isFailed ? 'alert' : 'status'}
      aria-busy={!isFailed}
      className="flex h-full flex-col items-center justify-center gap-6 p-8 text-center"
    >
      <div className="flex size-12 items-center justify-center rounded-full border bg-muted text-muted-foreground">
        {isFailed ? (
          <RefreshCw className="size-5" aria-hidden="true" />
        ) : (
          <Spinner className="size-5" aria-hidden="true" />
        )}
      </div>
      <div className="flex flex-col items-center gap-1">
        <h2 className="text-lg font-medium">{view.title}</h2>
        <p className="max-w-md text-sm text-muted-foreground">{view.summary}</p>
      </div>
      {isFailed ? (
        <Button type="button" onClick={() => window.location.reload()}>
          <RefreshCw className="size-4" aria-hidden="true" />
          {view.actionLabel}
        </Button>
      ) : null}
    </div>
  );
}

function PendingEditorFocus({
  pending,
  release,
}: {
  pending: boolean;
  release: (pending: boolean) => void;
}) {
  const marker = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const host = marker.current?.parentElement;
    if (!pending || !host) return;
    const stopWaiting = onDestinationFocusAbandoned(() => release(false));
    const handOff = () => {
      if (focusDestinationEditor(host)) release(false);
    };
    const observer = new MutationObserver(handOff);
    observer.observe(host, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['inert', 'style', 'class', 'contenteditable'],
    });
    handOff();
    return () => {
      observer.disconnect();
      stopWaiting();
    };
  }, [pending, release]);
  return <span ref={marker} hidden />;
}

function EditorFocusWitness({ hadFocus }: { hadFocus: RefObject<boolean> }) {
  const marker = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const host = marker.current?.parentElement;
    return () => {
      hadFocus.current = host?.contains(document.activeElement) ?? false;
    };
  }, [hadFocus]);
  return <span ref={marker} hidden />;
}

function OpeningFileSettled({ finish }: { finish: () => void }) {
  useLayoutEffect(() => {
    finish();
  }, [finish]);
  return null;
}

function ActivityEntry({
  entry,
  isVisible,
  isPresented,
  ownsFocusedInput,
  finishFileTreeOpen,
  toolbar,
  isSourceMode,
  editorPlaceholder,
  isNewDoc,
  previousDocName,
  onNavigateBack,
  onRecycle,
  serverRestartRecovery,
  listingError,
  onRetryListing,
  announce,
}: ActivityEntryProps) {
  const recoveryView = getServerRestartRecoveryView(entry.docName, serverRestartRecovery);

  const conflict = useDocConflict(entry.docName);
  const listedExt = useListedDocExt(entry.docName);
  const kindKnown = editorKindKnown(entry.docName, listedExt, useListingPlaced());
  const listedKind = documentEditorKind(entry.docName, listedExt);
  const [settledKind, setSettledKind] = useState<DocumentEditorKind | null>(null);
  if (kindKnown && settledKind !== listedKind) setSettledKind(listedKind);
  const editorKind = kindKnown ? listedKind : settledKind;
  const awaitsListing = editorKind === null;
  const isMermaid = editorKind === 'mermaid';
  const isExcalidraw = editorKind === 'excalidraw';
  const isTextDoc = editorKind === 'text';
  const { forcesSource: sourceForced, isLiveDeck: liveDeck } = useDeckSource(
    entry.provider,
    entry.docName,
  );
  const isDualEditor = conflict === null && editorKind === 'markdown' && !sourceForced;
  const deckPreview = liveDeck && brainCapabilities().slideDecks === 'preview';
  const editorHadFocus = useRef(false);
  const [pendingEditorFocus, setPendingEditorFocus] = useState(false);
  const wasSourceForced = useRef(sourceForced);
  useLayoutEffect(() => {
    const editorHeldFocus = editorHadFocus.current;
    const becameDeck = sourceForced && !wasSourceForced.current;
    const leftDeck = !sourceForced && wasSourceForced.current;
    editorHadFocus.current = false;
    wasSourceForced.current = sourceForced;
    if (!isVisible) return;
    if (leftDeck && editorHeldFocus) {
      setPendingEditorFocus(true);
      return;
    }
    if (!becameDeck || !editorHeldFocus) return;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    rememberPendingSourceNavigation(entry.docName, { kind: 'focus' });
  });
  useEffect(() => {
    if (sourceForced) evictTiptapView(entry.docName, 'closed');
  }, [sourceForced, entry.docName]);
  const isBrainSkill =
    useStudioDocNames().has(entry.docName) && parseBrainSkillContentDocName(entry.docName) !== null;
  const [portalTarget] = useState<HTMLDivElement>(() => {
    const target = document.createElement('div');
    target.setAttribute('data-ok-editor-portal', entry.docName);
    target.style.display = 'contents';
    return target;
  });

  const bodyAnchorRef = useRef<HTMLDivElement>(null);

  /** Small and medium docs keep pre-mount-both, the precedent #activity-suspense-use-promise(warm-activity-cold-suspense) default. */
  const ytextLength = entry.provider.document.getText('source').length;

  const [lastVisibleIsSourceMode, setLastVisibleIsSourceMode] = useState(isSourceMode);
  useEffect(() => {
    if (isVisible && lastVisibleIsSourceMode !== isSourceMode) {
      setLastVisibleIsSourceMode(isSourceMode);
    }
  }, [isVisible, isSourceMode, lastVisibleIsSourceMode]);
  const effectiveIsSourceMode =
    sourceForced || computeEffectiveSourceMode(isVisible, isSourceMode, lastVisibleIsSourceMode);
  const markdownColumnClass = cn(
    'flex h-full min-w-0 flex-col',
    effectiveIsSourceMode && 'min-h-min',
  );

  const [visitedSource, setVisitedSource] = useState(effectiveIsSourceMode);
  const [visitedVisual, setVisitedVisual] = useState(!effectiveIsSourceMode);

  useEffect(() => {
    if (effectiveIsSourceMode && !visitedSource) setVisitedSource(true);
    else if (!effectiveIsSourceMode && !visitedVisual) setVisitedVisual(true);
  }, [effectiveIsSourceMode, visitedSource, visitedVisual]);

  const gate = computeEditorMountGate({
    ytextLength,
    isSourceMode: effectiveIsSourceMode,
    visitedSource,
    visitedVisual,
  });
  const rendersVisualEditor = isDualEditor && gate.renderVisual;
  const isFocusedEditor = isVisible && ownsFocusedInput;
  const finishOpeningFocus = isFocusedEditor ? finishFileTreeOpen : undefined;
  const pendingPresence =
    isFocusedEditor &&
    (rendersVisualEditor || (conflict === null && awaitsListing && listingError === null)) ? (
      <PendingBrainPresence />
    ) : null;

  const priorGateKeyRef = useRef<string>('');
  const gateKey = `${gate.isLarge}-${gate.renderSource}-${gate.renderVisual}`;
  useEffect(() => {
    if (priorGateKeyRef.current === gateKey) return;
    priorGateKeyRef.current = gateKey;
    if (gate.isLarge) {
      mark('ok/activity/defer-mount', {
        docName: entry.docName,
        ytextLength,
        isSourceMode: effectiveIsSourceMode,
        renderSource: gate.renderSource,
        renderVisual: gate.renderVisual,
      });
    }
  }, [
    gateKey,
    gate.isLarge,
    gate.renderSource,
    gate.renderVisual,
    entry.docName,
    ytextLength,
    effectiveIsSourceMode,
  ]);

  const [warmSnapshot] = useState(() => peekRenameSnapshot(entry.docName));
  const warmHtml = warmSnapshot?.html ?? null;

  const [hasEmittedFirstToggle, setHasEmittedFirstToggle] = useState(false);
  useEffect(() => {
    if (
      !shouldEmitFirstToggle({
        isActive: isVisible,
        isLarge: gate.isLarge,
        renderSource: gate.renderSource,
        renderVisual: gate.renderVisual,
        hasEmittedFirstToggle,
      })
    ) {
      return;
    }
    mark('ok/cold/first-toggle', {
      docName: entry.docName,
      mountId: getMountId(entry.docName),
      ytextLength,
      modeEnteredFirst: effectiveIsSourceMode ? 'source' : 'visual',
    });
    setHasEmittedFirstToggle(true);
  }, [
    hasEmittedFirstToggle,
    isVisible,
    gate.isLarge,
    gate.renderSource,
    gate.renderVisual,
    entry.docName,
    ytextLength,
    effectiveIsSourceMode,
  ]);

  return (
    <ParkingActivity visible={isVisible} name={`editor:${entry.docName}`}>
      <ScrollPreservingContainer
        isActive={isVisible && isPresented}
        docName={entry.docName}
        mode={effectiveIsSourceMode ? 'source' : 'wysiwyg'}
        initialScrollTop={warmSnapshot?.scrollTop}
        bodyAnchorRef={bodyAnchorRef}
      >
        {recoveryView ? (
          <ServerRestartRecoveryPanel view={recoveryView} />
        ) : (
          <>
            {!awaitsListing && (
              <PendingEditorFocus pending={pendingEditorFocus} release={setPendingEditorFocus} />
            )}
            <DocumentErrorBoundary
              key={conflict !== null ? 'conflict' : 'document'}
              activeDocName={entry.docName}
              collaborationError={entry.collaborationError}
              previousDocName={previousDocName}
              onNavigateBack={onNavigateBack}
              onRecycle={onRecycle}
              canClaimFocus={isFocusedEditor}
              finishOpeningFocus={finishOpeningFocus}
              announce={announce}
              onFallbackLeave={setPendingEditorFocus}
            >
              <Suspense
                fallback={
                  <>
                    {pendingPresence}
                    {warmHtml && isDualEditor ? (
                      <WarmContentFallback html={warmHtml} isActive={isFocusedEditor} />
                    ) : (
                      <EditorSkeleton />
                    )}
                  </>
                }
              >
                {conflict !== null ? (
                  <LazyDiffViewBoundary docName={entry.docName} conflict={conflict} />
                ) : (
                  <DocumentBoundary
                    docName={entry.docName}
                    provider={entry.provider}
                    collaborationError={entry.collaborationError}
                  >
                    {finishOpeningFocus && <OpeningFileSettled finish={finishOpeningFocus} />}
                    {awaitsListing ? (
                      listingError === null ? (
                        <>
                          {pendingPresence}
                          <EditorSkeleton />
                        </>
                      ) : (
                        <ListingFailedState
                          message={listingError}
                          onRetry={onRetryListing}
                          canClaimFocus={isFocusedEditor}
                          onLeave={setPendingEditorFocus}
                          announce={announce}
                        />
                      )
                    ) : isMermaid ? (
                      /*
                       * Swaps the editor CHILDREN inside the same DocumentBoundary so the hybrid
                       * render tree + Y.Doc identity of precedent #activity-suspense-use-promise(warm-activity-cold-suspense) are preserved.
                       */
                      <MermaidDocEditor
                        docName={entry.docName}
                        provider={entry.provider}
                        isSourceMode={effectiveIsSourceMode}
                      />
                    ) : isExcalidraw ? (
                      <Suspense fallback={<EditorSkeleton />}>
                        <ExcalidrawDocEditor
                          key={entry.poolEventId}
                          provider={entry.provider}
                          canClaimFocus={isFocusedEditor}
                          announce={announce}
                        />
                      </Suspense>
                    ) : isTextDoc ? (
                      <TextDocEditor
                        docName={entry.docName}
                        provider={entry.provider}
                        canClaimRenameFocus={isFocusedEditor}
                      />
                    ) : (
                      <div
                        className={deckPreview ? SLIDE_DECK_GRID_CLASS : markdownColumnClass}
                        data-testid={liveDeck ? 'slide-deck-editor' : undefined}
                        data-slide-deck-editor={deckPreview ? '' : undefined}
                      >
                        <div
                          className={
                            deckPreview
                              ? SLIDE_DECK_SOURCE_CLASS
                              : cn(markdownColumnClass, !effectiveIsSourceMode && 'min-h-0')
                          }
                        >
                          <EditorFocusWitness
                            key={sourceForced ? 'deck' : 'page'}
                            hadFocus={editorHadFocus}
                          />
                          {!effectiveIsSourceMode &&
                            (isManagedArtifactDocName(entry.docName) || isBrainSkill ? (
                              <Suspense fallback={null}>
                                <ManagedArtifactProperties
                                  docName={entry.docName}
                                  provider={entry.provider}
                                />
                              </Suspense>
                            ) : (
                              <>
                                <PageHeader provider={entry.provider} />
                                <PropertyPanel provider={entry.provider} />
                              </>
                            ))}
                          <div
                            ref={bodyAnchorRef}
                            aria-hidden
                            className="h-0"
                            {...{ [BODY_ANCHOR_ATTR]: '' }}
                          />
                          <div className="relative flex-1">
                            {gate.renderSource ? (
                              <div
                                className={
                                  effectiveIsSourceMode ? 'h-full' : 'ok-mode-hidden h-full'
                                }
                              >
                                <SourceEditorSlot
                                  entry={entry}
                                  isActive={isVisible}
                                  isSourceMode={effectiveIsSourceMode}
                                  isSlideDeck={liveDeck}
                                  canClaimRenameFocus={isFocusedEditor && effectiveIsSourceMode}
                                  editorPlaceholder={editorPlaceholder}
                                />
                              </div>
                            ) : null}
                            {rendersVisualEditor ? (
                              <div
                                className={
                                  effectiveIsSourceMode ? 'ok-mode-hidden h-full' : 'h-full'
                                }
                              >
                                <TiptapEditor
                                  key={`${entry.docName}-${entry.poolEventId}`}
                                  provider={entry.provider}
                                  placeholder={editorPlaceholder}
                                  isSourceMode={effectiveIsSourceMode}
                                  canClaimRenameFocus={isFocusedEditor && !effectiveIsSourceMode}
                                  renameFocusSettled={!isNewDoc}
                                  portalTarget={portalTarget}
                                />
                              </div>
                            ) : null}
                          </div>
                        </div>
                        {deckPreview && (
                          <Suspense fallback={null}>
                            <SlidePreview provider={entry.provider} visible={isVisible} />
                          </Suspense>
                        )}
                      </div>
                    )}
                  </DocumentBoundary>
                )}
              </Suspense>
            </DocumentErrorBoundary>
          </>
        )}
      </ScrollPreservingContainer>
      {toolbar && conflict === null && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 z-10 h-2 bg-linear-to-b from-background to-transparent"
        />
      )}
      {toolbar}
    </ParkingActivity>
  );
}
