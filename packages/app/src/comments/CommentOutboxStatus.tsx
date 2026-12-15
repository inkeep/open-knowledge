import {
  type CommentThread,
  commentDocName,
  commentOperationTarget,
} from '@inkeep/openknowledge-core/comments-api';
import { isSameResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  createContext,
  type ReactNode,
  type RefObject,
  use,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { heldControlProps, useWriteHoldNotice } from '@/components/BrainOpenStatus';
import { CopyFailureLine } from '@/components/copy/CopyFailureLine';
import { CopyLabelButton } from '@/components/copy/CopyLabelButton';
import { useCopyAction } from '@/components/copy/use-copy';
import { useFailureToast } from '@/components/failure-toast';
import { Button } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';
import {
  type CommentDraftScope,
  type CommentOutboxRecord,
  commentDraftStorageFailure,
  listCommentOutboxEntries,
  openCommentDraftSession,
  removeUnreadableCommentOutbox,
  requestCommentOutboxRetry,
  restoreCommentOutbox,
  sameCommentDraftScope,
  subscribeCommentDraftChanges,
  type UnreadableCommentOutboxRecord,
  updateCommentOutbox,
} from './comment-draft-repository';
import { draftFromCommentMessage } from './comment-mention-draft';
import {
  COMMENT_MESSAGE_ITEM_CLASS,
  COMMENT_OWN_BUBBLE_CLASS,
  CommentAnchorQuote,
  CommentMessageHeader,
  CommentMessageMark,
  CommentMessageText,
  CommentVisibilityBadge,
  RemovedNotice,
  UNDO_WINDOW_MS,
} from './comment-message-parts';
import {
  deriveOutboxCardView,
  type OutboxCardView,
  outboxCardBusy,
  outboxCardDiscardable,
  outboxCardMayExist,
  outboxCardRetries,
  outboxCardShowsRecovery,
} from './machines/outbox-card-view';
import {
  classifyOutboxRecord,
  compareQueuedOperations,
  messagesCarryPost,
  type OutboxCheck,
  type OutboxRecordStateKind,
  type OutboxStopReason,
  outboxRecordLabel,
  stepOutboxRecord,
  supersedesEdit,
} from './machines/outbox-record-machine';
import { subscribeCommentOutboxEnqueued } from './outbox-enqueued';
import { reportOutboxRecordTransition } from './outbox-record-telemetry';
import { useCommentDraftScope } from './use-comment-draft';
import { releasePendingCommentAnchor } from './v1-lifecycle';

type DisplayDraft = NonNullable<CommentOutboxRecord['displayDraft']>;

const OUTBOX_DRIVEN_STATES: ReadonlySet<OutboxRecordStateKind> = new Set([
  'queued',
  'sending',
  'waiting',
  'signed-out',
  'posted',
]);

function cardState(record: CommentOutboxRecord): string {
  return [record.status, record.unconfirmed ?? '', record.parked ?? ''].join(':');
}

function PostedStoppedMessage({
  kind,
  signedOut,
}: {
  kind: CommentOutboxRecord['operation']['kind'];
  signedOut: boolean;
}) {
  if (kind === 'reply')
    return signedOut ? (
      <Trans>
        Your reply was posted. Sign in, then choose Try again to refresh this view. Your text is
        kept here.
      </Trans>
    ) : (
      <Trans>
        Your reply was posted, but this view could not be refreshed. Your text is kept here.
      </Trans>
    );
  if (kind === 'edit')
    return signedOut ? (
      <Trans>
        Your edit was saved. Sign in, then choose Try again to refresh this view. Your text is kept
        here.
      </Trans>
    ) : (
      <Trans>
        Your edit was saved, but this view could not be refreshed. Your text is kept here.
      </Trans>
    );
  return signedOut ? (
    <Trans>
      Your comment was posted. Sign in, then choose Try again to refresh this view. Your text is
      kept here.
    </Trans>
  ) : (
    <Trans>
      Your comment was posted, but this view could not be refreshed. Your text is kept here.
    </Trans>
  );
}

function StatusMessage({
  view,
  kind,
}: {
  view: OutboxCardView;
  kind: CommentOutboxRecord['operation']['kind'];
}) {
  const edit = kind === 'edit';
  switch (view.kind) {
    case 'posting':
    case 'posted':
      return null;
    case 'posted-refresh-stopped':
      return <PostedStoppedMessage kind={kind} signedOut={view.signedOut} />;
    case 'queued-offline':
      return edit ? <Trans>Queued to save</Trans> : <Trans>Queued to post</Trans>;
    case 'paused-sign-in':
      return edit ? (
        <Trans>Saving paused; access or connection needs attention.</Trans>
      ) : (
        <Trans>Posting paused; access or connection needs attention.</Trans>
      );
    case 'failed':
      if (view.notAuthor)
        return (
          <Trans>
            Could not save this edit: only the person who wrote this comment can change it. Your
            text is kept here.
          </Trans>
        );
      return edit ? (
        <Trans>Could not save this edit. Your text is kept here.</Trans>
      ) : (
        <Trans>Could not post this comment. Your text is kept here.</Trans>
      );
    case 'stopped':
      return <StoppedMessage why={view.why} check={view.check} edit={edit} />;
    case 'retrying':
      if (!view.mayExist)
        return edit ? <Trans>Queued to save</Trans> : <Trans>Queued to post</Trans>;
      if (view.resend)
        return (
          <Trans>
            Could not confirm that this comment was posted. OpenKnowledge will send it again without
            posting it twice.
          </Trans>
        );
      return edit ? (
        <Trans>Could not confirm that this edit was saved. OpenKnowledge will check again.</Trans>
      ) : (
        <Trans>
          Could not confirm that this comment was posted. OpenKnowledge will check again.
        </Trans>
      );
  }
}

function StoppedMessage({
  why,
  check,
  edit,
}: {
  why: OutboxStopReason;
  check: OutboxCheck | null;
  edit: boolean;
}) {
  if (why === 'storage-full')
    return (
      <>
        {edit ? (
          <Trans>Could not save this edit. Your text is kept here.</Trans>
        ) : (
          <Trans>Could not post this comment. Your text is kept here.</Trans>
        )}{' '}
        <Trans>
          This brain is full. Keep this window open so you don't lose unsaved changes. Delete pages
          and empty the trash to free space, or start a new brain for more room.
        </Trans>
      </>
    );
  if (why === 'absent')
    return edit ? (
      <Trans>
        Could not confirm that this edit was saved, and the comment does not show it now. Your text
        is kept here.
      </Trans>
    ) : (
      <Trans>
        Could not confirm that this comment was posted, and it is not on the server now. Your text
        is kept here.
      </Trans>
    );
  if (check === 'read-back')
    return edit ? (
      <Trans>
        Could not confirm that this edit was saved after several tries, so OpenKnowledge stopped
        checking. Your text is kept here.
      </Trans>
    ) : (
      <Trans>
        Could not confirm that this comment was posted after several tries, so OpenKnowledge stopped
        checking. Your text is kept here.
      </Trans>
    );
  if (check === 'resend')
    return (
      <Trans>
        Could not confirm that this comment was posted after several tries, so OpenKnowledge stopped
        trying. Your text is kept here.
      </Trans>
    );
  return edit ? (
    <Trans>
      Could not save this edit after several tries, so OpenKnowledge stopped trying. Your text is
      kept here.
    </Trans>
  ) : (
    <Trans>
      Could not post this comment after several tries, so OpenKnowledge stopped trying. Your text is
      kept here.
    </Trans>
  );
}

interface ReplyContext {
  readonly docName: string;
  readonly rootBody: string | undefined;
}

function ReplyContextLabel({ context, id }: { context: ReplyContext; id: string }) {
  return (
    <div id={id} className="flex w-full flex-col gap-1 text-xs text-muted-foreground">
      <div className="flex min-w-0 items-center gap-1.5">
        <span>
          <Trans>Reply</Trans>
        </span>{' '}
        <span className="truncate">{context.docName}</span>
      </div>
      {context.rootBody !== undefined && (
        <p className="line-clamp-2 rounded border-l-2 bg-muted/40 px-2 py-1">
          “{context.rootBody}”
        </p>
      )}
    </div>
  );
}

function RecoveryActions({
  text,
  textId,
  copyable,
  retryButton,
  discardButton,
}: {
  text: string;
  textId: string | undefined;
  copyable: boolean;
  retryButton: ReactNode;
  discardButton: ReactNode;
}) {
  const { t } = useLingui();
  const copy = useCopyAction(text, { valueId: textId });
  return (
    <>
      <CopyFailureLine action={copy} />
      <div className="flex flex-wrap gap-2" data-outbox-actions="">
        {retryButton}
        {copyable && <CopyLabelButton action={copy} label={t`Copy text`} size="sm" />}
        {discardButton}
      </div>
    </>
  );
}

function currentCardView(record: CommentOutboxRecord): OutboxCardView {
  return deriveOutboxCardView(record, typeof navigator === 'undefined' || navigator.onLine);
}

function pendingDraft(record: CommentOutboxRecord): DisplayDraft {
  return record.displayDraft ?? { body: record.operation.payload.body, mentions: [] };
}

function CardStatus({
  record,
  view,
  statusId,
  textId,
  testId,
  retry,
  discard,
}: {
  record: CommentOutboxRecord;
  view: OutboxCardView;
  statusId: string;
  textId: string | undefined;
  testId?: string;
  retry: () => void;
  discard: () => void;
}) {
  const hold = useWriteHoldNotice('comment');
  const edit = record.operation.kind === 'edit';
  const mayExist = outboxCardMayExist(view);
  const showRecovery = outboxCardShowsRecovery(view);
  const discardable = outboxCardDiscardable(view);
  const cancellable = view.kind === 'queued-offline' && view.cancellable;
  return (
    <div
      className={showRecovery ? 'flex flex-col items-start gap-1.5' : 'contents'}
      data-testid={testId}
    >
      <p
        id={statusId}
        role="status"
        className={showRecovery ? 'text-xs text-muted-foreground' : 'sr-only'}
      >
        {!showRecovery ? null : mayExist ? (
          <span key={`${view.kind}:may-exist`}>
            <StatusMessage view={view} kind={record.operation.kind} />{' '}
            <Trans>Dismiss only removes this copy from this device.</Trans>
          </span>
        ) : (
          <span key={view.kind}>
            <StatusMessage view={view} kind={record.operation.kind} />
          </span>
        )}
      </p>
      {showRecovery && hold !== null && (
        <span id={hold.reasonId} hidden>
          {hold.reason}
        </span>
      )}
      {showRecovery && (
        <RecoveryActions
          text={record.displayDraft?.body ?? record.operation.payload.body}
          textId={textId}
          copyable={discardable}
          retryButton={
            outboxCardRetries(view) && (
              <Button
                size="sm"
                variant="outline"
                {...heldControlProps(hold)}
                className="aria-disabled:opacity-50"
                onClick={() => {
                  if (hold === null) retry();
                }}
              >
                {view.kind !== 'stopped' || view.why !== 'absent' ? (
                  <Trans>Try again</Trans>
                ) : edit ? (
                  <Trans>Save again</Trans>
                ) : (
                  <Trans>Post again</Trans>
                )}
              </Button>
            )
          }
          discardButton={
            discardable && (
              <Button size="sm" variant="ghost" aria-describedby={statusId} onClick={discard}>
                {cancellable ? (
                  <Trans>Cancel</Trans>
                ) : mayExist ? (
                  <Trans>Dismiss</Trans>
                ) : (
                  <Trans>Remove</Trans>
                )}
              </Button>
            )
          }
        />
      )}
    </div>
  );
}

function OptimisticCommentCard({
  record,
  replyContext,
  cardRef,
  retry,
  discard,
}: {
  record: CommentOutboxRecord;
  replyContext: ReplyContext | undefined;
  cardRef: (element: HTMLElement | null) => void;
  retry: () => void;
  discard: () => void;
}) {
  const ids = useId();
  const draft = record.displayDraft;
  const visibility =
    record.operation.kind === 'create'
      ? record.operation.payload.visibility
      : record.displayDraft?.visibility;
  const view = currentCardView(record);
  const statusId = `${ids}-status`;
  const metaId = `${ids}-meta`;
  const bodyId = `${ids}-body`;
  const contextId = `${ids}-context`;
  const cardLabel = draft === undefined ? statusId : `${metaId} ${bodyId}`;
  return (
    <article
      ref={cardRef}
      tabIndex={-1}
      aria-labelledby={replyContext === undefined ? cardLabel : `${contextId} ${cardLabel}`}
      className="flex flex-col gap-3 rounded-lg border p-3 transition-[box-shadow,border-color,background-color]"
      aria-busy={outboxCardBusy(view)}
      data-comment-thread-card=""
      data-outbox-card={record.operation.operationId}
      data-testid={`comment-outbox-${record.operation.operationId}`}
    >
      {replyContext !== undefined && <ReplyContextLabel context={replyContext} id={contextId} />}
      {visibility !== undefined && <CommentVisibilityBadge visibility={visibility} />}
      {record.anchor !== undefined && <CommentAnchorQuote text={record.anchor.text} />}
      {draft !== undefined && (
        <div className={COMMENT_MESSAGE_ITEM_CLASS}>
          <div className={COMMENT_OWN_BUBBLE_CLASS}>
            <CommentMessageText
              id={bodyId}
              draft={draft}
              resolvedMentions={[]}
              resolvedDocuments={[]}
              pending
              active={false}
            />
          </div>
          <CommentMessageHeader
            own
            metaId={metaId}
            author={<Trans>You</Trans>}
            at={record.operation.clientCreatedAt}
          />
        </div>
      )}
      <CardStatus
        record={record}
        view={view}
        statusId={statusId}
        textId={draft === undefined ? undefined : bodyId}
        retry={retry}
        discard={discard}
      />
    </article>
  );
}

function PendingReply({
  record,
  reservesEditControl,
  cardRef,
  retry,
  discard,
}: {
  record: CommentOutboxRecord;
  reservesEditControl: boolean;
  cardRef: (element: HTMLElement | null) => void;
  retry: () => void;
  discard: () => void;
}) {
  const ids = useId();
  const view = currentCardView(record);
  const metaId = `${ids}-meta`;
  const bodyId = `${ids}-body`;
  return (
    <li
      ref={cardRef}
      tabIndex={-1}
      aria-labelledby={`${metaId} ${bodyId}`}
      aria-busy={outboxCardBusy(view)}
      className={COMMENT_MESSAGE_ITEM_CLASS}
      data-outbox-card={record.operation.operationId}
      data-testid={`comment-outbox-${record.operation.operationId}`}
    >
      <div className={COMMENT_OWN_BUBBLE_CLASS}>
        <CommentMessageText
          id={bodyId}
          draft={pendingDraft(record)}
          resolvedMentions={[]}
          resolvedDocuments={[]}
          pending
          active={false}
        />
      </div>
      <CommentMessageHeader
        own
        metaId={metaId}
        author={<Trans>You</Trans>}
        at={record.operation.clientCreatedAt}
        marks={
          !outboxCardShowsRecovery(view) && (
            <CommentMessageMark>
              <Trans>Sending</Trans>
            </CommentMessageMark>
          )
        }
        reservesControl={reservesEditControl}
      />
      <CardStatus
        record={record}
        view={view}
        statusId={`${ids}-status`}
        textId={bodyId}
        retry={retry}
        discard={discard}
      />
    </li>
  );
}

function PendingEditStatus({
  record,
  textId,
  retry,
  discard,
}: {
  record: CommentOutboxRecord;
  textId: string;
  retry: () => void;
  discard: () => void;
}) {
  const statusId = `${useId()}-status`;
  return (
    <CardStatus
      record={record}
      view={currentCardView(record)}
      statusId={statusId}
      textId={textId}
      testId={`comment-outbox-${record.operation.operationId}`}
      retry={retry}
      discard={discard}
    />
  );
}

function UnreadableCommentCard({
  entry,
  cardRef,
  remove,
}: {
  entry: UnreadableCommentOutboxRecord;
  cardRef: (element: HTMLElement | null) => void;
  remove: () => void;
}) {
  const statusId = `${useId()}-status`;
  return (
    <article
      ref={cardRef}
      tabIndex={-1}
      aria-labelledby={statusId}
      className="flex flex-col items-start gap-1.5 rounded-lg border p-2.5"
      data-outbox-card={entry.key}
      data-testid="comment-outbox-unreadable"
    >
      <p id={statusId} role="status" className="text-xs text-muted-foreground">
        <Trans>
          This queued comment was saved by a different version of OpenKnowledge and cannot be shown
          here. Remove deletes it from this device.
        </Trans>
      </p>
      <div className="flex flex-wrap gap-2" data-outbox-actions="">
        <Button size="sm" variant="ghost" aria-describedby={statusId} onClick={remove}>
          <Trans>Remove</Trans>
        </Button>
      </div>
    </article>
  );
}

function RemovedCommentCard({
  operationId,
  cardRef,
  undo,
  replyContext,
}: {
  replyContext: ReplyContext | undefined;
  operationId: string;
  cardRef: (element: HTMLElement | null) => void;
  undo: () => void;
}) {
  const id = useId();
  const statusId = `${id}-status`;
  const contextId = `${id}-context`;
  return (
    <article
      ref={cardRef}
      tabIndex={-1}
      aria-labelledby={replyContext === undefined ? statusId : `${contextId} ${statusId}`}
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed p-2.5"
      data-outbox-card={operationId}
      data-testid={`comment-outbox-removed-${operationId}`}
    >
      {replyContext !== undefined && <ReplyContextLabel context={replyContext} id={contextId} />}
      <RemovedNotice statusId={statusId} undo={undo} />
    </article>
  );
}

function RemovedReply({
  operationId,
  cardRef,
  undo,
}: {
  operationId: string;
  cardRef: (element: HTMLElement | null) => void;
  undo: () => void;
}) {
  const statusId = `${useId()}-status`;
  return (
    <li
      ref={cardRef}
      tabIndex={-1}
      aria-labelledby={statusId}
      className={cn(
        COMMENT_MESSAGE_ITEM_CLASS,
        'flex-row flex-wrap items-center justify-between gap-2',
      )}
      data-outbox-card={operationId}
      data-testid={`comment-outbox-removed-${operationId}`}
    >
      <RemovedNotice statusId={statusId} undo={undo} />
    </li>
  );
}

function RemovedEdit({ operationId, undo }: { operationId: string; undo: () => void }) {
  const statusId = `${useId()}-status`;
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2"
      data-testid={`comment-outbox-removed-${operationId}`}
    >
      <RemovedNotice statusId={statusId} undo={undo} />
    </div>
  );
}

