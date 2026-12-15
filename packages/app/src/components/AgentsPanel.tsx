import { useLingui } from '@lingui/react/macro';
import type { ComponentProps, ReactNode, Ref } from 'react';
import { PaneCard } from '@/components/ui/pane-card';
import { lazyWithPreload } from '@/lib/lazy-with-preload';

export const LazyAgentThreadClientBinder = lazyWithPreload(() =>
  import('./acp/AgentThreadClientBinder').then((mod) => ({
    default: mod.AgentThreadClientBinder,
  })),
);

export const LazySessionsHost = lazyWithPreload(() =>
  import('./SessionsHost').then((mod) => ({ default: mod.SessionsHost })),
);

export function AgentsPanelMount({
  ref,
  variant,
  shown,
  children,
}: {
  readonly ref: Ref<HTMLElement>;
  readonly variant?: ComponentProps<typeof PaneCard>['variant'];
  readonly shown: boolean;
  readonly children?: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <PaneCard pane="agents" variant={variant}>
      <section
        ref={ref}
        data-agents-panel-mount=""
        aria-label={t`Agent panel`}
        inert={!shown}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {children}
      </section>
    </PaneCard>
  );
}
