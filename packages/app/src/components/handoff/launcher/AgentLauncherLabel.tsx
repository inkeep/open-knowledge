import { TERMINAL_CLIS } from '@inkeep/openknowledge-core/handoff';
import { Trans } from '@lingui/react/macro';
import { ArrowUpRight } from 'lucide-react';
import { RegisteredAgentIcon } from '@/components/acp/RegisteredAgentIcon';
import { AskAgentNameLabel, OpenDesktopAppLabel } from '@/components/handoff/agent-launcher-labels';
import { TargetIcon } from '@/components/handoff/OpenInAgentMenuItem';
import { cliIconTargetId } from '@/components/handoff/terminal-cli-display';
import { getDisplayNameDefault } from '@/components/handoff/useHandoffDispatch';
import type { LauncherSelection } from '@/lib/acp/launcher-selection';

export function AgentLauncherLabel({ selection }: { selection: LauncherSelection }) {
  if (selection.kind === 'thread')
    return (
      <>
        <RegisteredAgentIcon
          agentId={selection.agent.id}
          iconUrl={selection.agent.iconUrl}
          className="size-3.5"
        />
        <AskAgentNameLabel agentName={selection.agent.name} />
      </>
    );
  if (selection.kind === 'cli')
    return (
      <>
        <TargetIcon id={cliIconTargetId(selection.cli)} aria-hidden="true" className="size-3.5" />
        <span>
          <Trans>Ask {TERMINAL_CLIS[selection.cli].displayName} CLI</Trans>
        </span>
      </>
    );
  if (selection.kind === 'desktop')
    return (
      <>
        <TargetIcon id={selection.target} aria-hidden="true" className="size-3.5" />
        <OpenDesktopAppLabel displayName={getDisplayNameDefault(selection.target)} />
        <ArrowUpRight aria-hidden="true" className="size-3" />
      </>
    );
  return (
    <span>
      <Trans>Ask an agent</Trans>
    </span>
  );
}