async function discardRecord(
  scope: CommentDraftScope,
  shown: CommentOutboxRecord,
): Promise<boolean> {
  const session = await openCommentDraftSession(scope);
  const operationId = shown.operation.operationId;
  const outcome = { removed: false };
  await updateCommentOutbox(session, operationId, (current) => {
    if (cardState(current) !== cardState(shown)) return current;
    const { step, next } = stepOutboxRecord(current, { kind: 'user-discard' });
    if (step.kind !== 'move') return current;
    outcome.removed = next === null;
    return next;
  });
  if (outcome.removed) reportOutboxRecordTransition(operationId, 'discarded', 'user-discard');
  return outcome.removed;
}

async function restoreRecord(scope: CommentDraftScope, record: CommentOutboxRecord): Promise<void> {
  const session = await openCommentDraftSession(scope);
  await restoreCommentOutbox(session, record);
}

async function retryRecord(scope: CommentDraftScope, shown: CommentOutboxRecord): Promise<void> {
  const session = await openCommentDraftSession(scope);
  const outcome = { moved: false };
  const reopened = await updateCommentOutbox(session, shown.operation.operationId, (current) => {
    if (cardState(current) !== cardState(shown)) return current;
    const { step, next } = stepOutboxRecord(current, { kind: 'user-retry', at: Date.now() });
    if (step.kind !== 'move') return current;
    outcome.moved = true;
    return next;
  });
  if (outcome.moved && reopened !== null)
    reportOutboxRecordTransition(
      shown.operation.operationId,
      outboxRecordLabel(reopened),
      'user-retry',
    );
}

