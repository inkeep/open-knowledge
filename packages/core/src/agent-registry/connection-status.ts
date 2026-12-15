import { getAgentRecord } from './agents.ts';
import { resolveSurfaceState, statePolicyFor } from './fold.ts';
import type { AgentId, AgentMode } from './ids.ts';
import { assessCliReadiness, assessReadiness, type RequirementAssessment } from './readiness.ts';
import { type HostSnapshot, isAgentDetected, type ProbeSnapshot } from './snapshot.ts';

export const CONNECTION_STATUSES = [
  'not-installed',
  'no-status',
  'not-connected',
  'connected',
] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

export type ConnectionPresence = 'present' | 'absent' | 'unknown';

export interface ConnectionStatusInput {
  readonly agentId: AgentId;
  readonly mode: AgentMode;
  readonly snapshot: HostSnapshot | null;
  readonly detected?: boolean | null;
}

type RequirementVerdict = 'met' | 'unprobed' | 'unmet';

function requirementVerdict(requirement: RequirementAssessment): RequirementVerdict {
  if (requirement.status === 'nothing-required') return 'met';

  let anyUnprobed = false;
  for (const option of requirement.options) {
    if (option.confidence === 'unverified') {
      anyUnprobed = true;
      continue;
    }
    if (option.counts) return 'met';
  }
  return anyUnprobed ? 'unprobed' : 'unmet';
}

export function resolveConnectionPresence(
  agentId: AgentId,
  snapshot: HostSnapshot | null,
  rowProbe: boolean | null | undefined,
): ConnectionPresence {
  if (rowProbe === false) return 'absent';
  if (rowProbe === true) return 'present';
  if (snapshot === null || !snapshot.detection.probed) return 'unknown';
  return isAgentDetected(snapshot.detection, agentId) ? 'present' : 'absent';
}

export function cliRouteConnected(agentId: AgentId, probes: ProbeSnapshot): boolean {
  if (assessCliReadiness({ agentId, probes })?.counts !== true) return false;
  return (
    getAgentRecord(agentId)?.satisfiers.some(
      (satisfier) =>
        satisfier.piece === 'skill' &&
        satisfier.scope === 'user' &&
        statePolicyFor(resolveSurfaceState(satisfier, probes)).counts,
    ) === true
  );
}

export function deriveConnectionStatus(input: ConnectionStatusInput): ConnectionStatus {
  const { agentId, mode, snapshot, detected } = input;

  if (resolveConnectionPresence(agentId, snapshot, detected) === 'absent') return 'not-installed';

  if (snapshot === null) return 'no-status';

  if (cliRouteConnected(agentId, snapshot.probes)) return 'connected';

  const required = assessReadiness({
    agentId,
    mode,
    probes: snapshot.probes,
  }).requirements.filter((requirement) => requirement.level === 'required');
  if (required.length === 0) return 'no-status';

  const verdicts = required.map(requirementVerdict);
  if (verdicts.includes('unprobed') || verdicts.includes('unmet')) return 'not-connected';
  return 'connected';
}
