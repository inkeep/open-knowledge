import { Trans, useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/react';
import { ChevronDown } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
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
import { ButtonGroup, ButtonGroupSeparator } from '@/components/ui/base-button-group';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { passageNoteFromDraft } from '@/lib/acp/passage-attachment';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { formatShortcut } from '@/lib/keyboard-shortcuts';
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
  const menuOwner = useId();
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

  function run(submit: boolean): void {
    const note = passageNoteFromDraft(draft);
    requestAskAiAboutSelection({
      snapshot: passage.snapshot,
      ...(note === undefined ? {} : { note }),
      submit,
    });
    onClose();
  }

  function dismiss(): void {
    onClose();
    editor.commands.focus();
  }

  return createPortal(
    <form
      ref={formRef}
      className="z-[60] under-modal:z-40 flex w-80 flex-col gap-2 rounded-lg border bg-popover py-2 text-popover-foreground shadow-md"
      style={{ position: 'fixed', top: 0, left: 0 }}
      data-testid="ask-ai-box"
      onSubmit={(event) => {
        event.preventDefault();
        run(true);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        if (event.defaultPrevented || isImeCompositionKey(event)) return;
        if (event.target instanceof Node && formRef.current?.contains(event.target)) dismiss();
      }}
    >
      <CommentMentionInput
        inputRef={inputRef}
        value={draft.body}
        mentions={draft.mentions}
        onChange={setDraft}
        onSubmit={() => run(true)}
        onAltEnter={() => run(false)}
        onEscape={dismiss}
        ariaLabel={t`Ask about this passage`}
        placeholder={t`Ask about this passage`}
        focusOnMount="end"
        minHeight={64}
        variant="bare"
      />
      <div className="mx-2 flex items-center justify-between">
        <CommentEmojiButton inputRef={inputRef} />
        <ButtonGroup>
          <Button type="submit" size="sm" className="bg-clip-border" aria-keyshortcuts="Enter">
            <Trans>Send</Trans>
          </Button>
          <ButtonGroupSeparator className="bg-[color-mix(in_oklab,var(--primary)_65%,var(--primary-foreground))] data-vertical:my-0" />
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  className="bg-clip-border"
                  aria-label={t`More send options`}
                  data-comment-composer-popup-owner={menuOwner}
                />
              }
            >
              <ChevronDown aria-hidden="true" className="size-3.5" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="w-max min-w-56"
              portalClassName="z-[70] under-modal:z-40"
              aria-label={t`Send options`}
              data-comment-composer-popup={menuOwner}
            >
              <DropdownMenuItem onClick={() => run(false)} aria-keyshortcuts="Alt+Enter">
                <span className="flex flex-col">
                  <Trans>Add to draft</Trans>
                  <span className="text-muted-foreground text-xs">
                    <Trans>Send later from chat</Trans>
                  </span>
                </span>
                <DropdownMenuShortcut aria-hidden="true">
                  {formatShortcut('ask-ai-box-add-to-draft')}
                </DropdownMenuShortcut>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </ButtonGroup>
      </div>
    </form>,
    document.body,
  );
}