interface RemovedEntry {
  readonly record: CommentOutboxRecord;
  readonly restoring: boolean;
}

type OutboxAlert = {
  readonly kind: 'write';
  readonly key: string;
  readonly card: string;
  readonly state: string;
};

function threadsCarryEdit(
  threads: readonly CommentThread[],
  edit: Extract<CommentOutboxRecord['operation'], { kind: 'edit' }>,
): boolean {
  return threads.some(
    (candidate) =>
      isSameResourceId('commentThread', candidate.id, edit.threadId) &&
      messagesCarryPost(edit, candidate.messages),
  );
}

function threadDrawsOperation(
  thread: CommentThread,
  operation: Exclude<CommentOutboxRecord['operation'], { kind: 'create' }>,
): boolean {
  return (
    operation.kind === 'reply' ||
    thread.messages.some((message) =>
      isSameResourceId('commentMessage', message.id, operation.messageId),
    )
  );
}

function firstAction(card: HTMLElement): HTMLElement | null {
  return card.querySelector<HTMLElement>('[data-outbox-actions] button');
}

interface OutboxSnapshot {
  readonly key: string;
  readonly items: CommentOutboxRecord[];
  readonly unreadable: UnreadableCommentOutboxRecord[];
  readonly failed: boolean;
}

const OutboxContext = createContext<OutboxSnapshot | null>(null);

