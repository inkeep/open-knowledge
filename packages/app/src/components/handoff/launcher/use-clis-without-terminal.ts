import type { TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { useTerminalLaunch } from '@/components/handoff/TerminalLaunchContext';
import { useInstalledCliProbe } from '@/hooks/use-installed-clis';
import { useEnabledOverrides } from '@/lib/acp/enabled-agents';
import { enabledTerminalClis } from '@/lib/acp/launcher-selection';
import { terminalRunsOnThisComputer } from '@/lib/view-menu-state-store';

export type TerminalUnavailableReason = 'no-terminal-on-computer' | 'no-terminal-in-window';

export interface UnavailableTerminals {
  readonly clis: readonly TerminalCli[];
  readonly reason: TerminalUnavailableReason;
}

export function useClisWithoutTerminal() {
  const terminalLaunch = useTerminalLaunch();
  const { installedClis, lastKnownClis, confirmed, pending } = useInstalledCliProbe();
  const overrides = useEnabledOverrides();
  const reason: TerminalUnavailableReason = terminalRunsOnThisComputer(window.okDesktop ?? null)
    ? 'no-terminal-in-window'
    : 'no-terminal-on-computer';
  const installed = enabledTerminalClis(overrides, installedClis).filter(
    (cli) => installedClis[cli] === true,
  );
  const lastConfirmed = enabledTerminalClis(overrides, lastKnownClis).filter(
    (cli) => lastKnownClis[cli] === true,
  );
  const onThisComputer = reason === 'no-terminal-in-window';
  return {
    clis: terminalLaunch === null ? installed : [],
    confirmedClis: onThisComputer && confirmed ? installed : [],
    lastConfirmedClis: onThisComputer ? lastConfirmed : [],
    probePending: pending,
    reason,
  };
}
