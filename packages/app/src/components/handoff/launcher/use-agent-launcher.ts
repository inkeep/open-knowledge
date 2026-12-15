import type { HandoffTarget, TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { TERMINAL_CLI_IDS } from '@inkeep/openknowledge-core/handoff';
import { useState } from 'react';
import { useTerminalLaunch } from '@/components/handoff/TerminalLaunchContext';
import { useInstalledAgents } from '@/components/handoff/useInstalledAgents';
import { isDesktopTargetEnabled, isInAppAgentEnabled } from '@/lib/acp/agent-visibility';
import { useAgentCatalogEnabled, useAgentCatalogQuery } from '@/lib/acp/catalog';
import { useEnabledOverrides } from '@/lib/acp/enabled-agents';
import {
  enabledDesktopTargets,
  enabledTerminalClis,
  resolveLauncherSelection,
  unresolvedDesktopTargets,
} from '@/lib/acp/launcher-selection';
import {
  pickEffectiveDefaultAgent,
  type RegisteredAgent,
  registerAgent,
  useDefaultRegisteredAgent,
  useRegisteredAgents,
} from '@/lib/acp/registered-agents';
import { VISIBLE_TARGETS } from '@/lib/handoff/targets';
import { writePreferredAgent } from '@/lib/preferred-agent-store';
import {
  IN_APP_THREAD_ID,
  parseStickyCliId,
  saveStickyAgent,
  terminalCliId,
} from '@/lib/unified-agent-store';

export type LauncherTerminalCliSource =
  | { readonly kind: 'window-terminal' }
  | {
      readonly kind: 'confirmed';
      readonly clis: readonly TerminalCli[];
      readonly lastConfirmed: readonly TerminalCli[];
    }
  | { readonly kind: 'none' };

const WINDOW_TERMINAL_CLI_SOURCE: LauncherTerminalCliSource = { kind: 'window-terminal' };

export function useAgentLauncherWithDefault(
  defaultId: string | null,
  {
    outsideApps = true,
    terminalCliSource = WINDOW_TERMINAL_CLI_SOURCE,
  }: {
    readonly outsideApps?: boolean;
    readonly terminalCliSource?: LauncherTerminalCliSource;
  } = {},
) {
  const { states, detects, refresh } = useInstalledAgents();
  const overrides = useEnabledOverrides();
  const terminalContext = useTerminalLaunch();
  const terminalLaunch = terminalCliSource.kind === 'none' ? null : terminalContext;
  const installedClis =
    terminalCliSource.kind === 'window-terminal' ? terminalLaunch?.installedClis : undefined;

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [picks, setPicks] = useState(0);

  const defaultRegisteredAgent = useDefaultRegisteredAgent();
  const threadAgents = useRegisteredAgents().filter((agent) =>
    isInAppAgentEnabled(overrides, agent.source, agent.id, true, agent.supported),
  );
  const defaultThreadAgent = pickEffectiveDefaultAgent(threadAgents, defaultRegisteredAgent);
  const chosenCli = parseStickyCliId(selectedId);
  const terminalClis =
    terminalCliSource.kind === 'confirmed'
      ? TERMINAL_CLI_IDS.filter(
          (cli) =>
            terminalCliSource.clis.includes(cli) ||
            (cli === chosenCli && terminalCliSource.lastConfirmed.includes(cli)),
        )
      : installedClis === undefined
        ? []
        : enabledTerminalClis(overrides, installedClis);

  const selection = resolveLauncherSelection({
    sticky: selectedId ?? defaultId,
    effectiveThreadAgent: defaultThreadAgent,
    enabledClis: terminalClis,
    enabledDesktopTargets: outsideApps ? enabledDesktopTargets(overrides, states) : [],
    unresolvedDesktopTargets: outsideApps ? unresolvedDesktopTargets(overrides, states) : [],
    installedClis: installedClis ?? {},
    terminalAvailable: installedClis !== undefined || terminalClis.length > 0,
    threadsAvailable: true,
    desktopSelectable: outsideApps,
  });
  const selectedCli: TerminalCli | null = selection.kind === 'cli' ? selection.cli : null;
  const selectedTarget: HandoffTarget | null =
    selection.kind === 'desktop' ? selection.target : null;

  const desktopTargets = outsideApps
    ? VISIBLE_TARGETS.filter((target) =>
        isDesktopTargetEnabled(overrides, target.id, states[target.id]?.installed),
      )
    : [];
  const probeSettled =
    !detects || VISIBLE_TARGETS.every((target) => states[target.id]?.installed != null);
  const catalog = useAgentCatalogQuery(useAgentCatalogEnabled());
  const noAgents =
    probeSettled &&
    desktopTargets.length === 0 &&
    threadAgents.length === 0 &&
    terminalClis.length === 0;

  return {
    states,
    refresh,
    terminalLaunch,
    selection,
    selectedCli,
    selectedTarget,
    defaultThreadAgent,
    threadAgents,
    terminalClis,
    desktopTargets,
    probeSettled,
    noAgents,
    discoveryFailed: noAgents && catalog.error != null,
    retryDiscovery: () => {
      void catalog.refetch();
    },
    picks,
    chooseTarget: (targetId: HandoffTarget) => {
      setPicks((count) => count + 1);
      setSelectedId(targetId);
      saveStickyAgent(targetId);
      writePreferredAgent(targetId);
    },
    chooseCli: (cli: TerminalCli) => {
      setPicks((count) => count + 1);
      setSelectedId(terminalCliId(cli));
      saveStickyAgent(terminalCliId(cli));
    },
    chooseThreadAgent: (agent: RegisteredAgent) => {
      setPicks((count) => count + 1);
      registerAgent(agent);
      setSelectedId(IN_APP_THREAD_ID);
      saveStickyAgent(IN_APP_THREAD_ID);
    },
  };
}

export type AgentLauncher = ReturnType<typeof useAgentLauncherWithDefault>;
