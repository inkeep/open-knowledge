const AGENT_ACTIVE_MS = 10 * 60_000;
const AGENT_HEARTBEAT_EXPIRY_MS = 3 * 60_000;

interface AgentLiveness {
  readonly lastSeen: number;
  readonly heartbeatAt: number | null;
}

export function agentExpiresAt(agent: AgentLiveness): number {
  return agent.heartbeatAt === null
    ? agent.lastSeen + AGENT_ACTIVE_MS
    : agent.heartbeatAt + AGENT_HEARTBEAT_EXPIRY_MS;
}
