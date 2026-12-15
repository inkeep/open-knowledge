import {
  AGENT_REGISTRY,
  type AgentId,
  type HostSnapshot,
  type SatisfierProbe,
  type TerminalCli,
} from '@inkeep/openknowledge-core';

export function terminalAgentSnapshot(connected: readonly TerminalCli[] = []): HostSnapshot {
  return {
    probes: {
      env: 'desktop',
      satisfiers: Object.fromEntries(
        Object.values(AGENT_REGISTRY).flatMap((agent) =>
          agent.satisfiers
            .filter((satisfier) => satisfier.probe.mode === 'probeable')
            .map((satisfier): readonly [string, SatisfierProbe] => [
              satisfier.id,
              {
                state:
                  satisfier.piece === 'mcp' && connected.some((cli) => cli === agent.id)
                    ? 'satisfied'
                    : 'absent',
              },
            ]),
        ),
      ),
    },
    detection: { detected: [], probed: true },
  };
}

export function cloudCliRouteSnapshot(
  agentId: AgentId,
  { cliReachable, globalSkill }: { cliReachable: boolean; globalSkill: boolean },
): HostSnapshot {
  const base = terminalAgentSnapshot();
  const satisfiers = AGENT_REGISTRY[agentId].satisfiers;
  const cli = satisfiers.find((satisfier) => satisfier.piece === 'cli');
  const skill = satisfiers.find(
    (satisfier) => satisfier.piece === 'skill' && satisfier.scope === 'user',
  );
  if (cli === undefined || skill === undefined) {
    throw new Error(`${agentId} has no terminal command or global skill satisfier`);
  }
  return {
    ...base,
    probes: {
      ...base.probes,
      satisfiers: {
        ...base.probes.satisfiers,
        [cli.id]: cliReachable
          ? { state: 'satisfied', strictness: ['command_functional'] }
          : { state: 'absent' },
        [skill.id]: globalSkill
          ? { state: 'satisfied', strictness: ['reclaim_permissive'] }
          : { state: 'absent' },
      },
    },
  };
}
