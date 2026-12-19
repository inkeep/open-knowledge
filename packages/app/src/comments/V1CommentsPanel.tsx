import {
  type CommentThread,
  type CommentThreadStatus,
  commentPath,
  commentThreadStatusOf,
} from '@inkeep/openknowledge-core/comments-api';
import { DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import { Trans, useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/react';
import { CheckCheck, ChevronRight, RefreshCw } from 'lucide-react';
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useDelayedBusy } from '@/cloud-web/use-delayed-busy';
import { useWriteHoldNotice } from '@/components/BrainOpenStatus';
import { useFailureToast } from '@/components/failure-toast';
import { LiveAnnouncement, useAnnouncement } from '@/components/LiveAnnouncement';
import type { PanelScope } from '@/components/PanelScopeHeader';
import { Button } from '@/components/ui/base-button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';
import { Toggle } from '@/components/ui/base-toggle';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import {
  Panel,
  PanelBody,
  PanelCount,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelTitle,
} from '@/components/ui/panel';
import { Spinner } from '@/components/ui/spinner';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { smoothScrollBehavior } from '@/hooks/use-reduced-motion';
import { isDesktopPage, useControlPlane } from '@/lib/brain-capabilities';
import {
  cloudActionOfflineCopy,
  cloudUnavailableOfflineCopy,
  isCloudBrain,
} from '@/lib/cloud-connection-copy';
import { hashFromThreadId } from '@/lib/doc-hash';
import { copyableLinkForHash, useDocumentLinkAddress } from '@/lib/document-link';
import {
  clientOutdatedGuidance,
  gatewayFailureGuidance,
  unreadableAnswerGuidance,
} from '@/lib/public-api-guidance';
import { REASON_COPY } from '@/lib/reason-copy';
import { compareTimes } from '@/lib/time';
import { useCloudOfflineRetry } from '@/lib/use-cloud-offline-retry';
import { cn } from '@/lib/utils';
import { CommentAnchorCleanupStatus } from './CommentAnchorCleanupStatus';
import { CommentOutboxProvider, CommentOutboxStatus } from './CommentOutboxStatus';
import { CommentsAccessNotice } from './CommentsAccessNotice';
import { CommentsLoadingCards } from './CommentsLoadingCards';
import { retryCommentAgentRequest } from './comment-agent-requests';
import { commentAudience } from './comment-audience';
import {
  clearCommentAnchorCleanup,
  openCommentDraftSession,
  saveCommentAnchorCleanup,
} from './comment-draft-repository';
import { useCommentFindHighlights } from './comment-find';
import {
  COMMENT_ANCHOR_PRESENTATION,
  deriveSavedCommentAnchor,
  useReportedCommentAnchors,
} from './machines/anchor-status';
import {
  CARD_ACTION_APPLIED as APPLIED,
  type CardActionOutcome,
  CARD_ACTION_FAILED as FAILED,
} from './machines/card-action-machine';
import { useReportedCommentsListLiveness } from './machines/list-liveness';
import { deriveCommentsListReadiness, useCommentsPanelState } from './machines/panel-readiness';
import type { PrincipalStateKind } from './machines/principal-machine';
import { SAVED_PASSAGE_UNREAD } from './machines/saved-passage-machine';
import type { ThreadCardFocusRequest } from './machines/thread-selection-machine';
import { scrollPropertyRowIntoView } from './property-row-rect';
import { revealComment } from './reveal-comment';
import { useSavedPassages } from './saved-passages';
import { scrollAnchorIntoView } from './scroll-to-anchor';
import {
  cancelThreadCardFocus,
  emitLinkedThreadShown,
  emitOpenThread,
  getLinkedComment,
  getOpenThread,
  getThreadCardFocusRequest,
  subscribeOpenThread,
  takeThreadCardFocusRequest,
  toggleThread,
  useOpenThread,
} from './thread-bus';
import { useCommentDraftScope } from './use-comment-draft';
import { V1ThreadCard } from './V1ThreadCard';
import {
  type CommentsFailure,
  type CommentsResult,
  deleteCommentMessage,
  deleteCommentThread,
} from './v1-client';
import {
  commentMarkCleanupNeeded,
  commentThreadLocator,
  deleteAnchoredCommentThread,
  deriveCommentThreadAnchorStates,
  isReadOnlyCommentEditor,
  reattachCommentThread,
  setCommentThreadStatus,
} from './v1-lifecycle';
import {
  currentCommentsScope,
  getCommentsSnapshot,
  refreshCommentThreads,
  type ShownCommentThreadChange,
  showCommentThreadChange,
  useCommentsListLiveness,
  useCommentThreads,
  useDeletedCommentThreadIds,
} from './v1-store';

const RING_MS = 1_600;

function linkedPart(
  card: HTMLElement,
  threadId: string,
  link: ThreadCardFocusRequest | null,
): { readonly id: string; readonly element: HTMLElement } {
  if (link?.messageId != null) {
    const reply = card.querySelector<HTMLElement>(
      `[data-comment-link-target="${CSS.escape(link.messageId)}"]`,
    );
    if (reply !== null) return { id: link.messageId, element: reply };
  }
  return { id: threadId, element: card };
}

function useRingedCard(): readonly [string | null, (id: string) => void] {
  const [ringed, setRinged] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );
  const ring = (id: string) => {
    setRinged(id);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      setRinged(null);
    }, RING_MS);
  };
  return [ringed, ring];
}

