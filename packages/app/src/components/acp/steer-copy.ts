import type { SteerMode } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { useLingui } from '@lingui/react/macro';

export interface SteerCopy {
  readonly composerLabel: string;
  readonly queuedLabel: string;
  readonly tooltip: string;
}

export function useSteerCopy(steerMode: SteerMode | undefined): SteerCopy {
  const { t } = useLingui();
  if (steerMode === 'into-turn') {
    return {
      composerLabel: t`Steer now`,
      queuedLabel: t`Send now`,
      tooltip: t`Sends this to the agent without stopping the current run`,
    };
  }
  return {
    composerLabel: t`Stop and send`,
    queuedLabel: t`Stop and send`,
    tooltip: t`Stops the current run, including any running commands, and sends this instead`,
  };
}
