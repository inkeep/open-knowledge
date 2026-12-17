import { Trans, useLingui } from '@lingui/react/macro';
import { type FocusEvent, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useFailureToast } from '@/components/failure-toast';
import { Button } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';
import {
  commentAudience,
  commentDraftVisibility,
  normalizeCommentDraftAudience,
} from './comment-audience';
import type { CommentAwaitingDocument } from './comment-awaiting-document';
import {
  awaitingCommentFitsScope,
  awaitingScopeKey,
  type CommentDraftScope,
  commentDraftStorageFailure,
  discardCommentAwaitingDocument,
  openCommentDraftSession,
  queueCommentAwaitingDocument,
} from './comment-draft-repository';
import {
  COMMENT_CARD_CLASS,
  COMMENT_MESSAGE_ITEM_CLASS,
  CommentAnchorQuote,
  CommentCardTopRow,
  CommentMessageHeader,
  CommentMessageMark,
  CommentMessageText,
  CommentVisibilityLabel,
  OwnCommentAvatar,
  RemovedNotice,
  showsPrivateLabel,
  UNDO_WINDOW_MS,
} from './comment-message-parts';
import { reportOutboxRecordTransition } from './outbox-record-telemetry';
import { useCommentDraftScope } from './use-comment-draft';
import { releasePendingCommentAnchor } from './v1-lifecycle';

interface RemovedAwaiting {
  readonly comment: CommentAwaitingDocument;
  readonly scope: CommentDraftScope;
  readonly restoring: boolean;
}

type FocusAfter = 'removed' | 'restored';

export interface AwaitingRemovals {
  readonly removed: readonly RemovedAwaiting[];
  readonly remove: (comment: CommentAwaitingDocument) => void;
  readonly undo: (entry: RemovedAwaiting) => void;
  readonly claimFocus: (operationId: string, card: FocusAfter) => boolean;
  readonly focusIn: (operationId: string, card: FocusAfter) => void;
  readonly focusOut: (
    operationId: string,
    card: FocusAfter,
    event: FocusEvent<HTMLElement>,
  ) => void;
}

function reportRemovalFailure(action: string, operationId: string, error: unknown): boolean {
  const failure = commentDraftStorageFailure(error);
  if (failure === null)
    console.error(
      `[comments] ${action} a comment waiting for its page failed`,
      { operationId },
      error,
    );
  else
    console.warn(
      `[comments] ${action} a comment waiting for its page could not be saved on this device`,
      { operationId, reason: failure },
      error,
    );
  return failure !== null;
}

function focusWasLost(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || !active.isConnected;
}