interface EnqueuedEntry {
  readonly seq: number;
  readonly record: CommentOutboxRecord;
  readonly replaced: readonly string[];
}

interface StoredOutbox extends OutboxSnapshot {
  readonly enqueued: readonly EnqueuedEntry[];
}

function useOutboxSnapshot(scope: CommentDraftScope | null): OutboxSnapshot {
  const key = JSON.stringify(scope);
  const [stored, setStored] = useState<StoredOutbox>({
    key: '',
    items: [],
    unreadable: [],
    failed: false,
    enqueued: [],
  });
  useEffect(() => {
    if (!scope) return;
    let active = true;
    let reading = false;
    let stale = false;
    let enqueues = 0;
    const read = async () => {
      const covered = enqueues;
      try {
        const session = await openCommentDraftSession(scope);
        const { records: items, unreadable } = await listCommentOutboxEntries(session);
        if (active)
          setStored((previous) => {
            const enqueued =
              previous.key === key ? previous.enqueued.filter((entry) => entry.seq > covered) : [];
            const unchanged =
              previous.key === key &&
              !previous.failed &&
              enqueued.length === previous.enqueued.length &&
              JSON.stringify([previous.items, previous.unreadable]) ===
                JSON.stringify([items, unreadable]);
            return unchanged ? previous : { key, items, unreadable, failed: false, enqueued };
          });
      } catch (error) {
        if (commentDraftStorageFailure(error) === null) throw error;
        if (active)
          setStored((previous) => ({
            key,
            items: previous.key === key ? previous.items : [],
            unreadable: previous.key === key ? previous.unreadable : [],
            failed: true,
            enqueued: previous.key === key ? previous.enqueued : [],
          }));
      }
    };
    const refresh = (): Promise<void> => {
      if (reading) {
        stale = true;
        return Promise.resolve();
      }
      reading = true;
      stale = false;
      return read().then(
        () => {
          reading = false;
          if (stale && active) return refresh();
        },
        (error: unknown) => {
          reading = false;
          throw error;
        },
      );
    };
    void refresh();
    const stop = subscribeCommentDraftChanges((event) => {
      if (event.backendId === scope.backendId && event.principalId === scope.principalId)
        void refresh();
    });
    const stopEnqueued = subscribeCommentOutboxEnqueued((enqueued) => {
      if (!active || !sameCommentDraftScope(enqueued.scope, scope)) return;
      enqueues += 1;
      const entry = { seq: enqueues, record: enqueued.record, replaced: enqueued.replaced };
      setStored((previous) =>
        previous.key === key
          ? { ...previous, enqueued: [...previous.enqueued, entry] }
          : { key, items: [], unreadable: [], failed: false, enqueued: [entry] },
      );
    });
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      stop();
      stopEnqueued();
      window.removeEventListener('focus', refresh);
    };
  }, [key, scope]);
  const read = new Set(stored.items.map((record) => record.operation.operationId));
  const gone = new Set(stored.enqueued.flatMap((entry) => entry.replaced));
  return {
    key: stored.key,
    items: [
      ...stored.items.filter((record) => !gone.has(record.operation.operationId)),
      ...stored.enqueued
        .map((entry) => entry.record)
        .filter(
          (record) =>
            !read.has(record.operation.operationId) && !gone.has(record.operation.operationId),
        ),
    ],
    unreadable: stored.unreadable,
    failed: stored.failed,
  };
}

