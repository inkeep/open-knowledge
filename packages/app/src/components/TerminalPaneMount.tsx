import type { TerminalPlacement } from '@inkeep/openknowledge-core/terminal-layout';
import { useTheme } from 'next-themes';
import type { ComponentProps, Ref } from 'react';
import { PaneCard } from '@/components/ui/pane-card';
import { useLiveXtermTheme } from './use-live-xterm-theme';

export function TerminalPaneMount({
  ref,
  variant,
  placement,
  shown,
}: {
  readonly ref: Ref<HTMLDivElement>;
  readonly variant?: ComponentProps<typeof PaneCard>['variant'];
  readonly placement: TerminalPlacement;
  readonly shown: boolean;
}) {
  const { resolvedTheme } = useTheme();
  const background = useLiveXtermTheme(resolvedTheme).background;
  return (
    <PaneCard
      pane="terminal"
      variant={variant}
      data-placement={placement}
      style={{ backgroundColor: background }}
    >
      <div
        ref={ref}
        data-terminal-panel-mount=""
        inert={!shown}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      />
    </PaneCard>
  );
}
