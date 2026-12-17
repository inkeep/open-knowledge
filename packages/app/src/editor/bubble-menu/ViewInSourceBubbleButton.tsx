import { useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/react';
import type { ReactNode } from 'react';
import MarkdownIcon from '@/components/icons/markdown.svg?react';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Kbd } from '@/components/ui/kbd';
import { formatShortcut, formatShortcutLabel } from '@/lib/keyboard-shortcuts';
import { getEditorPath } from '../extensions/doc-context';
import { requestViewInSource } from '../mode-switch-landing';
import { useSourceModeHeld } from '../use-editor-mode';
import { getYDoc } from '../utils/get-ydoc';

export function ViewInSourceBubbleButton({ editor }: { editor: Editor }): ReactNode {
  const { t } = useLingui();
  const sourceHeld = useSourceModeHeld();
  if (sourceHeld) return null;

  const jump = (): void => {
    const documentPath = getEditorPath(editor);
    const ydoc = getYDoc(editor);
    if (documentPath === null || !ydoc) return;
    requestViewInSource({ editor, documentPath, ytext: ydoc.getText('source') });
  };

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="view-in-source-bubble-button"
            className="text-accent-foreground/80"
            aria-label={t`View in source markdown`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={jump}
          />
        }
      >
        <MarkdownIcon className="size-3.5" aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={8}>
        <span>{t`View in source markdown`}</span>
        <Kbd aria-label={formatShortcutLabel('view-source-at-cursor')}>
          {formatShortcut('view-source-at-cursor')}
        </Kbd>
      </TooltipContent>
    </Tooltip>
  );
}
