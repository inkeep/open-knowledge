import { Trans, useLingui } from '@lingui/react/macro';
import {
  AgentSplitButton,
  type AgentSplitButtonTestIds,
} from '@/components/handoff/AgentSplitButton';
import { useAgentSettingsOpener } from '@/components/settings/use-cloud-settings-surface';
import { Spinner } from '@/components/ui/spinner';
import type { LauncherSelection } from '@/lib/acp/launcher-selection';
import { AgentLauncherLabel } from './AgentLauncherLabel';
import { agentSplitButtonMenu } from './agent-split-button-menu';
import type { AgentLauncher } from './use-agent-launcher';
import type { UnavailableTerminals } from './use-clis-without-terminal';

export function AgentLauncherButton({
  launcher,
  pendingRecipient,
  onSend,
  sendDisabled = false,
  busy = false,
  unavailableTerminals,
  className,
  testIds,
}: {
  launcher: AgentLauncher;
  pendingRecipient?: LauncherSelection | null;
  onSend: () => void;
  sendDisabled?: boolean;
  busy?: boolean;
  unavailableTerminals?: UnavailableTerminals;
  className?: string;
  testIds: AgentSplitButtonTestIds;
}) {
  const { t } = useLingui();
  const configureAgents = useAgentSettingsOpener();
  return (
    <AgentSplitButton
      className={className}
      primary={
        <>
          {busy ? <Spinner className="size-3.5" aria-hidden="true" /> : null}
          <AgentLauncherLabel selection={pendingRecipient ?? launcher.selection} />
        </>
      }
      onPrimary={onSend}
      primaryDisabled={sendDisabled}
      primaryBusy={busy}
      {...agentSplitButtonMenu(launcher)}
      unavailableTerminals={unavailableTerminals}
      onOpenSettings={configureAgents}
      menuEmptyState={
        <p className="px-2 py-1.5 text-muted-foreground text-sm">
          <Trans>No agents enabled</Trans>
        </p>
      }
      triggerAriaLabel={t`Choose agent`}
      testIds={testIds}
    />
  );
}
