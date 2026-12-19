import { useLingui } from '@lingui/react/macro';
import type { CSSProperties } from 'react';
import { AgentBrandIcon } from '@/components/AgentIconCluster';
import { targetIconMark } from '@/components/handoff/OpenInAgentMenuItem';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/base-tooltip';
import { formatToolList } from '@/lib/tool-list-format';
import { cn } from '@/lib/utils';

export interface StackedAgent {
  readonly id: string;
  readonly label: string;
}

const FIRST_TOOLTIP_DELAY_MS = 280;

function chipsBySharedMark(
  agents: readonly StackedAgent[],
  locale: string,
): readonly StackedAgent[] {
  const chips = new Map<string, { id: string; labels: string[] }>();
  for (const agent of agents) {
    const mark = targetIconMark(agent.id);
    const chip = chips.get(mark);
    if (chip) chip.labels.push(agent.label);
    else chips.set(mark, { id: agent.id, labels: [agent.label] });
  }
  return Array.from(chips.values(), ({ id, labels }) => ({
    id,
    label: formatToolList(labels, locale),
  }));
}

export function AgentIconStack({
  agents: detected,
  className,
  testId,
}: {
  agents: readonly StackedAgent[];
  className?: string;
  testId?: string;
}) {
  const { i18n } = useLingui();
  const agents = chipsBySharedMark(detected, i18n.locale);
  return (
    <TooltipProvider delay={FIRST_TOOLTIP_DELAY_MS} closeDelay={0}>
      <span
        data-testid={testId}
        style={{ '--stack-count': agents.length } as CSSProperties}
        className={cn(
          'group/stack relative isolate inline-flex items-center',
          'after:absolute after:-inset-y-1 after:start-0 after:-z-10 after:w-full',
          'motion-safe:hover:after:w-[calc(var(--stack-count)*1.75rem-0.25rem)]',
          'motion-safe:hover:[--agent-stack-cutout:transparent]',
          className,
        )}
      >
        {agents.map((agent, index) => (
          <Tooltip key={agent.id}>
            <TooltipTrigger
              render={
                <span
                  role="img"
                  aria-label={agent.label}
                  style={{ '--i': index, '--z': agents.length - index } as CSSProperties}
                  className={cn(
                    'group/chip relative z-(--z) flex size-6 shrink-0 not-first:-ms-1.5 hover:z-(--stack-count)',
                    'transition-transform duration-180 ease-out-strong',
                    'motion-safe:group-hover/stack:translate-x-[calc(var(--i)*0.625rem)]',
                    'rtl:motion-safe:group-hover/stack:-translate-x-[calc(var(--i)*0.625rem)]',
                    'group-hover/stack:duration-260 group-hover/stack:[transition-delay:calc(var(--i)*14ms)]',
                  )}
                />
              }
            >
              <span
                className={cn(
                  'flex size-full items-center justify-center rounded-full bg-background ring-1 ring-border',
                  'shadow-[0_0_0_3px_var(--agent-stack-cutout,var(--color-background))]',
                  'transition-[translate,scale,box-shadow] duration-150 ease-out-strong',
                  'group-hover/chip:shadow-[0_0_0_3px_var(--agent-stack-cutout,var(--color-background)),0_4px_10px_-3px_rgb(0_0_0/0.22)] group-hover/chip:ring-foreground/25',
                  'motion-safe:group-hover/chip:-translate-y-0.5 motion-safe:group-hover/chip:scale-110',
                )}
              >
                <AgentBrandIcon host={agent.id} aria-hidden className="size-3.5" />
              </span>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={6}>
              {agent.label}
            </TooltipContent>
          </Tooltip>
        ))}
      </span>
    </TooltipProvider>
  );
}