export function CommentOutboxProvider({ children }: { children: ReactNode }) {
  const scope = useCommentDraftScope();
  const snapshot = useOutboxSnapshot(scope);
  return (
    <OutboxContext value={snapshot}>
      {scope !== null && snapshot.key === JSON.stringify(scope) && snapshot.failed && (
        <p role="alert" className="text-xs text-destructive">
          <Trans>Queued comments could not be read on this device.</Trans>
        </p>
      )}
      {children}
    </OutboxContext>
  );
}

type CommentOutboxProps = {
  focusFallback?: RefObject<HTMLElement | null>;
  docId: string | null;
  threadIds?: readonly string[];
  threadsDrawnInPlace?: readonly CommentThread[];
  threads?: readonly CommentThread[];
};

type ShownEntry =
  | { readonly removed: false; readonly record: CommentOutboxRecord }
  | ({ readonly removed: true } & RemovedEntry);

function useOutboxCards({
  belongsHere,
  unreadableHere,
  focusFallback,
}: {
  belongsHere: (record: CommentOutboxRecord) => boolean;
  unreadableHere: (entry: UnreadableCommentOutboxRecord) => boolean;
  focusFallback: RefObject<HTMLElement | null> | undefined;
}) {
  const scope = useCommentDraftScope();
  const key = JSON.stringify(scope);
  const records = use(OutboxContext);
  if (records === null) throw new Error('Queued comments require CommentOutboxProvider.');
  const { t } = useLingui();
  const [failure, setFailure] = useState<OutboxAlert | null>(null);
  const [removed, setRemoved] = useState<{
    key: string;
    entries: readonly RemovedEntry[];
  }>({ key: '', entries: [] });
  const undoTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const cards = useRef(new Map<string, HTMLElement>());
  const focused = useRef<{ card: string; element: HTMLElement } | null>(null);
  const held = useRef<string | null>(null);
  const renderedOrder = useRef<readonly string[]>([]);
  useEffect(() => {
    if (!scope) return;
    const undoTimersOfScope = undoTimers.current;
    return () => {
      for (const [operationId, timer] of undoTimersOfScope) {
        clearTimeout(timer);
        releasePendingCommentAnchor(operationId);
      }
      undoTimersOfScope.clear();
    };
  }, [scope]);
  const current = records.key === key;
  const visible = current ? records.items.filter(belongsHere) : [];
  const unreadable = current ? records.unreadable.filter(unreadableHere) : [];
  const listedIds = new Set(
    current ? records.items.map((record) => record.operation.operationId) : [],
  );
  const removedHere = removed.key === key ? removed.entries : [];
  const listed = (entry: RemovedEntry) => listedIds.has(entry.record.operation.operationId);
  const replaced = (entry: RemovedEntry) =>
    !entry.restoring &&
    current &&
    records.items.some((record) => supersedesEdit(record.operation, entry.record.operation));
  const settled = (entry: RemovedEntry) => (entry.restoring && listed(entry)) || replaced(entry);
  if (removedHere.some(settled))
    setRemoved({
      key,
      entries: removedHere.filter((entry) => !settled(entry)),
    });
  const undoable = removedHere.filter(
    (entry) => !listed(entry) && !replaced(entry) && belongsHere(entry.record),
  );
  const shown: ShownEntry[] = [
    ...visible.map((record) => ({ removed: false as const, record })),
    ...undoable.map((entry) => ({ removed: true as const, ...entry })),
  ].sort((left, right) => compareQueuedOperations(left.record.operation, right.record.operation));
  const order = [
    ...shown.map((entry) => entry.record.operation.operationId),
    ...unreadable.map((entry) => entry.key),
  ];
  const states = new Map<string, string>([
    ...shown.map((entry): [string, string] => [
      entry.record.operation.operationId,
      entry.removed ? 'removed' : cardState(entry.record),
    ]),
    ...unreadable.map((entry): [string, string] => [entry.key, 'unreadable']),
  ]);
  const alert =
    failure !== null && failure.key === key && states.get(failure.card) === failure.state;
  useFailureToast(
    alert
      ? t`This device could not save that change to a queued comment, so its text is still here.`
      : null,
  );

  function focusCard(id: string): boolean {
    const card = cards.current.get(id);
    if (card === undefined) return false;
    const action = firstAction(card);
    if (action !== null) {
      action.focus();
      return true;
    }
    held.current = id;
    card.focus();
    return true;
  }

  function restoreFocus(id: string, previous: readonly string[]): void {
    if (focusCard(id)) return;
    const index = previous.indexOf(id);
    const neighbours =
      index < 0 ? order : [...previous.slice(index + 1), ...previous.slice(0, index).reverse()];
    const withAction = neighbours.find((neighbour) => {
      const card = cards.current.get(neighbour);
      return card !== undefined && firstAction(card) !== null;
    });
    const target = withAction ?? neighbours.find((neighbour) => cards.current.has(neighbour));
    if (target !== undefined && focusCard(target)) return;
    focusFallback?.current?.focus();
  }

  useLayoutEffect(() => {
    const previous = renderedOrder.current;
    renderedOrder.current = order;
    const active = document.activeElement;
    const holding = held.current;
    if (holding !== null) {
      const card = cards.current.get(holding);
      if (card !== undefined && active === card) {
        const action = firstAction(card);
        if (action !== null) {
          held.current = null;
          action.focus();
        }
        return;
      }
      held.current = null;
    }
    const last = focused.current;
    if (last === null || last.element.isConnected) return;
    if (active !== null && active !== document.body) return;
    focused.current = null;
    restoreFocus(last.card, previous);
  });

  if (!scope) return null;
  const draftScope = scope;

  function trackFocus(container: HTMLElement | null) {
    if (container === null) return;
    const remember = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLElement)) return;
      const id = event.target.closest<HTMLElement>('[data-outbox-card]')?.dataset.outboxCard;
      focused.current = id === undefined ? null : { card: id, element: event.target };
    };
    const clear = () => {
      focused.current = null;
      held.current = null;
    };
    const forget = (event: FocusEvent) => {
      const left = event.target;
      if (event.relatedTarget instanceof Node) {
        if (!container.contains(event.relatedTarget)) clear();
        return;
      }
      queueMicrotask(() => {
        if (!(left instanceof Node) || !left.isConnected || document.activeElement === left) return;
        if (focused.current?.element === left) clear();
      });
    };
    container.addEventListener('focusin', remember);
    container.addEventListener('focusout', forget);
    return () => {
      container.removeEventListener('focusin', remember);
      container.removeEventListener('focusout', forget);
    };
  }

  function bindCard(ids: readonly string[]): (element: HTMLElement | null) => void {
    return (element) => {
      for (const id of ids) {
        if (element === null) cards.current.delete(id);
        else cards.current.set(id, element);
      }
    };
  }

  function storageFailureReporter(card: string): (error: unknown) => void {
    const state = states.get(card) ?? '';
    return (error) => {
      if (commentDraftStorageFailure(error) === null) throw error;
      setFailure({ kind: 'write', key, card, state });
    };
  }

  function stopUndoTimer(operationId: string): void {
    const timer = undoTimers.current.get(operationId);
    if (timer !== undefined) clearTimeout(timer);
    undoTimers.current.delete(operationId);
  }

  function dropRemoved(operationId: string): void {
    setRemoved((previous) => ({
      key: previous.key,
      entries: previous.entries.filter(
        (entry) => entry.record.operation.operationId !== operationId,
      ),
    }));
  }

  function setRemovedEntry(entry: RemovedEntry): void {
    const operationId = entry.record.operation.operationId;
    setRemoved((previous) => ({
      key,
      entries: [
        ...(previous.key === key ? previous.entries : []).filter(
          (other) => other.record.operation.operationId !== operationId,
        ),
        entry,
      ],
    }));
  }

  function offerUndo(record: CommentOutboxRecord): void {
    const operationId = record.operation.operationId;
    stopUndoTimer(operationId);
    setRemovedEntry({ record, restoring: false });
    undoTimers.current.set(
      operationId,
      setTimeout(() => {
        undoTimers.current.delete(operationId);
        releasePendingCommentAnchor(operationId);
        dropRemoved(operationId);
      }, UNDO_WINDOW_MS),
    );
  }

  function withdrawUndo(operationId: string): void {
    stopUndoTimer(operationId);
    dropRemoved(operationId);
  }

  function undo({ record, restoring }: RemovedEntry): void {
    if (restoring) return;
    const operationId = record.operation.operationId;
    stopUndoTimer(operationId);
    setFailure(null);
    setRemovedEntry({ record, restoring: true });
    void restoreRecord(draftScope, record).catch((error: unknown) => {
      if (commentDraftStorageFailure(error) === 'edit-replaced') {
        withdrawUndo(operationId);
        return;
      }
      offerUndo(record);
      storageFailureReporter(operationId)(error);
    });
  }

  function discard(record: CommentOutboxRecord): void {
    const operationId = record.operation.operationId;
    setFailure(null);
    offerUndo(record);
    void discardRecord(draftScope, record)
      .then((gone) => {
        if (!gone) withdrawUndo(operationId);
      })
      .catch((error: unknown) => {
        withdrawUndo(operationId);
        storageFailureReporter(operationId)(error);
      });
  }

  function retry(record: CommentOutboxRecord): void {
    setFailure(null);
    void retryRecord(draftScope, record)
      .then(() => requestCommentOutboxRetry(draftScope))
      .catch(storageFailureReporter(record.operation.operationId));
  }

  function removeUnreadable(entry: UnreadableCommentOutboxRecord): void {
    setFailure(null);
    void openCommentDraftSession(draftScope)
      .then((session) => removeUnreadableCommentOutbox(session, entry.key))
      .catch(storageFailureReporter(entry.key));
  }

  return {
    shown,
    unreadable,
    alert,
    empty: order.length === 0 && !alert,
    trackFocus,
    bindCard,
    undo,
    discard,
    retry,
    removeUnreadable,
  };
}