export function useAwaitingRemovals(listed: readonly CommentAwaitingDocument[]): AwaitingRemovals {
  const { t } = useLingui();
  const scope = useCommentDraftScope();
  const key = scope === null ? '' : awaitingScopeKey(scope);
  const [state, setState] = useState<{ key: string; entries: readonly RemovedAwaiting[] }>({
    key: '',
    entries: [],
  });
  const [failed, setFailed] = useState(false);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const live = useRef<string | null>(null);
  const focusAfter = useRef<{ operationId: string; card: FocusAfter } | null>(null);
  const focusedCard = useRef<{ operationId: string; card: FocusAfter } | null>(null);
  useFailureToast(
    failed
      ? t`This device could not save that change to a queued comment, so its text is still here.`
      : null,
    'toast',
  );
  useEffect(() => {
    live.current = key;
    const pending = timers.current;
    return () => {
      live.current = null;
      focusAfter.current = null;
      focusedCard.current = null;
      for (const [operationId, timer] of pending) {
        clearTimeout(timer);
        releasePendingCommentAnchor(operationId);
      }
      pending.clear();
    };
  }, [key]);

  if (state.key !== key && state.entries.length > 0) setState({ key, entries: [] });
  const entries = state.key === key ? state.entries : [];
  const listedIds = new Set(listed.map((comment) => comment.operationId));
  const settled = entries.filter(
    (entry) => entry.restoring && listedIds.has(entry.comment.operationId),
  );
  if (settled.length > 0)
    setState({ key, entries: entries.filter((entry) => !settled.includes(entry)) });

  const update = (operationId: string, next: RemovedAwaiting | null) =>
    setState((previous) => {
      const kept = (previous.key === key ? previous.entries : []).filter(
        (entry) => entry.comment.operationId !== operationId,
      );
      return { key, entries: next === null ? kept : [...kept, next] };
    });

  const arm = (entry: RemovedAwaiting) => {
    const operationId = entry.comment.operationId;
    timers.current.set(
      operationId,
      setTimeout(() => {
        timers.current.delete(operationId);
        releasePendingCommentAnchor(operationId);
        update(operationId, null);
      }, UNDO_WINDOW_MS),
    );
  };

  const forgetFocus = (operationId: string, card: FocusAfter) => {
    const pending = focusAfter.current;
    if (pending?.operationId === operationId && pending.card === card) focusAfter.current = null;
  };

  function claimFocus(operationId: string, card: FocusAfter): boolean {
    const pending = focusAfter.current;
    const held = focusedCard.current;
    const requested = pending?.operationId === operationId && pending.card === card;
    const wasHere = held?.operationId === operationId && held.card === card;
    if (!requested && !wasHere) return false;
    if (requested) focusAfter.current = null;
    if (!focusWasLost()) return false;
    focusedCard.current = null;
    return true;
  }

  function focusIn(operationId: string, card: FocusAfter): void {
    focusedCard.current = { operationId, card };
  }

  function focusOut(operationId: string, card: FocusAfter, event: FocusEvent<HTMLElement>): void {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    const left = event.target;
    queueMicrotask(() => {
      if (!left.isConnected) return;
      const held = focusedCard.current;
      if (held?.operationId === operationId && held.card === card) focusedCard.current = null;
    });
  }

  function remove(comment: CommentAwaitingDocument): void {
    if (scope === null) return;
    const removedFrom = scope;
    const removedKey = key;
    const { operationId } = comment;
    setFailed(false);
    focusAfter.current = { operationId, card: 'removed' };
    void openCommentDraftSession(removedFrom)
      .then((session) => discardCommentAwaitingDocument(session, operationId))
      .then((gone) => {
        if (!gone) {
          forgetFocus(operationId, 'removed');
          return;
        }
        reportOutboxRecordTransition(operationId, 'discarded', 'user-discard');
        if (live.current !== removedKey) {
          releasePendingCommentAnchor(operationId);
          return;
        }
        const entry = { comment, scope: removedFrom, restoring: false };
        update(operationId, entry);
        arm(entry);
      })
      .catch((error: unknown) => {
        forgetFocus(operationId, 'removed');
        if (reportRemovalFailure('removing', operationId, error)) setFailed(true);
      });
  }

  function undo(entry: RemovedAwaiting): void {
    const { documentPath, draftId, operationId, clientCreatedAt, displayDraft, anchor, branch } =
      entry.comment;
    const timer = timers.current.get(operationId);
    if (timer === undefined) return;
    clearTimeout(timer);
    timers.current.delete(operationId);
    const restoredKey = key;
    setFailed(false);
    update(operationId, { ...entry, restoring: true });
    focusAfter.current = { operationId, card: 'restored' };
    const { backendId, brainKey, principalId } = entry.scope;
    void openCommentDraftSession({
      backendId,
      brainKey,
      principalId,
      ...(branch === undefined ? {} : { branch }),
    })
      .then((session) =>
        queueCommentAwaitingDocument(session, {
          documentPath,
          draftId,
          operationId,
          clientCreatedAt,
          displayDraft,
          ...(anchor === undefined ? {} : { anchor }),
        }),
      )
      .then(() => reportOutboxRecordTransition(operationId, 'queued', 'enqueued'))
      .catch((error: unknown) => {
        forgetFocus(operationId, 'restored');
        if (reportRemovalFailure('restoring', operationId, error)) setFailed(true);
        if (live.current !== restoredKey) {
          releasePendingCommentAnchor(operationId);
          return;
        }
        update(operationId, entry);
        arm(entry);
      });
  }

  return {
    removed: entries.filter(
      (entry) => scope !== null && awaitingCommentFitsScope(entry.comment, scope),
    ),
    remove,
    undo,
    claimFocus,
    focusIn,
    focusOut,
  };
}

