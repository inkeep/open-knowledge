import type { CommentOperation, CommentVisibility } from '@inkeep/openknowledge-core/comments-api';
import { serializeCommentDraft } from '@inkeep/openknowledge-core/comments-api';
import { Trans, useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/react';
import { ArrowUp } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { heldControlProps, useWriteHoldNotice } from '@/components/BrainOpenStatus';
import { useFailureToast } from '@/components/failure-toast';
import { Button } from '@/components/ui/base-button';
import { SegmentedRadioGroup, SegmentedRadioItem } from '@/components/ui/base-radio-group';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { focusAwayFromHiddenEditor } from '@/lib/editor-hidden-focus';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { useEditorPaneOnScreen } from '@/lib/use-editor-pane-on-screen';
import { cn } from '@/lib/utils';
import { CommentAccountWait, useCommentAccountWait } from './CommentAccountWait';
import {
  CommentEmojiButton,
  CommentMentionInput,
  type CommentMentionInputHandle,
  isCommentComposerPopup,
} from './CommentMentionInput';
import { commentAudience, commentDraftVisibility } from './comment-audience';
import { confirmCommentDraftNavigation } from './comment-draft-lifecycle';
import {
  type CommentDraftScope,
  openCommentDraftSession,
  queueCommentAwaitingDocument,
} from './comment-draft-repository';
import { composerSessionShows } from './machines/composer-session-machine';
import { reportOutboxRecordTransition } from './outbox-record-telemetry';
import { revealComments } from './reveal-queue';
import { selectedSpan } from './selected-span';
import { useSelectionComposerPosition } from './selection-composer-position';
import { emitStartComment, subscribeStartComment } from './thread-bus';
import { UnreadableCommentDraft } from './UnreadableCommentDraft';
import { useCommentComposer } from './use-comment-composer';
import { useCommentDraft, useCommentDraftScope } from './use-comment-draft';
import { useComposerSession } from './use-composer-session';
import { useMentionableAgents } from './use-mentionable-agents';
import { v1CommentDraftRange } from './v1-anchor-decorations';
import {
  type CapturedCommentSelection,
  captureCommentSelection,
  commentRangeCannotHoldMark,
  commentTextTarget,
  isReadOnlyCommentEditor,
  registerPendingCommentAnchor,
} from './v1-lifecycle';

type CommentSubmission = Required<Pick<CommentOperation, 'operationId' | 'clientCreatedAt'>>;

function newCommentSubmission(): CommentSubmission {
  return { operationId: crypto.randomUUID(), clientCreatedAt: Date.now() };
}

export function V1CommentSelectionAffordance({
  editor,
  documentPath,
  docId,
  shortcutEnabled,
}: {
  editor: Editor;
  documentPath: string;
  docId: string | null;
  shortcutEnabled: boolean;
}) {
  const session = useComposerSession(editor, docId);
  const editorPaneOnScreen = useEditorPaneOnScreen();

  useEffect(() => {
    if (!shortcutEnabled || !editorPaneOnScreen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!matchesKeyboardShortcut(event, 'add-comment')) return;
      if (getEditorView(editor)?.hasFocus() !== true) return;
      if (editor.state.selection.empty) return;
      event.preventDefault();
      emitStartComment(editor);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [shortcutEnabled, editorPaneOnScreen, editor]);

  useEffect(
    () =>
      subscribeStartComment(editor, () => {
        const { from, to } = selectedSpan(editor.state.selection);
        const selection = captureCommentSelection(editor, { from, to });
        if (selection === null) return;
        const view = getEditorView(editor);
        const hadFocus = view?.hasFocus() === true;
        view?.dom.blur();
        let opened = false;
        void confirmCommentDraftNavigation(() => {
          opened = session.open(
            JSON.stringify(['text', docId, from, to, selection.text]),
            selection,
            docId,
          );
        }).then(() => {
          if (
            !opened &&
            hadFocus &&
            view &&
            !view.isDestroyed &&
            view.dom.isConnected &&
            view.dom.ownerDocument.activeElement === view.dom.ownerDocument.body
          ) {
            view.focus();
          }
        });
      }),
    [docId, editor, session.open],
  );

  const { state } = session;
  if (state.kind === 'closed' || !composerSessionShows(state, docId)) return null;
  return (
    <SelectionComposer
      key={state.id}
      id={state.id}
      editor={editor}
      documentPath={documentPath}
      docId={docId}
      captured={state.selection}
      onSubmitted={session.submitted}
      onClose={session.dismissed}
    />
  );
}

function SelectionComposer({
  id,
  editor,
  documentPath,
  docId,
  captured,
  onSubmitted,
  onClose,
}: {
  id: string;
  editor: Editor;
  documentPath: string;
  docId: string | null;
  captured: CapturedCommentSelection;
  onSubmitted: () => void;
  onClose: () => void;
}) {
  'use no memo';
  const { t } = useLingui();
  const audience = commentAudience();
  const draft = useCommentDraft({
    id,
    kind: 'text',
    docId: docId ?? '',
    enabled: docId !== null,
    targetContext: { selection: { from: captured.from, to: captured.to, text: captured.text } },
    audience,
  });
  const { body, mentions } = draft.value;
  const visibility = commentDraftVisibility(audience, draft.value.visibility);
  const agents = useMentionableAgents();
  const setVisibility = (next: CommentVisibility) =>
    draft.setValue({ ...draft.value, visibility: next });
  const draftScope = useCommentDraftScope();
  const waitingOn = docId === null && draftScope === null ? 'account' : draft.waitingOn;
  const composer = useCommentComposer(draft.revision);
  const accountWait = useCommentAccountWait(waitingOn);
  const [closeFailed, setCloseFailed] = useState(false);
  const failure =
    composer.state.kind === 'refused'
      ? composer.state.reason === 'selection-changed'
        ? t`The selected text changed. Select it again and retry.`
        : t`The comment could not be saved on this device. Try again.`
      : closeFailed
        ? t`Unfinished text could not be saved on this device. Retry or close without recovery.`
        : null;
  useFailureToast(failure);
  const inputRef = useRef<CommentMentionInputHandle>(null);
  const floatingRef = useRef<HTMLDivElement>(null);
  const focusInputNextFrame = () => requestAnimationFrame(() => inputRef.current?.focus());
  const publicOptionRef = useRef<HTMLSpanElement>(null);
  const privateOptionRef = useRef<HTMLSpanElement>(null);
  const submitButtonRef = useRef<HTMLButtonElement>(null);
  const editorPaneOnScreen = useEditorPaneOnScreen();
  const hold = useWriteHoldNotice('comment-sent-on-connect');
  useSelectionComposerPosition(floatingRef, editor, captured);

  useEffect(() => {
    if (editorPaneOnScreen) return;
    if (floatingRef.current?.contains(document.activeElement)) focusAwayFromHiddenEditor();
  }, [editorPaneOnScreen]);

  useEffect(() => {
    if (captured !== null) inputRef.current?.focus();
  }, [captured]);

  async function close() {
    try {
      await draft.flush();
      onClose();
    } catch {
      composer.dismiss();
      setCloseFailed(!draft.setAside);
    }
  }

  const closeOnOutsidePointer = useEffectEvent(() => void close());

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const card = floatingRef.current;
      const target = event.target;
      if (card === null || !(target instanceof Node) || card.contains(target)) return;
      if (isCommentComposerPopup(target, card)) return;
      if (target instanceof Element && target.closest('[data-suggestion-popup]') !== null) return;
      closeOnOutsidePointer();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, []);

  async function queueNow(
    revision: number,
    { operationId, clientCreatedAt }: CommentSubmission,
    documentId: string,
    selection: CapturedCommentSelection,
  ): Promise<boolean> {
    const writesMark =
      !isReadOnlyCommentEditor(editor) && !commentRangeCannotHoldMark(editor, selection);
    const unregisterPending = writesMark
      ? registerPendingCommentAnchor(operationId, editor, selection)
      : undefined;
    try {
      const queued = await draft.enqueue(
        revision,
        {
          kind: 'create',
          operationId,
          clientCreatedAt,
          payload: {
            documentId: documentId,
            target: commentTextTarget(editor, selection),
            visibility,
            body: serializeCommentDraft(body, mentions),
          },
        },
        selection,
        { writesMark },
      );
      if (!queued) unregisterPending?.();
      return queued;
    } catch {
      unregisterPending?.();
      return false;
    }
  }

  async function queueUntilDocument(
    scope: CommentDraftScope,
    { operationId, clientCreatedAt }: CommentSubmission,
    selection: CapturedCommentSelection,
  ): Promise<boolean> {
    const target = commentTextTarget(editor, selection);
    const unregisterPending = registerPendingCommentAnchor(operationId, editor, selection);
    try {
      await queueCommentAwaitingDocument(await openCommentDraftSession(scope), {
        documentPath,
        draftId: id,
        operationId,
        clientCreatedAt,
        displayDraft: { body, mentions, visibility },
        anchor: { ...selection, prefix: target.prefix, suffix: target.suffix },
      });
      reportOutboxRecordTransition(operationId, 'queued', 'enqueued');
      return true;
    } catch {
      unregisterPending();
      return false;
    }
  }

  async function post() {
    if (hold !== null || draft.setAside || draft.acknowledged || waitingOn === 'account') return;
    const trimmed = body.trim();
    if (trimmed.length === 0) return;
    const submittedRevision = draft.revision;
    if (!composer.begin('submit', submittedRevision)) return;
    setCloseFailed(false);
    const currentSelection = captureCommentSelection(
      editor,
      v1CommentDraftRange(editor) ?? captured,
    );
    if (currentSelection === null || currentSelection.text !== captured.text) {
      composer.refused('selection-changed');
      return;
    }
    const submission = newCommentSubmission();
    const queued =
      docId !== null
        ? await queueNow(submittedRevision, submission, docId, currentSelection)
        : draftScope !== null &&
          (await queueUntilDocument(draftScope, submission, currentSelection));
    if (!queued) {
      composer.refused('not-saved');
      return;
    }
    composer.enqueued();
    if (!editor.isDestroyed) {
      editor.commands.setTextSelection(
        Math.min(currentSelection.to, editor.state.doc.content.size),
      );
    }
    onSubmitted();
    revealComments('doc', documentPath);
  }

  if (captured === null) return null;

  return createPortal(
    <div
      ref={floatingRef}
      className={cn(
        'z-[60] under-modal:z-40 flex w-88 flex-col gap-2 rounded-lg border bg-popover py-2 text-popover-foreground shadow-md [&>*:not([data-comment-composer])]:mx-2 [&>p]:px-1',
        !editorPaneOnScreen && 'hidden',
      )}
      style={{ position: 'fixed', top: 0, left: 0 }}
      data-testid="comment-composer"
      aria-busy={composer.inFlight}
    >
      <CommentMentionInput
        inputRef={inputRef}
        focusOnMount="end"
        ariaLabel={t`Add a comment`}
        placeholder={t`Add a comment`}
        value={body}
        mentions={mentions}
        audience={visibility}
        agents={agents}
        onChange={(next) => draft.setValue({ ...draft.value, ...next })}
        onSubmit={() => void post()}
        onEscape={() => void close()}
        minHeight={64}
        variant="bare"
      />
      {draft.acknowledged && (
        <p role="alert" className="text-xs text-destructive">
          <Trans>Comment posted, but local recovery data could not be cleared.</Trans>
        </p>
      )}
      {draft.setAside ? (
        <UnreadableCommentDraft onSetAside={draft.setAside} inputRef={inputRef} />
      ) : (
        draft.error !== null && (
          <p role="alert" className="text-xs text-destructive">
            <Trans>Unfinished text could not be saved on this device.</Trans>
          </p>
        )
      )}
      <CommentAccountWait wait={accountWait} />
      {!captured.text && (
        <p role="alert" className="text-xs text-muted-foreground">
          <Trans>Select text in the document, then continue this comment.</Trans>
        </p>
      )}
      {hold !== null && (
        <p id={hold.reasonId} className="text-xs text-muted-foreground">
          {hold.reason}
        </p>
      )}
      {((draft.error !== null && (!draft.setAside || draft.dirty)) || failure !== null) && (
        <div className="flex gap-2">
          {!draft.setAside && (
            <Button variant="outline" size="sm" onClick={() => void close()}>
              <Trans>Retry</Trans>
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={onClose}>
            <Trans>Close without recovery</Trans>
          </Button>
        </div>
      )}
      {failure !== null && (
        <p role="alert" className="text-xs text-destructive">
          {failure}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {audience.canChoose && (
          <SegmentedRadioGroup
            value={visibility}
            onValueChange={(value) => setVisibility(value)}
            className="shrink-0"
            aria-label={t`Who can see this comment?`}
          >
            <SegmentedRadioItem
              ref={publicOptionRef}
              value="shared"
              onClick={focusInputNextFrame}
              onFocus={() => setVisibility('shared')}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowRight') return;
                event.preventDefault();
                event.stopPropagation();
                privateOptionRef.current?.focus();
              }}
            >
              <Trans>Everyone</Trans>
            </SegmentedRadioItem>
            <SegmentedRadioItem
              ref={privateOptionRef}
              value="private"
              onClick={focusInputNextFrame}
              onFocus={() => {
                setVisibility('private');
              }}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
                event.preventDefault();
                event.stopPropagation();
                if (event.key === 'ArrowRight') submitButtonRef.current?.focus();
                else publicOptionRef.current?.focus();
              }}
            >
              <Trans>Only me</Trans>
            </SegmentedRadioItem>
          </SegmentedRadioGroup>
        )}
        <div className="ms-auto flex items-center gap-1">
          <CommentEmojiButton inputRef={inputRef} />
          <Button
            ref={submitButtonRef}
            size="icon-sm"
            title={(hold ?? accountWait)?.reason ?? t`Add Comment (Enter)`}
            {...heldControlProps(hold ?? accountWait)}
            className="rounded-lg aria-disabled:opacity-50"
            onClick={() => void post()}
            onKeyDown={(event) => {
              if (!audience.canChoose || event.key !== 'ArrowLeft') return;
              event.preventDefault();
              privateOptionRef.current?.focus();
            }}
            disabled={
              body.trim().length === 0 ||
              composer.inFlight ||
              !captured.text ||
              composer.state.kind === 'queued' ||
              Boolean(draft.setAside) ||
              draft.acknowledged
            }
            aria-label={t`Add Comment (Enter)`}
          >
            <ArrowUp className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
