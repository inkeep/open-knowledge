import { REFUSAL_OUTCOMES } from '../agent-write-outcome.ts';
import type { BrainProblem } from '../brain-responses.ts';

export const AGENT_SESSION_CAPACITY_TYPE = 'urn:openknowledge:error:too-many-agent-sessions';
export const AGENT_SESSION_CAPACITY_TITLE = 'Too many agent sessions.';
export const AGENT_SESSION_CAPACITY_RETRY_AFTER_SECONDS = 10;
export const AGENT_SESSION_CAPACITY_DETAIL = `The server is at its agent session limit, so the requested content was not written. It is safe to retry after ${AGENT_SESSION_CAPACITY_RETRY_AFTER_SECONDS} seconds.`;

export function agentSessionCapacityProblem(): BrainProblem {
  return {
    status: 503,
    type: AGENT_SESSION_CAPACITY_TYPE,
    title: AGENT_SESSION_CAPACITY_TITLE,
    options: {
      detail: AGENT_SESSION_CAPACITY_DETAIL,
      extensions: { ...REFUSAL_OUTCOMES[AGENT_SESSION_CAPACITY_TYPE] },
      extraHeaders: { 'Retry-After': String(AGENT_SESSION_CAPACITY_RETRY_AFTER_SECONDS) },
    },
  };
}

export function agentSessionCapacityWithoutCommitClaim(): BrainProblem {
  const problem = agentSessionCapacityProblem();
  return { ...problem, options: { ...problem.options, extensions: {} } };
}