export function CommentsAwaitingDocument({
  comments,
  removals,
  documentPath,
}: {
  comments: readonly CommentAwaitingDocument[];
  removals: AwaitingRemovals;
  documentPath?: string;
}) {
  const showPage = documentPath === undefined;
  const shownIds = new Set(comments.map((comment) => comment.operationId));
  const removedHere = removals.removed.filter(
    (entry) =>
      !shownIds.has(entry.comment.operationId) &&
      (showPage || entry.comment.documentPath === documentPath),
  );
  if (comments.length === 0 && removedHere.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      {comments.map((comment) => (
        <AwaitingCommentCard
          key={comment.operationId}
          comment={comment}
          showPage={showPage}
          claimFocus={() => removals.claimFocus(comment.operationId, 'restored')}
          onFocus={() => removals.focusIn(comment.operationId, 'restored')}
          onBlur={(event) => removals.focusOut(comment.operationId, 'restored', event)}
          remove={() => removals.remove(comment)}
        />
      ))}
      {removedHere.map((entry) => (
        <RemovedAwaitingCard
          key={`removed:${entry.comment.operationId}`}
          claimFocus={() => removals.claimFocus(entry.comment.operationId, 'removed')}
          onFocus={() => removals.focusIn(entry.comment.operationId, 'removed')}
          onBlur={(event) => removals.focusOut(entry.comment.operationId, 'removed', event)}
          undo={() => removals.undo(entry)}
        />
      ))}
    </div>
  );
}

function AwaitingCommentCard({
  comment,
  showPage,
  claimFocus,
  onFocus,
  onBlur,
  remove,
}: {
  comment: CommentAwaitingDocument;
  showPage: boolean;
  claimFocus: () => boolean;
  onFocus: () => void;
  onBlur: (event: FocusEvent<HTMLElement>) => void;
  remove: () => void;
}) {
  const ids = useId();
  const removeRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (claimFocus()) removeRef.current?.focus();
  }, [claimFocus]);
  const metaId = `${ids}-meta`;
  const bodyId = `${ids}-body`;
  const audience = commentAudience();
  const draft = normalizeCommentDraftAudience(audience, comment.displayDraft);
  return (
    <article
      tabIndex={-1}
      onFocus={onFocus}
      onBlur={onBlur}
      aria-labelledby={`${metaId} ${bodyId}`}
      aria-busy="true"
      className={cn(COMMENT_CARD_CLASS, 'flex flex-col gap-3 p-3')}
      data-comment-thread-card=""
      data-testid={`comment-awaiting-${comment.operationId}`}
    >
      {showPage && <p className="truncate text-xs text-muted-foreground">{comment.documentPath}</p>}
      <CommentCardTopRow
        anchor={comment.anchor !== undefined && <CommentAnchorQuote text={comment.anchor.text} />}
        corner={
          showsPrivateLabel(commentDraftVisibility(audience, draft.visibility)) && (
            <CommentVisibilityLabel
              visibility={commentDraftVisibility(audience, draft.visibility)}
            />
          )
        }
      />
      <div className={COMMENT_MESSAGE_ITEM_CLASS}>
        <CommentMessageHeader
          metaId={metaId}
          avatar={<OwnCommentAvatar />}
          author={<Trans>You</Trans>}
          at={comment.clientCreatedAt}
          marks={
            <CommentMessageMark>
              <Trans>Sending</Trans>
            </CommentMessageMark>
          }
        />
        <CommentMessageText
          id={bodyId}
          draft={draft}
          resolvedMentions={[]}
          resolvedDocuments={[]}
          pending
          active={false}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          ref={removeRef}
          size="sm"
          variant="ghost"
          aria-describedby={bodyId}
          onClick={remove}
        >
          <Trans>Remove</Trans>
        </Button>
      </div>
    </article>
  );
}

function RemovedAwaitingCard({
  claimFocus,
  onFocus,
  onBlur,
  undo,
}: {
  claimFocus: () => boolean;
  onFocus: () => void;
  onBlur: (event: FocusEvent<HTMLElement>) => void;
  undo: () => void;
}) {
  const statusId = `${useId()}-status`;
  const cardRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (claimFocus())
      cardRef.current?.querySelector<HTMLElement>('[data-outbox-actions] button')?.focus();
  }, [claimFocus]);
  return (
    <article
      ref={cardRef}
      tabIndex={-1}
      onFocus={onFocus}
      onBlur={onBlur}
      aria-labelledby={statusId}
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed p-2.5"
    >
      <RemovedNotice statusId={statusId} undo={undo} />
    </article>
  );
}
