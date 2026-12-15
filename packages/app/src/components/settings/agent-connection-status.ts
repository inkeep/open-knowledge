import {
  type AgentId,
  assessCliReadiness,
  assessReadiness,
  type ConnectionCell,
  type ConnectionStatus,
  type ConnectionStatusInput,
  cliRouteConnected,
  deriveConnectionStatus,
  type GuidanceRef,
  type HostSnapshot,
  resolveConnectionPresence,
} from '@inkeep/openknowledge-core/agent-registry';

export type RowConnectionStatus = ConnectionStatus;
export type RowConnectionStatusInput = ConnectionStatusInput;

export const resolvePresence = resolveConnectionPresence;

export function deriveRowConnectionStatus(input: RowConnectionStatusInput): RowConnectionStatus {
  return deriveConnectionStatus(input);
}

export function cliRouteReachable(agentId: AgentId, snapshot: HostSnapshot): boolean {
  return assessCliReadiness({ agentId, probes: snapshot.probes })?.counts === true;
}

function requiredMcp(
  agentId: AgentId,
  mode: RowConnectionStatusInput['mode'],
  snapshot: HostSnapshot,
) {
  return assessReadiness({ agentId, mode, probes: snapshot.probes }).requirements.find(
    (requirement) => requirement.level === 'required' && requirement.piece === 'mcp',
  );
}

export function connectedRoutes(
  agentId: AgentId,
  snapshot: HostSnapshot | null,
): { mcp: boolean; cliSkill: boolean } {
  if (snapshot === null) return { mcp: false, cliSkill: false };
  return {
    mcp: requiredMcp(agentId, 'external', snapshot)?.status === 'met',
    cliSkill: cliRouteConnected(agentId, snapshot.probes),
  };
}

export function deriveRowFollowup(
  input: RowConnectionStatusInput & { readonly projectMcp: ConnectionCell | undefined },
): GuidanceRef | undefined {
  const { agentId, mode, snapshot, projectMcp } = input;
  if (snapshot === null || projectMcp?.followup === undefined) return undefined;
  if (deriveRowConnectionStatus(input) !== 'connected') return undefined;
  const mcp = requiredMcp(agentId, mode, snapshot);
  if (mcp === undefined || mcp.status !== 'met') return undefined;
  const counting = mcp.options.filter((option) => option.counts);
  if (counting.length !== 1 || counting[0]?.id !== projectMcp.satisfierId) return undefined;
  return projectMcp.followup;
}

export function projectMcpNeedsTurningOn(
  input: RowConnectionStatusInput & { readonly projectMcp: ConnectionCell | undefined },
): boolean {
  if (input.snapshot === null) return false;
  if (deriveRowFollowup(input)?.id !== 'followup.enable-manually') return false;
  return !cliRouteConnected(input.agentId, input.snapshot.probes);
}
