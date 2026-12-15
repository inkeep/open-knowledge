import { Trans, useLingui } from '@lingui/react/macro';
import { Sparkles } from 'lucide-react';
import { requestAskAiBox } from '@/components/handoff/ask-ai-selection-events';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Kbd } from '@/components/ui/kbd';
import { useAskAiPassageCards } from '@/lib/acp/use-ask-ai-passage-cards';
import { formatShortcut, formatShortcutLabel } from '@/lib/keyboard-shortcuts';

export function AskAiBubbleButton() {
  const { t } = useLingui();
  const available = useAskAiPassageCards();
  if (!available) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="ask-ai-bubble-button"
            className="gap-1 px-2 text-sm font-medium text-accent-foreground/80"
            onClick={() => requestAskAiBox()}
          />
        }
      >
        <Sparkles className="size-3.5" aria-hidden="true" />
        <span className="max-sm:sr-only">
          <Trans>Ask AI</Trans>
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={8}>
        <span>{t`Ask AI about selection`}</span>
        <Kbd aria-label={formatShortcutLabel('ask-ai-selection')}>
          {formatShortcut('ask-ai-selection')}
        </Kbd>
      </TooltipContent>
    </Tooltip>
  );
}