function WriteFailureAlert() {
  return (
    <p role="alert" className="text-xs text-destructive">
      <Trans>
        This device could not save that change to a queued comment, so its text is still here.
      </Trans>
    </p>
  );
}

export function CommentOutboxStatus({
  docId,
  threadIds = [],
  threadsDrawnInPlace = [],
  threads = [],
  focusFallback,
}: CommentOutboxProps) {
  const listsThread = (ids: readonly string[], threadId: string) =>
    ids.some((id) => isSameResourceId('commentThread', id, threadId));
  function drawnInThread(record: CommentOutboxRecord): boolean {
    const { operation } = record;
    if (operation.kind === 'create') return false;
    const drawn = threadsDrawnInPlace.find((candidate) =>
      isSameResourceId('commentThread', candidate.id, operation.threadId),
    );
    return drawn !== undefined && threadDrawsOperation(drawn, operation);
  }
  function belongsHere(record: CommentOutboxRecord): boolean {
    if (docId !== null && record.docId !== docId) return false;
    if (drawnInThread(record)) return false;
    if (record.operation.kind === 'create')
      return (
        !OUTBOX_DRIVEN_STATES.has(classifyOutboxRecord(record).kind) ||
        !listsThread(
          threadIds,
          record.threadId ?? commentOperationTarget(record.operation).threadId,
        )
      );
    if (record.operation.kind === 'reply' || record.status !== 'confirmed') return true;
    return !threadsCarryEdit(threads, record.operation);
  }
  const outbox = useOutboxCards({
    belongsHere,
    unreadableHere: (entry) => docId === null || entry.docId === null || entry.docId === docId,
    focusFallback,
  });
  if (outbox === null || outbox.empty) return null;
  const { shown, unreadable, alert, trackFocus, bindCard, undo, discard, retry, removeUnreadable } =
    outbox;

  return (
    <div ref={trackFocus} className="flex flex-col gap-2">
      {alert && <WriteFailureAlert />}
      {shown.map((entry) => {
        const { record } = entry;
        const operationId = record.operation.operationId;
        let replyContext: ReplyContext | undefined;
        if (record.operation.kind === 'reply') {
          const replyThreadId = record.operation.threadId;
          const parentThread = threads.find((candidate) => candidate.id === replyThreadId);
          const root = parentThread?.messages[0];
          replyContext = {
            docName:
              (parentThread === undefined ? null : commentDocName(parentThread)) ?? record.docId,
            rootBody: root === undefined ? undefined : draftFromCommentMessage(root).body,
          };
        }
        const cardRef = bindCard([operationId]);
        if (entry.removed)
          return (
            <RemovedCommentCard
              replyContext={replyContext}
              key={`removed:${operationId}`}
              operationId={operationId}
              cardRef={cardRef}
              undo={() => undo(entry)}
            />
          );
        return (
          <OptimisticCommentCard
            key={operationId}
            record={record}
            replyContext={replyContext}
            cardRef={cardRef}
            discard={() => discard(record)}
            retry={() => retry(record)}
          />
        );
      })}
      {unreadable.map((entry) => (
        <UnreadableCommentCard
          key={entry.key}
          entry={entry}
          cardRef={bindCard([entry.key])}
          remove={() => removeUnreadable(entry)}
        />
      ))}
    </div>
  );
}

