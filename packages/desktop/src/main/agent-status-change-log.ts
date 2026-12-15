import {
  type AgentId,
  type ApplyReport,
  CONNECTION_ROW_AGENT_IDS,
  type ConnectionStatus,
  deriveConnectionStatus,
  type HostSnapshot,
} from '@inkeep/openknowledge-core';

export interface AgentStatusChange {
  readonly event: 'agent.status_changed';
  readonly tool: AgentId;
  readonly from: ConnectionStatus;
  readonly to: ConnectionStatus;
}

export interface AgentStatusChangeLogOptions {
  readonly emit: (change: AgentStatusChange) => void;
}

export function createAgentStatusChangeLog(
  options: AgentStatusChangeLogOptions,
): (scope: string, snapshot: HostSnapshot) => void {
  const previous = new Map<string, ReadonlyMap<AgentId, ConnectionStatus>>();
  return (scope, snapshot) => {
    const current = new Map<AgentId, ConnectionStatus>(
      CONNECTION_ROW_AGENT_IDS.map((tool) => [
        tool,
        deriveConnectionStatus({
          agentId: tool,
          mode: 'external',
          snapshot,
        }),
      ]),
    );
    const before = previous.get(scope);
    previous.set(scope, current);
    if (before === undefined) return;
    for (const [tool, to] of current) {
      const from = before.get(tool);
      if (from !== undefined && from !== to) {
        options.emit({ event: 'agent.status_changed', tool, from, to });
      }
    }
  };
}

export interface AgentRemoved {
  readonly event: 'agent.removed';
  readonly tool: AgentId;
  readonly pieces: readonly string[];
}

export function agentRemovals(report: ApplyReport): AgentRemoved[] {
  const pieces = new Map<AgentId, string[]>();
  for (const step of report.actions) {
    if (step.action !== 'removed') continue;
    pieces.set(step.agentId, [...(pieces.get(step.agentId) ?? []), `${step.piece}/${step.scope}`]);
  }
  return [...pieces].map(([tool, removed]) => ({ event: 'agent.removed', tool, pieces: removed }));
}
