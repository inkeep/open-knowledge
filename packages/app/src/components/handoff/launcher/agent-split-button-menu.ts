import { type HandoffTarget, TERMINAL_CLIS } from '@inkeep/openknowledge-core/handoff';
import { t } from '@lingui/core/macro';
import type { AgentLauncher } from './use-agent-launcher';

export function agentSplitButtonMenu(launcher: AgentLauncher) {
  const { selection, defaultThreadAgent, selectedCli, selectedTarget } = launcher;
  return {
    enabledTargets: launcher.desktopTargets,
    selectedTargetId: selectedTarget,
    onSelectTarget: (target: { id: HandoffTarget }) => launcher.chooseTarget(target.id),
    threadAgents: launcher.threadAgents.map((agent) => ({
      key: `${agent.source}:${agent.id}`,
      id: agent.id,
      name: agent.name,
      ...(agent.iconUrl !== undefined ? { iconUrl: agent.iconUrl } : {}),
      selected:
        selection.kind === 'thread' &&
        defaultThreadAgent !== null &&
        defaultThreadAgent.source === agent.source &&
        defaultThreadAgent.id === agent.id,
      onSelect: () => launcher.chooseThreadAgent(agent),
    })),
    terminals: launcher.terminalClis.map((cli) => {
      const { displayName } = TERMINAL_CLIS[cli];
      return {
        cli,
        label: displayName,
        ariaLabel: t`${displayName} CLI`,
        selected: selectedCli === cli,
        onSelect: () => launcher.chooseCli(cli),
      };
    }),
    onMenuOpenChange: (open: boolean) => {
      if (open) void launcher.refresh();
    },
  };
}
