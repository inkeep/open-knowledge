import {
  AGENT_REGISTRY,
  type AgentId,
  type HostSnapshot,
  type SatisfierProbe,
} from '@inkeep/openknowledge-core/agent-registry';
import { connectionsFromSnapshot } from '@/components/settings/AgentConnectionDialogs';
import type { ApplyAgentConnectionsResult } from '@/lib/agent-connections';

export function connectionSnapshot(
  detected: readonly AgentId[] = ['codex'],
  probes: Readonly<Record<string, SatisfierProbe>> = {},
): HostSnapshot {
  const satisfiers = Object.fromEntries(
    Object.values(AGENT_REGISTRY).flatMap((agent) =>
      agent.satisfiers
        .filter((cell) => cell.probe.mode === 'probeable')
        .map((cell) => [cell.id, { state: 'absent' }]),
    ),
  );
  return {
    probes: { env: 'desktop', satisfiers: { ...satisfiers, ...probes } },
    detection: { detected, probed: true },
  };
}

export function connectionFor(snapshot: HostSnapshot, id: AgentId = 'codex') {
  const connection = connectionsFromSnapshot(snapshot).find((row) => row.id === id);
  if (connection === undefined) throw new Error(`Missing fixture connection: ${id}`);
  return connection;
}

export function connectionAnswer(snapshot: HostSnapshot | null): ApplyAgentConnectionsResult {
  return { ok: true, snapshot, report: { actions: [], conflicts: [], withheld: [] } };
}
