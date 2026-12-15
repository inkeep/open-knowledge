import { Trans, useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CommentEmojiButton,
  CommentMentionInput,
  type CommentMentionInputHandle,
  isCommentComposerPopup,
} from '@/comments/CommentMentionInput';
import type { CommentRichDraft } from '@/comments/comment-rich-text';
import type { SelectedSpan } from '@/comments/selected-span';
import { useSelectionComposerPosition } from '@/comments/selection-composer-position';
import { requestAskAiAboutSelection } from '@/components/handoff/ask-ai-selection-events';
import { Button } from '@/components/ui/base-button';
import { passageNoteFromDraft } from '@/lib/acp/passage-attachment';
import type { SelectionSnapshot } from '../selection-context';
import { highlightAskAiPassage } from './ask-ai-passage-highlight';

export interface AskAiPassage {
  readonly span: SelectedSpan;
  readonly snapshot: SelectionSnapshot;
}

export function AskAiBox({
  editor,
  passage,
  onClose,
}: {
  editor: Editor;
  passage: AskAiPassage;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const [draft, setDraft] = useState<CommentRichDraft>({ body: '', mentions: [] });
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<CommentMentionInputHandle>(null);
  const { from, to } = passage.span;

  useSelectionComposerPosition(formRef, editor, passage.span);

  useEffect(() => highlightAskAiPassage(editor, { from, to }), [editor, from, to]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const form = formRef.current;
      const target = event.target;
      if (form === null || !(target instanceof Node) || form.contains(target)) return;
      if (isCommentComposerPopup(target, form)) return;
      onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [onClose]);

  function addToChat(): void {
    const note = passageNoteFromDraft(draft);
    requestAskAiAboutSelection(
      note === undefined ? { snapshot: passage.snapshot } : { snapshot: passage.snapshot, note },
    );
    onClose();
  }

  function dismiss(): void {
    onClose();
    editor.commands.focus();
  }

  return createPortal(
    <form
      ref={formRef}
      className="z-[60] under-modal:z-40 flex w-80 flex-col gap-2 rounded-lg border bg-popover p-3 text-popover-foreground shadow-md"
      style={{ position: 'fixed', top: 0, left: 0 }}
      data-testid="ask-ai-box"
      onSubmit={(event) => {
        event.preventDefault();
        addToChat();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      <CommentMentionInput
        inputRef={inputRef}
        value={draft.body}
        mentions={draft.mentions}
        onChange={setDraft}
        onSubmit={addToChat}
        onEscape={dismiss}
        ariaLabel={t`Ask about this passage`}
        placeholder={t`Ask about this passage`}
        focusOnMount="end"
        minHeight={64}
        className="px-2 py-1"
      />
      <div className="flex items-center justify-between">
        <CommentEmojiButton inputRef={inputRef} />
        <Button type="submit" size="sm" aria-label={t`Add to chat (Enter)`}>
          <Trans>Add to chat</Trans>
          <span className="ms-0.5 text-[11px] tracking-normal normal-case text-primary-foreground/75">
            ⏎
          </span>
        </Button>
      </div>
    </form>,
    document.body,
  );
}
