import { useLingui } from '@lingui/react/macro';
import { useId } from 'react';
import { DropdownMenuCheckboxItem } from '@/components/ui/base-dropdown-menu';
import { Toggle } from '@/components/ui/base-toggle';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Kbd } from '@/components/ui/kbd';
import { preloadSourceEditorModule } from '@/editor/source-editor-module';
import { type EditorModeValue, useSourceModeHeld } from '@/editor/use-editor-mode';
import { BRAIN_SETUP_UNAVAILABLE_MESSAGE } from '@/lib/cloud-connection-copy';
import { formatShortcut, formatShortcutLabel } from '@/lib/keyboard-shortcuts';
import MarkdownIcon from './icons/markdown.svg?react';
import MarkdownFilledIcon from './icons/markdown-filled.svg?react';

interface EditorModeToggleProps {
  menu?: boolean;
  isSourceMode: boolean;
  onModeChange: (mode: EditorModeValue) => void;
  sourceDisabled?: boolean;
  deckSourceOnly?: boolean;
}

export function EditorModeToggle({
  menu = false,
  isSourceMode,
  onModeChange,
  sourceDisabled = false,
  deckSourceOnly = false,
}: EditorModeToggleProps) {
  const { t } = useLingui();
  const settingUp = useSourceModeHeld();
  const reasonId = useId();
  const name = t`Markdown editor`;
  const pressed = isSourceMode || deckSourceOnly;
  const Icon = pressed ? MarkdownFilledIcon : MarkdownIcon;
  let reason: string | undefined;
  if (deckSourceOnly) {
    reason = t`Slidev decks are edited as Markdown source.`;
  } else if (!pressed && settingUp) {
    reason = t(BRAIN_SETUP_UNAVAILABLE_MESSAGE);
  } else if (!pressed && sourceDisabled) {
    reason = t`Source mode requires a live connection — your edits are saved and will appear when you reconnect.`;
  }

  if (menu) {
    return (
      <DropdownMenuCheckboxItem
        checked={pressed}
        closeOnClick
        disabled={reason !== undefined}
        aria-label={name}
        aria-describedby={reason ? reasonId : undefined}
        onCheckedChange={(checked) => onModeChange(checked ? 'source' : 'wysiwyg')}
      >
        <Icon aria-hidden="true" />
        <span className="flex flex-col">
          {name}
          {reason ? (
            <span id={reasonId} className="text-muted-foreground text-xs">
              {reason}
            </span>
          ) : null}
        </span>
      </DropdownMenuCheckboxItem>
    );
  }
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          aria-describedby={reason ? reasonId : undefined}
          render={
            <Toggle
              size="sm"
              pressed={pressed}
              aria-label={name}
              aria-disabled={reason ? true : undefined}
              onPressedChange={(nextPressed, details) => {
                if (reason) {
                  details.cancel();
                  return;
                }
                onModeChange(nextPressed ? 'source' : 'wysiwyg');
              }}
              onPointerEnter={pressed ? undefined : preloadSourceEditorModule}
              onFocus={pressed ? undefined : preloadSourceEditorModule}
              className="size-7 shrink-0 px-0 text-muted-foreground transition-colors data-pressed:bg-primary/10 data-pressed:text-primary aria-disabled:opacity-65 pointer-coarse:size-10 [-webkit-app-region:no-drag]"
            />
          }
        >
          <Icon className="size-4" aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={8}>
          {reason ?? (
            <>
              <span>{name}</span>{' '}
              <Kbd aria-label={formatShortcutLabel('toggle-editor-mode')}>
                {formatShortcut('toggle-editor-mode')}
              </Kbd>
            </>
          )}
        </TooltipContent>
      </Tooltip>
      {reason ? (
        <span id={reasonId} className="sr-only">
          {reason}
        </span>
      ) : null}
    </>
  );
}
