import type { CommentMessage, CommentThread } from '@inkeep/openknowledge-core/comments-api';
import {
  commentThreadStatusOf,
  isCommentAuthor,
  mayDeleteCommentThread,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { ArrowUp, CheckCheck, Copy, MapPin, Pencil, RotateCcw, Trash2, Unlink } from 'lucide-react';
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from 'react';
import {
  HeldTooltipLabel,
  heldControlProps,
  useWriteHoldNotice,
  type WriteHoldNotice,
} from '@/components/BrainOpenStatus';
import { useFailureToast } from '@/components/failure-toast';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { useAgentChatHost } from '@/lib/acp/thread-client';
import { cn } from '@/lib/utils';
import { CommentAccountWait, useCommentAccountWait } from './CommentAccountWait';
import {
  CommentAgentStatusBadge,
  CommentAgentStatusLine,
  commentAgentStatus,
} from './CommentAgentStatus';
import {
  CommentEmojiButton,
  CommentMentionInput,
  type CommentMentionInputHandle,
} from './CommentMentionInput';
import { type PendingMessageEdit, useThreadOutbox } from './CommentOutboxStatus';
import { commentAuthorLabel } from './comment-author-label';
import { confirmCommentDraftNavigation } from './comment-draft-lifecycle';
import { commentDraftStorageFailure } from './comment-draft-repository';
import { commentAgentLabel, draftFromCommentMessage } from './comment-mention-draft';
import {
  COMMENT_MESSAGE_ITEM_CLASS,
  COMMENT_OWN_BUBBLE_CLASS,
  CommentAuthorAvatar,
  CommentMessageHeader,
  CommentMessageMark,
  CommentMessageText,
  CommentVisibilityBadge,
} from './comment-message-parts';
import { commentTextContent, contentFromCommentDraft } from './comment-rich-text';
import type { CommentAnchorStatus } from './machines/anchor-status';
import {
  CARD_ACTION_APPLIED,
  type CardActionOutcome,
  type CardActionRun,
} from './machines/card-action-machine';
import {
  type CardControl,
  cardControlDisabled,
  cardControlShown,
  cardPrincipal,
  deriveMessageControls,
  deriveThreadCardControls,
  useReportedThreadCardControls,
} from './machines/card-controls';
import type { PrincipalStateKind } from './machines/principal-machine';
import { requestOpenAgentChat } from './open-agent-chat';
import { propertyAddress } from './property-address';
import { pointAtThread, releaseThread, toggleThread } from './thread-bus';
import { UnreadableCommentDraft } from './UnreadableCommentDraft';
import { useCardAction } from './use-card-action';
import { useCommentAgentRequests } from './use-comment-agent-requests';
import { useCommentComposer } from './use-comment-composer';
import { useCommentDraft } from './use-comment-draft';
import {
  canStartCommentAgents,
  type MentionableAgent,
  useMentionableAgents,
} from './use-mentionable-agents';
import { readCommentThread } from './v1-client';

function MessageBody({
  message,
  active,
  localAgents,
}: {
  message: CommentMessage;
  active: boolean;
  localAgents: readonly MentionableAgent[];
}) {
  return (
    <CommentMessageText
      draft={draftFromCommentMessage(message, localAgents)}
      resolvedMentions={message.resolvedMentions}
      resolvedDocuments={message.resolvedDocuments}
      pending={false}
      active={active}
    />
  );
}

function MessageView({
  message,
  bodyId,
  docId,
  own,
  localAgents,
  visibility,
  active,
  editControl,
  threadRef,
  agentStatus,
  deleteAction,
  hold,
  pendingEdit,
}: {
  message: CommentMessage;
  bodyId?: string;
  docId: string;
  own: boolean;
  localAgents: readonly MentionableAgent[];
  visibility: CommentThread['visibility'];
  active: boolean;
  editControl: CardControl;
  threadRef: RefObject<HTMLElement | null>;
  agentStatus: ReactNode;
  deleteAction: { deletes: 'message' | 'thread'; control: CardControl; run: () => void };
  hold: WriteHoldNotice | null;
  pendingEdit: PendingMessageEdit | undefined;
}) {
  'use no memo';
  const { t } = useLingui();
  const ids = useId();
  const metaId = `${ids}-meta`;
  const textId = bodyId ?? `${ids}-text`;
  const pending = pendingEdit?.kind === 'pending' ? pendingEdit : null;
  const shownDraft = pending?.draft ?? draftFromCommentMessage(message, localAgents);
  const [editing, setEditing] = useState(false);
  const recovery = useCommentDraft({
    id: `edit:${message.id}`,
    kind: 'edit',
    docId,
    threadId: message.threadId,
    messageId: message.id,
    enabled: own,
    initialValue: draftFromCommentMessage(message, localAgents),
    originalMessage: draftFromCommentMessage(message, localAgents),
  });
  const draft = recovery.value.body;
  const draftMentions = recovery.value.mentions;
  const [latestMessage, setLatestMessage] = useState<CommentMessage | null>(null);
  const composer = useCommentComposer(recovery.revision);
  const [replaceRefusals, setReplaceRefusals] = useState(0);
  const refusedWhileReplacing =
    composer.state.kind === 'refused' && composer.state.reason === 'edit-in-flight';
  const editError = composer.state.kind === 'refused' && !refusedWhileReplacing;
  useFailureToast(editError ? t`Check the latest message before saving your changes again.` : null);
  const replaceWait: WriteHoldNotice | null =
    pending?.replaceable === false
      ? {
          reason: t`Your earlier edit of this message is still saving. You can save once it finishes.`,
          reasonId: `${ids}-replace-wait`,
        }
      : null;
  const editFieldRef = useRef<CommentMentionInputHandle>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const returnFocusToEdit = useRef(false);
  const quietEditTooltip = useRef(false);
  useEffect(() => {
    if (editing || !returnFocusToEdit.current) return;
    returnFocusToEdit.current = false;
    quietEditTooltip.current = true;
    const target = editButtonRef.current ?? threadRef.current;
    target?.focus();
    quietEditTooltip.current = false;
  }, [editing, threadRef]);

  function finishEditing() {
    returnFocusToEdit.current = true;
    setEditing(false);
  }

  function refuseWhileReplacing() {
    composer.refused('edit-in-flight');
    setReplaceRefusals((count) => count + 1);
  }

  async function save() {
    if (hold !== null || recovery.setAside) return;
    if (
      recovery.value.body === shownDraft.body &&
      JSON.stringify(recovery.value.mentions) === JSON.stringify(shownDraft.mentions)
    ) {
      if (await recovery.discard(recovery.revision)) finishEditing();
      return;
    }
    if (draft.trim().length === 0 || recovery.acknowledged) return;
    const revision = recovery.revision;
    if (replaceWait !== null) {
      if (composer.begin('submit', revision)) refuseWhileReplacing();
      return;
    }
    if (!composer.begin(recovery.restored ? 'check' : 'submit', revision)) return;
    if (recovery.restored) {
      const result = await readCommentThread(message.threadId);
      const latest = result.ok
        ? result.value.messages.find((candidate) => candidate.id === message.id)
        : undefined;
      if (!latest) {
        composer.refused('conflict');
        return;
      }
      const original =
        latestMessage?.body ??
        (recovery.originalMessage
          ? serializeCommentDraft(recovery.originalMessage.body, recovery.originalMessage.mentions)
          : null);
      if (original === null || latest.body !== original) {
        setLatestMessage(latest);
        composer.refused('conflict');
        return;
      }
      composer.checked();
    }
    try {
      const queued = await recovery.enqueue(
        revision,
        {
          kind: 'edit',
          operationId: crypto.randomUUID(),
          clientCreatedAt: Date.now(),
          threadId: message.threadId,
          messageId: message.id,
          payload: { body: serializeCommentDraft(draft, draftMentions) },
        },
        undefined,
        {
          onQueued: () => {
            composer.enqueued();
            finishEditing();
          },
        },
      );
      if (!queued) throw new Error('The edit changed before it could be queued.');
    } catch (error) {
      if (commentDraftStorageFailure(error) === 'edit-in-flight') refuseWhileReplacing();
      else composer.refused('not-saved');
    }
  }

  async function closeEdit() {
    await confirmCommentDraftNavigation(finishEditing);
  }

  const authorName = commentAuthorLabel(message);
  const writtenByYou = own && message.actor === null;
  const header = (
    <CommentMessageHeader
      metaId={metaId}
      own={writtenByYou}
      avatar={
        writtenByYou ? undefined : (
          <CommentAuthorAvatar
            actor={message.actor}
            seed={message.createdBy?.userId ?? ''}
            name={authorName ?? t`Unknown`}
          />
        )
      }
      author={
        writtenByYou ? (
          <span key="own">
            <Trans>You</Trans>
          </span>
        ) : authorName ? (
          <span key="name">{authorName}</span>
        ) : (
          <span key="unknown">
            <Trans>Unknown</Trans>
          </span>
        )
      }
      at={message.createdAt}
      marks={
        <>
          {message.updatedAt !== null && (
            <CommentMessageMark>
              <Trans>Edited</Trans>
            </CommentMessageMark>
          )}
          {pending?.saving && (
            <CommentMessageMark>
              <Trans>Saving</Trans>
            </CommentMessageMark>
          )}
        </>
      }
      control={
        cardControlShown(editControl) &&
        !editing && (
          <Tooltip>
            <TooltipTrigger
              onFocus={(event) => {
                if (quietEditTooltip.current) event.preventBaseUIHandler();
              }}
              render={
                <Button
                  ref={editButtonRef}
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t`Edit message`}
                  {...heldControlProps(hold)}
                  disabled={cardControlDisabled(editControl)}
                  onClick={() => {
                    if (hold !== null) return;
                    if (!recovery.restored && (recovery.revision === 0 || draft.length === 0)) {
                      recovery.setValue(shownDraft);
                    }
                    composer.dismiss();
                    setEditing(true);
                  }}
                  className="shrink-0 aria-disabled:opacity-50"
                />
              }
            >
              <Pencil className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent>
              <HeldTooltipLabel hold={hold}>
                <Trans>Edit message</Trans>
              </HeldTooltipLabel>
            </TooltipContent>
          </Tooltip>
        )
      }
    />
  );

  return (
    <li
      ref={pendingEdit?.cardRef}
      tabIndex={pendingEdit === undefined ? undefined : -1}
      aria-labelledby={pendingEdit === undefined ? undefined : `${metaId} ${textId}`}
      aria-busy={editing ? undefined : pending?.busy}
      data-outbox-card={pendingEdit?.cardId}
      className={COMMENT_MESSAGE_ITEM_CLASS}
    >
      {editing && (bodyId !== undefined || pendingEdit !== undefined) && (
        <span id={textId} hidden>
          {commentTextContent(contentFromCommentDraft(shownDraft))}
        </span>
      )}
      {!writtenByYou && header}
      {editing ? (
        <div className="flex flex-col gap-2">
          <CommentMentionInput
            inputRef={editFieldRef}
            focusOnMount="end"
            ariaLabel={t`Edit message`}
            placeholder={t`Edit message`}
            value={draft}
            mentions={draftMentions}
            audience={visibility}
            onChange={(next) => {
              recovery.setValue(next);
            }}
            onSubmit={() => void save()}
            minHeight={48}
            className="text-sm"
          />
          {recovery.setAside ? (
            <UnreadableCommentDraft onSetAside={recovery.setAside} inputRef={editFieldRef} />
          ) : (
            (recovery.error || recovery.acknowledged) && (
              <p role="alert" className="text-xs text-destructive">
                {composer.state.kind === 'queued' || recovery.acknowledged ? (
                  <Trans>Comment posted, but local recovery data could not be cleared.</Trans>
                ) : (
                  <Trans>
                    Unfinished text could not be saved on this device. Keep this window open and try
                    again.
                  </Trans>
                )}
              </p>
            )
          )}
          {editError && (
            <p role="alert" className="text-xs text-destructive">
              <Trans>Check the latest message before saving your changes again.</Trans>
            </p>
          )}
          {replaceWait !== null && (
            <p
              key={refusedWhileReplacing ? `refused-${replaceRefusals}` : 'waiting'}
              id={replaceWait.reasonId}
              role={refusedWhileReplacing ? 'alert' : 'status'}
              className="text-xs text-muted-foreground"
            >
              {replaceWait.reason}
            </p>
          )}
          {latestMessage && (
            <MessageBody message={latestMessage} active={active} localAgents={localAgents} />
          )}
          <div className="flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-2">
              {cardControlShown(deleteAction.control) && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        aria-label={
                          deleteAction.deletes === 'thread' ? t`Delete thread` : t`Delete message`
                        }
                        {...heldControlProps(hold)}
                        disabled={cardControlDisabled(deleteAction.control)}
                        aria-busy={deleteAction.control.kind === 'busy'}
                        onClick={() => {
                          if (hold === null) deleteAction.run();
                        }}
                        className="hover:text-destructive aria-disabled:opacity-50"
                      />
                    }
                  >
                    <Trash2 className="size-3.5" />
                  </TooltipTrigger>
                  <TooltipContent>
                    <HeldTooltipLabel hold={hold}>
                      {deleteAction.deletes === 'thread' ? (
                        <Trans>Delete thread</Trans>
                      ) : (
                        <Trans>Delete message</Trans>
                      )}
                    </HeldTooltipLabel>
                  </TooltipContent>
                </Tooltip>
              )}
              <CommentEmojiButton inputRef={editFieldRef} />
            </div>
            <div className="flex gap-1.5">
              <Button type="button" size="sm" variant="ghost" onClick={() => void closeEdit()}>
                <Trans>Cancel</Trans>
              </Button>
              <Button
                type="button"
                size="sm"
                {...heldControlProps(hold ?? replaceWait)}
                className="aria-disabled:opacity-50"
                disabled={
                  cardControlDisabled(editControl) ||
                  composer.inFlight ||
                  draft.trim().length === 0 ||
                  composer.state.kind === 'queued' ||
                  Boolean(recovery.setAside) ||
                  recovery.acknowledged
                }
                onClick={() => void save()}
              >
                <Trans>Save</Trans>
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div
          data-comment-message-id={message.id}
          className={writtenByYou ? COMMENT_OWN_BUBBLE_CLASS : undefined}
        >
          <CommentMessageText
            id={textId}
            draft={shownDraft}
            resolvedMentions={message.resolvedMentions}
            resolvedDocuments={message.resolvedDocuments}
            pending={pending !== null}
            active={active}
          />
        </div>
      )}
      {writtenByYou && header}
      {!editing && pendingEdit?.renderStatus(textId)}
      {agentStatus}
    </li>
  );
}

