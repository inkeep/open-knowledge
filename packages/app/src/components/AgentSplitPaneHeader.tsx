import { useLingui } from '@lingui/react/macro';
import { XIcon } from 'lucide-react';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { cn } from '@/lib/utils';

export function AgentSplitPaneHeader({
  title,
  focused,
  onClose,
}: {
  readonly title: string;
  readonly focused: boolean;
  readonly onClose: () => void;
}) {
  const { t } = useLingui();
  const closeLabel = t`Close pane`;
  return (
    <div
      data-testid="agent-split-pane-header"
      data-focused={focused ? '' : undefined}
      className={cn(
        'flex h-7 shrink-0 items-center gap-1 border-b ps-2 pe-1 text-xs',
        focused
          ? 'border-s-2 border-s-primary font-medium text-foreground'
          : 'text-muted-foreground',
      )}
    >
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button variant="ghost" size="icon-xs" aria-label={closeLabel} onClick={onClose} />
          }
        >
          <XIcon aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent>{closeLabel}</TooltipContent>
      </Tooltip>
    </div>
  );
}