async function forgetCleanup(
  session: Awaited<ReturnType<typeof openCommentDraftSession>>,
  threadId: string,
): Promise<void> {
  try {
    await clearCommentAnchorCleanup(session, threadId);
  } catch (error) {
    console.warn('[comments] the highlight cleanup note of a thread could not be cleared', {
      threadId,
      error,
    });
  }
}

function byThreadCreation<Item extends { thread: CommentThread }>(items: readonly Item[]): Item[] {
  return [...items].sort(
    (a, b) =>
      compareTimes(b.thread.createdAt, a.thread.createdAt) ||
      a.thread.id.localeCompare(b.thread.id),
  );
}

export type V1CommentsListScope =
  | { docId: string; view?: PanelScope }
  | { docId: null; view: 'project' };

type V1CommentsPanelProps = V1CommentsListScope & {
  onScreen?: boolean;
  allowUnopenedEdit?: boolean;
  documentPath?: string;
  editor: Editor | null;
  principalId: string | null;
  principalReadiness?: PrincipalStateKind;
  scopeSwitch?: ReactNode;
  onDestinationComplete?: (target: HTMLElement) => void;
  awaiting?: ReactNode;
  awaitingShown?: boolean;
};

export function V1CommentsPanel({
  docId,
  onScreen = true,
  allowUnopenedEdit = false,
  documentPath,
  editor,
  principalId,
  principalReadiness,
  view = 'doc',
  scopeSwitch,
  onDestinationComplete,
  awaiting,
  awaitingShown = false,
}: V1CommentsPanelProps) {
  const { t } = useLingui();
  const controlPlane = useControlPlane();
  const linkAddress = useDocumentLinkAddress();
  const desktop = isDesktopPage();
  const draftScope = useCommentDraftScope();
  const snapshot = useCommentThreads(view === 'doc' ? docId : null);
  const activeId = useOpenThread();
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(new Set());
  const [showResolved, setShowResolved] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [selectionNeededFor, setSelectionNeededFor] = useState<string | null>(null);
  useFailureToast(failure);
  const [focusedId, ring] = useRingedCard();
  const deletedThreadIds = useDeletedCommentThreadIds();
  const hold = useWriteHoldNotice('comment');
  const [, setEditorRevision] = useState(0);
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const panelRef = useRef<HTMLElement>(null);
  useCommentFindHighlights(panelRef);
  const retryRef = useRef<HTMLButtonElement>(null);
  const focusedInBody = useRef<Element | null>(null);
  const shownStatus = useRef(snapshot.status);
  const refreshingCachedList = useDelayedBusy(snapshot.status === 'cached');
  const titleId = useId();
  const [passageAnnouncement, announcePassages] = useAnnouncement();
  const scope = currentCommentsScope(view === 'doc' ? docId : null);
  const offline = isCloudBrain() && snapshot.failure?.reason === 'unreachable';
  useCloudOfflineRetry(
    offline ? cloudUnavailableOfflineCopy() : null,
    () => void refreshCommentThreads(scope),
  );

  useLayoutEffect(() => {
    const previous = shownStatus.current;
    shownStatus.current = snapshot.status;
    if (previous !== 'cached' || snapshot.status !== 'error') return;
    const last = focusedInBody.current;
    if (last === null || last.isConnected) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    retryRef.current?.focus();
  }, [snapshot.status]);

  useEffect(() => {
    if (editor === null) return;
    const update = () => setEditorRevision((revision) => revision + 1);
    editor.on('update', update);
    return () => {
      editor.off('update', update);
    };
  }, [editor]);

  const savedPassages = useSavedPassages({
    threads: snapshot.threads,
    enabled: editor === null || view !== 'doc',
    scope: {
      liveDocId: editor === null ? null : docId,
      fallbackPath: view === 'doc' ? documentPath : undefined,
    },
    onListStale: () => void refreshCommentThreads(scope),
    onUnloaded: () => announcePassages(t`Some commented text couldn't be loaded.`),
  });

  function savedThreadAnchor(thread: CommentThread) {
    if (thread.target.kind === 'unknown')
      return { thread, anchorState: 'unsupported' as const, anchorText: null };
    if (thread.target.kind !== 'text') {
      return { thread, anchorState: 'attached' as const, anchorText: null };
    }
    const listed = thread.passage;
    return {
      thread,
      ...deriveSavedCommentAnchor(
        listed === null
          ? (savedPassages.passages.get(thread.id) ?? SAVED_PASSAGE_UNREAD)
          : { kind: 'listed', passage: listed },
      ),
    };
  }

  const anchored = byThreadCreation(
    (() => {
      if (view === 'doc') {
        return editor === null
          ? snapshot.threads.map(savedThreadAnchor)
          : deriveCommentThreadAnchorStates(editor, snapshot.threads);
      }
      const current =
        editor === null
          ? new Map<string, ReturnType<typeof deriveCommentThreadAnchorStates>[number]>()
          : new Map(
              deriveCommentThreadAnchorStates(
                editor,
                snapshot.threads.filter((thread) => thread.documentId === docId),
              ).map((item) => [item.thread.id, item]),
            );
      return snapshot.threads.map((thread) => current.get(thread.id) ?? savedThreadAnchor(thread));
    })(),
  );

  function scrollEditorToThread(
    thread: CommentThread,
    {
      liveEditor = editor,
      instant = false,
    }: { liveEditor?: Editor | null; instant?: boolean } = {},
  ): HTMLElement | null {
    if (thread.target.kind === 'unknown') return null;
    if (thread.target.kind === 'property') {
      const row = scrollPropertyRowIntoView(thread.target.key, { instant });
      return row?.querySelector<HTMLElement>('textarea, input') ?? row;
    }
    if (liveEditor === null) return null;
    const editorDom = getEditorView(liveEditor)?.dom ?? null;
    if (thread.target.kind === 'document') return editorDom;
    return scrollAnchorIntoView(
      liveEditor,
      commentThreadLocator(thread),
      documentPath ?? commentPath(thread) ?? thread.documentId,
      { instant },
    )
      ? editorDom
      : null;
  }

  function revealInOpenDocument(threadId: string, onComplete?: (target: HTMLElement) => void) {
    if (documentPath === undefined) return;
    revealComment({
      documentPath,
      threadId,
      onDestinationComplete: onComplete,
      revealInCurrentDocument: (liveEditor) => {
        const thread = getCommentsSnapshot(scope).threads.find((item) => item.id === threadId);
        return thread === undefined
          ? null
          : scrollEditorToThread(thread, { liveEditor, instant: true });
      },
    });
  }

  const showInPanel = useEffectEvent(
    (card: HTMLElement, threadId: string, link: ThreadCardFocusRequest | null): HTMLElement => {
      const { id, element } = linkedPart(card, threadId, link);
      const listHeight = element.closest('[data-slot="panel-body"]')?.clientHeight ?? 0;
      element.scrollIntoView({
        block: link !== null && element.offsetHeight > listHeight ? 'start' : 'center',
        behavior: smoothScrollBehavior(),
      });
      ring(id);
      return element;
    },
  );

  const revealLinkedThread = useEffectEvent((threadId: string) => {
    const linked = snapshot.threads.find((thread) => thread.id === threadId);
    if (linked === undefined) return;
    if (commentThreadStatusOf(linked) === 'resolved' && !showResolved) {
      setShowResolved(true);
      return;
    }
    const card = cardRefs.current.get(threadId);
    if (card === undefined || (!desktop && (!onScreen || card.closest('[inert]') !== null))) return;
    const link = getLinkedComment(threadId);
    const missesLinkedReply =
      link?.messageId != null && !linked.messages.some((message) => message.id === link.messageId);
    if (missesLinkedReply && snapshot.refreshing) return;
    if (takeThreadCardFocusRequest(threadId, { waitForDisplay: !desktop })) {
      showInPanel(card, threadId, link).focus({ preventScroll: true });
      if (linked.documentId === docId) revealInOpenDocument(threadId);
    }
    if (desktop || card.getClientRects().length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (!entry || entry.intersectionRect.width === 0 || entry.intersectionRect.height === 0)
          return;
        if (!card.isConnected || card.closest('[inert]') !== null || getOpenThread() !== threadId)
          return;
        if (getThreadCardFocusRequest({ includeExpired: true }) !== threadId) return;
        cancelThreadCardFocus(threadId);
        observer.disconnect();
        emitLinkedThreadShown(threadId);
      },
      { threshold: Number.EPSILON },
    );
    observer.observe(card);
    return () => {
      observer.disconnect();
      observer.takeRecords();
    };
  });

  useEffect(() => {
    const requested = getThreadCardFocusRequest({ includeExpired: !desktop });
    if (requested !== null && requested === activeId) return revealLinkedThread(requested);
  });

  useEffect(() => {
    const focus = (threadId: string) => {
      const link = getLinkedComment(threadId);
      setShowResolved(
        (current) =>
          current ||
          snapshot.threads.some(
            (thread) => thread.id === threadId && commentThreadStatusOf(thread) === 'resolved',
          ),
      );
      requestAnimationFrame(() => {
        const card = cardRefs.current.get(threadId);
        if (card !== undefined) showInPanel(card, threadId, link);
      });
    };
    const stop = subscribeOpenThread((threadId) => {
      if (threadId !== null) focus(threadId);
    });
    return stop;
  }, [snapshot.threads]);

  function loadFailureText(reason: CommentsFailure['reason'] | undefined): string {
    switch (reason) {
      case 'client-outdated':
        return clientOutdatedGuidance();
      case 'forbidden':
      case 'unauthenticated':
        return t`You do not have access to these comments.`;
      case 'not-author':
        return t(REASON_COPY.not_author('message'));
      case 'project-storage-full':
        return t(REASON_COPY.storage_full());
      case 'gateway':
        return gatewayFailureGuidance();
      case 'unreadable':
        return unreadableAnswerGuidance();
      case 'unavailable':
      case 'unreachable':
        return t`Comments are temporarily unavailable.`;
      case 'unconfirmed':
      case 'not-found':
      case 'invalid-request':
      case 'state-invalid':
      case 'request-failed':
      case undefined:
        return t`Comments could not be loaded.`;
    }
  }

  function threadDeleteFailureText(reason: CommentsFailure['reason'] | 'unconfirmed'): string {
    return reason === 'not-author'
      ? t(REASON_COPY.not_author('thread'))
      : t`The thread could not be deleted. Try again.`;
  }

  function unconfirmed(change: ShownCommentThreadChange): CardActionOutcome {
    setFailure(t`Could not confirm the change. Check the latest comments before trying again.`);
    change.answered('unconfirmed');
    return { kind: 'unconfirmed', listed: change.listed };
  }

  function applied(change: ShownCommentThreadChange): CardActionOutcome {
    setFailure(null);
    change.answered('applied');
    return APPLIED;
  }

  function refused(change: ShownCommentThreadChange, failure: string): CardActionOutcome {
    change.failed();
    setFailure(failure);
    return FAILED;
  }

  function settle<Value>(
    result: CommentsResult<Value>,
    change: ShownCommentThreadChange,
  ): CardActionOutcome {
    if (result.ok) return applied(change);
    if (result.reason === 'unconfirmed') return unconfirmed(change);
    if (
      result.reason === 'project-storage-full' ||
      result.reason === 'client-outdated' ||
      result.reason === 'not-author'
    )
      return refused(change, loadFailureText(result.reason));
    return refused(
      change,
      isCloudBrain() && result.reason === 'unreachable'
        ? cloudActionOfflineCopy()
        : t`The comment could not be updated. Try again.`,
    );
  }

  const visible = anchored.filter(
    ({ thread }) => showResolved || commentThreadStatusOf(thread) === 'open',
  );
  const inSection = (section: 'placed' | 'pending' | 'lost') =>
    visible.filter(
      ({ anchorState }) => COMMENT_ANCHOR_PRESENTATION[anchorState].section === section,
    );
  const attached = inSection('placed');
  const contextLost = inSection('lost');
  const unresolved = inSection('pending');
  const brainGroups = (() => {
    const groups = new Map<string, typeof visible>();
    for (const item of visible) {
      const name = commentPath(item.thread) ?? item.thread.documentId;
      const group = groups.get(name);
      if (group === undefined) groups.set(name, [item]);
      else group.push(item);
    }
    return [...groups].map(([documentPath, threads]) => ({ documentPath, threads }));
  })();
  const openCount = anchored.filter(
    ({ thread }) => commentThreadStatusOf(thread) === 'open',
  ).length;
  const resolvedCount = anchored.length - openCount;

  function card(item: (typeof anchored)[number]) {
    const { thread, anchorState, anchorText } = item;
    const presentation = COMMENT_ANCHOR_PRESENTATION[anchorState];

    const selectAnchor = () => {
      const threadPath = commentPath(thread);
      if (thread.documentId !== docId && threadPath !== null && thread.path !== null) {
        revealComment({
          documentPath: threadPath,
          path: DocumentPathSchema.parse(thread.path),
          quote: anchorText ?? (thread.target.kind === 'text' ? (thread.target.quote ?? '') : ''),
          threadId: thread.id,
          ...(thread.target.kind === 'text' && thread.target.quote
            ? { context: thread.target }
            : {}),
          onDestinationComplete,
        });
        return;
      }
      if (
        editor === null &&
        documentPath !== undefined &&
        thread.documentId === docId &&
        (thread.target.kind === 'document' || anchorText !== null)
      ) {
        emitOpenThread(thread.id);
        revealInOpenDocument(thread.id, onDestinationComplete);
        return;
      }
      const destination = scrollEditorToThread(thread);
      emitOpenThread(thread.id);
      if (destination !== null) onDestinationComplete?.(destination);
    };

    const selectCard = () =>
      toggleThread(
        thread.id,
        presentation.selectable ? selectAnchor : () => emitOpenThread(thread.id),
      );

    return (
      <V1ThreadCard
        key={thread.id}
        thread={thread}
        anchorState={anchorState}
        anchorText={anchorText}
        principalId={principalId}
        principalReadiness={principalReadiness}
        active={activeId === thread.id}
        allowUnopenedEdit={allowUnopenedEdit}
        focused={focusedId === thread.id}
        focusedMessageId={focusedId}
        linkTo={
          commentAudience().canChoose
            ? (messageId) =>
                copyableLinkForHash(hashFromThreadId(thread.id, messageId), linkAddress)
            : undefined
        }
        cardRef={(element) => {
          if (element) cardRefs.current.set(thread.id, element);
          else cardRefs.current.delete(thread.id);
        }}
        onDeleteMessage={async (messageId) => {
          const change = showCommentThreadChange(scope, thread, {
            kind: 'delete-message',
            messageId,
          });
          return settle(await deleteCommentMessage(thread.id, messageId), change);
        }}
        onStatus={async (status: CommentThreadStatus) => {
          const change = showCommentThreadChange(scope, thread, {
            kind: status === 'resolved' ? 'resolve' : 'reopen',
          });
          return settle(await setCommentThreadStatus(thread.id, status), change);
        }}
        onRetryAgentRequest={(requestMessageId, agentId) =>
          retryCommentAgentRequest(thread, requestMessageId, agentId)
        }
        onDeleteThread={async () => {
          if (editor === null) {
            const change = showCommentThreadChange(scope, thread, { kind: 'delete-thread' });
            const result = await deleteCommentThread(thread.id);
            if (!result.ok && result.reason === 'unconfirmed') return unconfirmed(change);
            if (!result.ok) return refused(change, threadDeleteFailureText(result.reason));
            return applied(change);
          }
          if (!draftScope) {
            setFailure(t`Comment recovery is unavailable. Try again after reconnecting.`);
            return FAILED;
          }
          const change = showCommentThreadChange(scope, thread, { kind: 'delete-thread' });
          let cleanupSession: Awaited<ReturnType<typeof openCommentDraftSession>> | null = null;
          try {
            if (commentMarkCleanupNeeded(editor, thread.id)) {
              cleanupSession = await openCommentDraftSession(draftScope);
              await saveCommentAnchorCleanup(cleanupSession, thread.documentId, thread.id);
            }
          } catch {
            return refused(
              change,
              t`Comment cleanup could not be saved on this device. Try again.`,
            );
          }
          const result = await deleteAnchoredCommentThread(editor, thread.id);
          if (!result.ok && result.stage === 'thread-delete') {
            if (result.failure.reason === 'unconfirmed') return unconfirmed(change);
            if (cleanupSession !== null) await forgetCleanup(cleanupSession, thread.id);
            return refused(change, threadDeleteFailureText(result.failure.reason));
          }
          if (result.ok && cleanupSession !== null && !isReadOnlyCommentEditor(editor))
            await forgetCleanup(cleanupSession, thread.id);
          return applied(change);
        }}
        onReattach={
          presentation.replaceable &&
          thread.documentId === docId &&
          editor !== null &&
          (hold !== null || !isReadOnlyCommentEditor(editor))
            ? async () => {
                setSelectionNeededFor(null);
                const result = reattachCommentThread(editor, thread.id);
                if (!result.ok) {
                  if (result.reason === 'invalid-selection') {
                    setFailure(null);
                    setSelectionNeededFor(thread.id);
                    return FAILED;
                  }
                  setFailure(
                    result.reason === 'selection-changed'
                      ? t`The selected text changed. Select it again and retry.`
                      : t`The comment could not be updated. Try again.`,
                  );
                  return FAILED;
                }
                setFailure(null);
                emitOpenThread(thread.id);
                return APPLIED;
              }
            : undefined
        }
        reattachNeedsSelection={selectionNeededFor === thread.id}
        onAnchorSelect={selectAnchor}
        canDeleteThread={thread.documentId === docId}
        onSelect={selectCard}
        onRetryAnchor={presentation.retryable ? () => savedPassages.retry(thread.id) : undefined}
      />
    );
  }

  const readiness = deriveCommentsListReadiness({
    cloud: controlPlane.kind === 'cloud',
    status: snapshot.status,
    failure: snapshot.failure?.reason ?? null,
  });
  const panelState = useCommentsPanelState(readiness);
  const liveness = useCommentsListLiveness(view === 'doc' ? docId : null);
  useReportedCommentsListLiveness(liveness);
  useReportedCommentAnchors(
    anchored.map(({ thread, anchorState }) => ({ threadId: thread.id, anchorState })),
  );

  if (readiness.kind === 'refused') return <CommentsAccessNotice why={readiness.why} />;

  return (
    <Panel
      ref={panelRef}
      tabIndex={-1}
      aria-labelledby={titleId}
      aria-busy={snapshot.status === 'loading' || snapshot.refreshing}
      data-comments-state={panelState}
      data-comments-liveness={liveness}
    >
      <LiveAnnouncement announcement={passageAnnouncement} slot="comments-announcement" />
      <PanelHeader>
        <div className="flex min-w-0 items-center gap-2">
          <PanelTitle id={titleId}>
            <Trans>Comments</Trans>
          </PanelTitle>
          <PanelCount>{openCount}</PanelCount>
          {refreshingCachedList && (
            <Spinner aria-hidden="true" className="size-3 text-muted-foreground" />
          )}
        </div>
        {resolvedCount > 0 && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Toggle
                  size="sm"
                  pressed={showResolved}
                  onPressedChange={setShowResolved}
                  aria-label={t`Show resolved`}
                  className="h-6 min-w-6 gap-1 px-1.5 text-muted-foreground data-pressed:bg-primary/10 data-pressed:text-foreground data-pressed:ring-1 data-pressed:ring-inset data-pressed:ring-primary/50"
                />
              }
            >
              <CheckCheck className="size-3.5" />
              <span className="text-[11px] tabular-nums">{resolvedCount}</span>
            </TooltipTrigger>
            <TooltipContent>
              <Trans>Show resolved</Trans>
            </TooltipContent>
          </Tooltip>
        )}
      </PanelHeader>
      {scopeSwitch}
      <PanelBody
        className="relative flex flex-col gap-3"
        onFocus={(event) => {
          focusedInBody.current = event.target;
        }}
        onClick={(event) => {
          const target = event.target;
          if (target instanceof Element && target.closest('[data-comment-thread-card]')) return;
          emitOpenThread(null);
        }}
      >
        {hold !== null && <p className="text-xs text-muted-foreground">{hold.reason}</p>}
        <CommentOutboxProvider>
          {awaiting}
          <CommentOutboxStatus
            focusFallback={panelRef}
            docId={view === 'doc' ? docId : null}
            threads={snapshot.threads}
            threadIds={[...snapshot.threads.map((thread) => thread.id), ...deletedThreadIds]}
            threadsDrawnInPlace={visible
              .filter(
                ({ thread }) =>
                  view !== 'project' ||
                  !collapsedGroups.has(commentPath(thread) ?? thread.documentId),
              )
              .map(({ thread }) => thread)}
            emptyState={
              snapshot.status === 'ready' &&
              visible.length === 0 &&
              !awaitingShown && (
                <PanelEmpty>
                  {showResolved ? (
                    <Trans>No resolved comments.</Trans>
                  ) : (
                    <Trans>No comments yet. Select text in the document to add one.</Trans>
                  )}
                </PanelEmpty>
              )
            }
          />
          <CommentAnchorCleanupStatus docId={view === 'doc' ? docId : null} editor={editor} />
          {(snapshot.status === 'idle' ||
            snapshot.status === 'loading' ||
            (snapshot.status === 'cached' && visible.length === 0)) && <CommentsLoadingCards />}
          {snapshot.status === 'error' && (
            <div className="flex flex-col items-start gap-2">
              <PanelError role="alert">
                {offline
                  ? cloudUnavailableOfflineCopy()
                  : loadFailureText(snapshot.failure?.reason)}
              </PanelError>
              <Button
                ref={retryRef}
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void refreshCommentThreads(scope)}
              >
                <RefreshCw className="size-3.5" />
                <Trans>Try again</Trans>
              </Button>
            </div>
          )}
          {failure !== null && (
            <div className="flex items-start justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-2">
              <PanelError role="alert">{failure}</PanelError>
              <Button type="button" size="sm" variant="ghost" onClick={() => setFailure(null)}>
                <Trans>Dismiss</Trans>
              </Button>
            </div>
          )}
          {view === 'project'
            ? brainGroups.map((group) => (
                <section
                  key={group.documentPath}
                  className="flex flex-col gap-2"
                  aria-label={group.documentPath}
                >
                  <Collapsible
                    open={!collapsedGroups.has(group.documentPath)}
                    onOpenChange={(open) => {
                      setCollapsedGroups((previous) => {
                        const next = new Set(previous);
                        if (open) next.delete(group.documentPath);
                        else next.add(group.documentPath);
                        return next;
                      });
                    }}
                    className="flex flex-col gap-2"
                  >
                    <CollapsibleTrigger
                      title={group.documentPath}
                      aria-label={group.documentPath}
                      onClick={(event) => event.stopPropagation()}
                      className="group flex min-w-0 items-center gap-1.5 rounded text-left text-xs text-muted-foreground hover:text-foreground"
                    >
                      <span className="truncate">{group.documentPath}</span>
                      <span className="shrink-0 rounded-md bg-muted-foreground/5 px-1.5 font-mono text-[11px] tabular-nums">
                        {group.threads.length}
                      </span>
                      <ChevronRight
                        aria-hidden="true"
                        className="size-3 shrink-0 transition-transform group-data-[panel-open]:rotate-90 motion-reduce:transition-none"
                      />
                    </CollapsibleTrigger>
                    <CollapsibleContent className="flex flex-col gap-2">
                      {group.threads.map(card)}
                    </CollapsibleContent>
                  </Collapsible>
                </section>
              ))
            : attached.map(card)}
          {view === 'doc' && unresolved.map(card)}
          {view === 'doc' && contextLost.length > 0 && (
            <section className="flex flex-col gap-2" aria-label={t`Context lost`}>
              <h3
                className={cn(
                  'text-xs font-medium text-muted-foreground',
                  attached.length > 0 && 'border-t pt-3',
                )}
              >
                <Trans>Context lost</Trans>
              </h3>
              {contextLost.map(card)}
            </section>
          )}
        </CommentOutboxProvider>
      </PanelBody>
    </Panel>
  );
}