interface PendingEditCard {
  readonly cardId: string;
  readonly cardRef: (element: HTMLElement | null) => void;
  readonly renderStatus: (textId: string) => ReactNode;
}

export type PendingMessageEdit =
  | (PendingEditCard & {
      readonly kind: 'pending';
      readonly draft: DisplayDraft;
      readonly saving: boolean;
      readonly busy: boolean;
      readonly replaceable: boolean;
    })
  | (PendingEditCard & { readonly kind: 'removed' });

export interface ThreadOutbox {
  readonly replies: ReactNode;
  readonly alert: ReactNode;
  readonly trackFocus: ((container: HTMLElement | null) => (() => void) | undefined) | undefined;
  readonly edit: (messageId: string) => PendingMessageEdit | undefined;
}

export function useThreadOutbox(
  thread: CommentThread,
  {
    focusFallback,
    reservesEditControl,
  }: { focusFallback: RefObject<HTMLElement | null>; reservesEditControl: boolean },
): ThreadOutbox {
  function belongsHere(record: CommentOutboxRecord): boolean {
    const { operation } = record;
    if (record.docId !== thread.documentId || operation.kind === 'create') return false;
    if (!isSameResourceId('commentThread', operation.threadId, thread.id)) return false;
    if (!threadDrawsOperation(thread, operation)) return false;
    if (operation.kind === 'reply') return !messagesCarryPost(operation, thread.messages);
    return record.status !== 'confirmed' || !messagesCarryPost(operation, thread.messages);
  }
  const outbox = useOutboxCards({ belongsHere, unreadableHere: () => false, focusFallback });
  if (outbox === null)
    return { replies: null, alert: null, trackFocus: undefined, edit: () => undefined };

  const edit = (messageId: string): PendingMessageEdit | undefined => {
    const entries = outbox.shown.filter(
      ({ record }) =>
        record.operation.kind === 'edit' &&
        isSameResourceId('commentMessage', record.operation.messageId, messageId),
    );
    const newest = entries.at(-1);
    if (newest === undefined) return undefined;
    const live = entries.filter((entry) => !entry.removed).map(({ record }) => record);
    const pending = live.at(-1);
    const card: PendingEditCard = {
      cardId: newest.record.operation.operationId,
      cardRef: outbox.bindCard(entries.map(({ record }) => record.operation.operationId)),
      renderStatus: (textId) =>
        entries.map((entry) => {
          const { record } = entry;
          const operationId = record.operation.operationId;
          return entry.removed ? (
            <RemovedEdit
              key={`removed:${operationId}`}
              operationId={operationId}
              undo={() => outbox.undo(entry)}
            />
          ) : (
            <PendingEditStatus
              key={operationId}
              record={record}
              textId={textId}
              retry={() => outbox.retry(record)}
              discard={() => outbox.discard(record)}
            />
          );
        }),
    };
    if (pending === undefined) return { ...card, kind: 'removed' };
    const view = currentCardView(pending);
    return {
      ...card,
      kind: 'pending',
      draft: pendingDraft(pending),
      saving: !outboxCardShowsRecovery(view),
      busy: outboxCardBusy(view),
      replaceable: live.every(
        (record) => stepOutboxRecord(record, { kind: 'replaced' }).step.kind === 'move',
      ),
    };
  };

  return {
    replies: outbox.shown
      .filter(({ record }) => record.operation.kind === 'reply')
      .map((entry) => {
        const { record } = entry;
        const operationId = record.operation.operationId;
        const cardRef = outbox.bindCard([operationId]);
        return entry.removed ? (
          <RemovedReply
            key={`removed:${operationId}`}
            operationId={operationId}
            cardRef={cardRef}
            undo={() => outbox.undo(entry)}
          />
        ) : (
          <PendingReply
            key={operationId}
            record={record}
            reservesEditControl={reservesEditControl}
            cardRef={cardRef}
            retry={() => outbox.retry(record)}
            discard={() => outbox.discard(record)}
          />
        );
      }),
    alert: outbox.alert ? <WriteFailureAlert /> : null,
    trackFocus: outbox.trackFocus,
    edit,
  };
}