export function V1ThreadCard({
  thread,
  anchorState,
  anchorText,
  principalId,
  principalReadiness,
  active,
  allowUnopenedEdit = false,
  focused,
  cardRef,
  onDeleteMessage,
  onStatus,
  onDeleteThread,
  onReattach,
  reattachNeedsSelection = false,
  onAnchorSelect,
  onSelect,
  onRetryAgentRequest,
  onRetryAnchor,
  canDeleteThread = true,
}: {
  thread: CommentThread;
  anchorState: CommentAnchorStatus;
  anchorText: string | null;
  principalId: string | null;
  principalReadiness?: PrincipalStateKind;
  active: boolean;
  allowUnopenedEdit?: boolean;
  focused: boolean;
  cardRef: (element: HTMLElement | null) => void;
  onDeleteMessage: (messageId: string) => Promise<CardActionOutcome>;
  onStatus: (status: 'open' | 'resolved') => Promise<CardActionOutcome>;
  onDeleteThread: CardActionRun;
  onReattach?: CardActionRun;
  reattachNeedsSelection?: boolean;
  onAnchorSelect?: () => void;
  onSelect?: () => void;
  onRetryAgentRequest?: (requestMessageId: string, agentId: string) => Promise<void>;
  onRetryAnchor?: () => void;
  canDeleteThread?: boolean;
}) {
  'use no memo';
  const { t } = useLingui();
  const chatHost = useAgentChatHost();
  const replyRecovery = useCommentDraft({
    id: `reply:${thread.id}`,
    kind: 'reply',
    docId: thread.documentId,
    threadId: thread.id,
  });
  const threadRef = useRef<HTMLElement | null>(null);
  const replyFieldRef = useRef<CommentMentionInputHandle>(null);
  const rootMessageId = useId();
  const reply = replyRecovery.value.body;
  const replyMentions = replyRecovery.value.mentions;
  const agents = useMentionableAgents();
  const canRunAgents = canStartCommentAgents();
  const agentRequests = useCommentAgentRequests(canRunAgents).filter(
    (request) =>
      request.threadId === thread.id &&
      thread.messages.some(
        (message) =>
          message.id === request.requestMessageId &&
          principalId !== null &&
          isCommentAuthor(message, principalId),
      ),
  );
  const latestRequest = agentRequests.at(-1);
  const hold = useWriteHoldNotice('comment');
  const action = useCardAction();
  const replyComposer = useCommentComposer(replyRecovery.revision);
  const replyAccountWait = useCommentAccountWait(replyRecovery.waitingOn);
  const replyError = replyComposer.state.kind === 'refused';
  useFailureToast(replyError ? t`Could not post this comment. Your text is kept here.` : null);
  const status = commentThreadStatusOf(thread);
  const controlInputs = {
    principal: cardPrincipal(principalId, principalReadiness),
    selected: active,
    allowUnopenedEdit,
    held: hold !== null,
    action: action.state,
    replying: replyComposer.inFlight,
    deletable: canDeleteThread,
    thread: {
      status,
      authoredBy: (principal: string) => mayDeleteCommentThread(thread, principal),
      messageCount: thread.messages.length,
    },
  };
  const controls = deriveThreadCardControls(controlInputs);
  const showReply = cardControlShown(controls.reply);
  const controlsState = useReportedThreadCardControls(controls.state);
  const pending = useThreadOutbox(thread, {
    focusFallback: threadRef,
    reservesEditControl:
      principalId !== null &&
      cardControlShown(deriveMessageControls(controlInputs, () => true).edit),
  });
  const pointedThreadId = thread.id;
  useEffect(
    () => () => {
      releaseThread('hover', pointedThreadId);
      releaseThread('focus', pointedThreadId);
    },
    [pointedThreadId],
  );

  function submitReply() {
    if (
      hold !== null ||
      reply.trim().length === 0 ||
      controls.reply.kind !== 'enabled' ||
      replyRecovery.setAside ||
      replyRecovery.acknowledged ||
      replyRecovery.waitingOn === 'account'
    )
      return;
    const revision = replyRecovery.revision;
    if (!replyComposer.begin('submit', revision)) return;
    let body: string;
    try {
      body = serializeCommentDraft(reply, replyMentions);
    } catch {
      replyComposer.refused('unserializable');
      return;
    }
    void replyRecovery
      .enqueue(revision, {
        kind: 'reply',
        operationId: crypto.randomUUID(),
        clientCreatedAt: Date.now(),
        threadId: thread.id,
        payload: { body },
      })
      .then(
        (queued) => (queued ? replyComposer.enqueued() : replyComposer.kept()),
        () => replyComposer.refused('not-saved'),
      );
  }

  const storedQuote =
    thread.target.kind === 'text' && thread.target.quote ? thread.target.quote : null;
  const lostQuote = anchorState === 'context-lost' ? storedQuote : null;
  const reattachButton =
    onReattach === undefined ? null : (
      <div className="flex flex-col items-start">
        <Button
          type="button"
          size="sm"
          variant="outline"
          {...heldControlProps(hold)}
          disabled={cardControlDisabled(controls.reattach)}
          className="aria-disabled:opacity-50"
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            if (hold === null) action.run('reattach', onReattach);
          }}
        >
          <MapPin className="size-3.5" />
          <Trans>Re-place on selected text</Trans>
        </Button>
        <p role="status" className="text-xs text-muted-foreground not-empty:mt-1.5">
          {reattachNeedsSelection ? (
            <span>
              <Trans>Select text in the page, then try again.</Trans>
            </span>
          ) : null}
        </p>
      </div>
    );

  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- the card keeps its nested controls as the keyboard interaction points; this click only connects card whitespace and message text to the editor anchor.
    <article
      ref={(element) => {
        threadRef.current = element;
        cardRef(element);
      }}
      tabIndex={-1}
      aria-labelledby={thread.messages.length > 0 ? rootMessageId : undefined}
      className={cn(
        'flex cursor-pointer flex-col gap-3 rounded-lg border p-3 outline-none transition-[box-shadow,border-color,background-color] focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none',
        active && 'border-primary',
        focused && 'ring-2 ring-primary',
        status === 'resolved' && 'opacity-75',
      )}
      aria-busy={
        controlsState === 'waiting:action' ||
        controlsState === 'waiting:list' ||
        anchorState === 'loading'
      }
      data-comments-card-state={controlsState}
      onPointerEnter={() => pointAtThread('hover', thread.id)}
      onPointerLeave={() => releaseThread('hover', thread.id)}
      onFocusCapture={() => pointAtThread('focus', thread.id)}
      onBlurCapture={() => releaseThread('focus', thread.id)}
      onClick={(event) => {
        const target = event.target as HTMLElement | null;
        if (
          target?.closest('button, [role="textbox"], a, input, textarea, [data-comment-composer]')
        )
          return;
        const selection = window.getSelection();
        if (
          selection !== null &&
          !selection.isCollapsed &&
          selection.anchorNode !== null &&
          event.currentTarget.contains(selection.anchorNode)
        ) {
          return;
        }
        if (onSelect === undefined) toggleThread(thread.id);
        else onSelect();
      }}
      data-comment-thread-card=""
      data-testid={`comment-thread-${thread.id}`}
    >
      {hold !== null && (
        <span id={hold.reasonId} hidden>
          {hold.reason}
        </span>
      )}
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <CommentVisibilityBadge visibility={thread.visibility} />
          {status === 'open' && latestRequest !== undefined && (
            <CommentAgentStatusBadge status={commentAgentStatus(latestRequest.state, false)} />
          )}
          {status === 'resolved' && (
            <Badge variant="outline" className="gap-1">
              <CheckCheck className="size-3" />
              <Trans>Resolved</Trans>
            </Badge>
          )}
          {anchorState === 'context-lost' && (
            <Badge variant="destructive" className="gap-1">
              <Unlink className="size-3" />
              <Trans>Context lost</Trans>
            </Badge>
          )}
          {anchorState === 'ambiguous' && (
            <Badge variant="outline" className="gap-1">
              <Copy className="size-3" />
              <Trans>Text repeated</Trans>
            </Badge>
          )}
          {anchorState === 'loading' && (
            <Badge variant="outline">
              <Trans>Loading</Trans>
            </Badge>
          )}
        </div>
        <div className="flex shrink-0 gap-0.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={status === 'open' ? t`Resolve` : t`Reopen`}
                  {...heldControlProps(hold)}
                  disabled={cardControlDisabled(controls.resolve)}
                  aria-busy={controls.resolve.kind === 'busy'}
                  className="aria-disabled:opacity-50"
                  onClick={(event) => {
                    event.stopPropagation();
                    if (hold !== null) return;
                    const next = status === 'open' ? 'resolved' : 'open';
                    action.run(next === 'resolved' ? 'resolve' : 'reopen', () => onStatus(next));
                  }}
                />
              }
            >
              {status === 'open' ? (
                <CheckCheck className="size-3.5" />
              ) : (
                <RotateCcw className="size-3.5" />
              )}
            </TooltipTrigger>
            <TooltipContent>
              <HeldTooltipLabel hold={hold}>
                {status === 'open' ? <Trans>Resolve</Trans> : <Trans>Reopen</Trans>}
              </HeldTooltipLabel>
            </TooltipContent>
          </Tooltip>
          {cardControlShown(controls.deleteThread) && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t`Delete thread`}
                    {...heldControlProps(hold)}
                    disabled={cardControlDisabled(controls.deleteThread)}
                    aria-busy={controls.deleteThread.kind === 'busy'}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (hold === null) action.run('delete-thread', onDeleteThread);
                    }}
                    className="hover:text-destructive aria-disabled:opacity-50"
                  />
                }
              >
                <Trash2 className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent>
                <HeldTooltipLabel hold={hold}>
                  <Trans>Delete thread</Trans>
                </HeldTooltipLabel>
              </TooltipContent>
            </Tooltip>
          )}
        </div>
      </div>
      {anchorState === 'context-lost' && (
        <div className="flex w-full flex-col items-start gap-1.5">
          {lostQuote !== null ? (
            <>
              <p className="text-xs text-muted-foreground">
                <Trans>This text is no longer in the page.</Trans>
              </p>
              <blockquote className="w-full whitespace-pre-wrap break-words rounded border-l-2 border-muted-foreground/30 bg-muted/40 px-2 py-1 text-xs text-muted-foreground line-through decoration-muted-foreground/50">
                “{lostQuote}”
              </blockquote>
            </>
          ) : (
            <p className="text-xs text-muted-foreground">
              <Trans>The original text is no longer available.</Trans>
            </p>
          )}
          {reattachButton}
        </div>
      )}
      {anchorState === 'ambiguous' && (
        <div className="flex w-full flex-col items-start gap-1.5">
          <p className="text-xs text-muted-foreground">
            <Trans>This text now appears more than once in the page.</Trans>
          </p>
          {storedQuote !== null && (
            <blockquote className="w-full whitespace-pre-wrap break-words rounded border-l-2 border-muted-foreground/30 bg-muted/40 px-2 py-1 text-xs text-muted-foreground">
              “{storedQuote}”
            </blockquote>
          )}
          {reattachButton}
        </div>
      )}
      {anchorState === 'unsupported' && (
        <p className="text-muted-foreground text-xs">
          <Trans>This version of OpenKnowledge can't locate this comment.</Trans>
        </p>
      )}
      {anchorState === 'unavailable' && (
        <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-2">
          <p className="text-destructive text-xs">
            <Trans>The commented text couldn't be loaded.</Trans>
          </p>
          {onRetryAnchor !== undefined && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={(event) => {
                event.stopPropagation();
                onRetryAnchor();
              }}
            >
              <Trans>Try again</Trans>
            </Button>
          )}
        </div>
      )}
      {thread.target.kind === 'property' ? (
        <Button
          type="button"
          variant="ghost"
          className="h-auto w-full min-w-0 justify-start gap-1.5 rounded-none border-0 border-s-2 border-s-info/50 bg-transparent px-2.5 py-0.5 text-start font-normal text-1sm text-muted-foreground hover:bg-muted/60"
          onClick={(event) => {
            event.stopPropagation();
            onAnchorSelect?.();
          }}
        >
          <MapPin className="size-3.5 shrink-0" />
          <span className="truncate font-mono">
            {propertyAddress(thread.target.key, thread.target.path)}
          </span>
        </Button>
      ) : anchorText !== null ? (
        <Button
          type="button"
          variant="ghost"
          className="h-auto w-full justify-start whitespace-normal rounded-none border-0 border-s-2 border-s-info/50 bg-transparent px-2.5 py-0.5 text-start font-normal text-1sm text-muted-foreground hover:bg-muted/60"
          disabled={anchorState === 'loading' || anchorState === 'unavailable'}
          onClick={(event) => {
            event.stopPropagation();
            onAnchorSelect?.();
          }}
        >
          <span className="line-clamp-2">“{anchorText}”</span>
        </Button>
      ) : null}
      <ol ref={pending.trackFocus} className="flex flex-col gap-4">
        {thread.messages.map((message, index) => {
          const soleMessage = thread.messages.length === 1;
          const own = principalId !== null && isCommentAuthor(message, principalId);
          const messageControls = deriveMessageControls(controlInputs, (principal) =>
            isCommentAuthor(message, principal),
          );
          const localAgents = own ? agents : [];
          const requests = own
            ? agentRequests.filter((request) => request.requestMessageId === message.id)
            : [];
          return (
            <MessageView
              key={message.id}
              message={message}
              bodyId={index === 0 ? rootMessageId : undefined}
              docId={thread.documentId}
              own={own}
              localAgents={localAgents}
              visibility={thread.visibility}
              active={active}
              editControl={messageControls.edit}
              threadRef={threadRef}
              agentStatus={requests.map((request) => {
                const agentStatus = commentAgentStatus(request.state, status === 'resolved');
                const retry =
                  agentStatus === 'stopped' &&
                  onRetryAgentRequest !== undefined &&
                  localAgents.some((agent) => agent.id === request.agentId)
                    ? () =>
                        action.run('retry-agent', async () => {
                          await onRetryAgentRequest(request.requestMessageId, request.agentId);
                          return CARD_ACTION_APPLIED;
                        })
                    : null;
                const { chatId } = request;
                return (
                  <CommentAgentStatusLine
                    key={request.key}
                    label={commentAgentLabel(message, request.agentId, localAgents)}
                    status={agentStatus}
                    disabled={cardControlDisabled(controls.retryAgent)}
                    onRetry={retry}
                    onOpenChat={
                      chatId === null || agentStatus === 'done' || chatHost === null
                        ? null
                        : () => requestOpenAgentChat(chatId, chatHost)
                    }
                  />
                );
              })}
              hold={hold}
              pendingEdit={pending.edit(message.id)}
              deleteAction={
                soleMessage
                  ? {
                      deletes: 'thread',
                      control: messageControls.delete,
                      run: () => action.run('delete-thread', onDeleteThread),
                    }
                  : {
                      deletes: 'message',
                      control: messageControls.delete,
                      run: () => action.run('delete-message', () => onDeleteMessage(message.id)),
                    }
              }
            />
          );
        })}
        {pending.replies}
      </ol>
      {pending.alert}
      {replyRecovery.setAside ? (
        <UnreadableCommentDraft
          onSetAside={replyRecovery.setAside}
          inputRef={showReply ? replyFieldRef : threadRef}
        />
      ) : (
        (replyError || replyRecovery.error || replyRecovery.acknowledged) && (
          <p role="alert" className="text-xs text-destructive">
            {replyError ? (
              <Trans>Could not post this comment. Your text is kept here.</Trans>
            ) : replyComposer.state.kind === 'queued' || replyRecovery.acknowledged ? (
              <Trans>Comment posted, but local recovery data could not be cleared.</Trans>
            ) : (
              <Trans>
                Unfinished text could not be saved on this device. Keep this window open and try
                again.
              </Trans>
            )}
          </p>
        )
      )}
      <CommentAccountWait wait={replyAccountWait} />
      {showReply && (
        <CommentMentionInput
          inputRef={replyFieldRef}
          ariaLabel={t`Reply`}
          placeholder={t`Write a reply`}
          value={reply}
          mentions={replyMentions}
          audience={thread.visibility}
          agents={agents}
          onChange={(draft) => {
            replyComposer.dismiss();
            replyRecovery.setValue(draft);
          }}
          onSubmit={submitReply}
          minHeight={32}
          variant="reply"
          actions={
            <>
              <CommentEmojiButton inputRef={replyFieldRef} />
              <Button
                type="button"
                size="icon-sm"
                title={(hold ?? replyAccountWait)?.reason ?? t`Reply`}
                aria-keyshortcuts="Enter"
                {...heldControlProps(hold ?? replyAccountWait)}
                disabled={
                  cardControlDisabled(controls.reply) ||
                  reply.trim().length === 0 ||
                  replyComposer.state.kind === 'queued' ||
                  Boolean(replyRecovery.setAside) ||
                  replyRecovery.acknowledged
                }
                onClick={() => void submitReply()}
                className="rounded-lg aria-disabled:opacity-50"
              >
                <span className="sr-only">
                  <Trans>Reply</Trans>
                </span>
                <ArrowUp className="size-4" aria-hidden="true" />
              </Button>
            </>
          }
        />
      )}
    </article>
  );
}
