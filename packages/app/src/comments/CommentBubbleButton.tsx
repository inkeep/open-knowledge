import { Trans, useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/react';
import { MessageSquare } from 'lucide-react';
import { Button } from '@/components/ui/base-button';
import { Separator } from '@/components/ui/base-separator';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Kbd } from '@/components/ui/kbd';
import { formatShortcut, formatShortcutLabel } from '@/lib/keyboard-shortcuts';
import { useCommentsAvailable } from './provider';
import { emitStartComment } from './thread-bus';

export function CommentBubbleButton({
  editor,
  separated = true,
}: {
  editor: Editor;
  separated?: boolean;
}) {
  const { t } = useLingui();
  const available = useCommentsAvailable();
  if (!available) return null;
  return (
    <>
      {separated && (
        <Separator orientation="vertical" className="mx-0.5 h-5 data-vertical:self-center" />
      )}
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="comment-bubble-button"
              className="gap-1 px-2 text-sm font-medium text-accent-foreground/80"
              onClick={() => emitStartComment(editor)}
            />
          }
        >
          <MessageSquare className="size-3.5" aria-hidden="true" />
          <span className="max-sm:sr-only">
            <Trans>Comment</Trans>
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={8}>
          <span>{t`Comment on this selection`}</span>
          <Kbd aria-label={formatShortcutLabel('add-comment')}>{formatShortcut('add-comment')}</Kbd>
        </TooltipContent>
      </Tooltip>
    </>
  );
}
