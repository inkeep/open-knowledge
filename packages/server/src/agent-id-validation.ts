import {
  AGENT_CONNECTION_ID_MAX_LENGTH,
  AGENT_CONNECTION_ID_PATTERN,
  validateAgentConnectionId,
} from '@inkeep/openknowledge-core/public-api';

export const AGENT_ID_RE = AGENT_CONNECTION_ID_PATTERN;

export const AGENT_ID_MAX_LEN = AGENT_CONNECTION_ID_MAX_LENGTH;

type AgentIdRejection = 'not-a-string' | 'empty' | 'too-long' | 'charset';

export function classifyAgentIdRejection(suppliedAgentId: unknown): AgentIdRejection | null {
  if (typeof suppliedAgentId !== 'string') return 'not-a-string';
  if (suppliedAgentId.length === 0) return 'empty';
  if (suppliedAgentId.length > AGENT_ID_MAX_LEN) return 'too-long';
  if (!AGENT_ID_RE.test(suppliedAgentId)) return 'charset';
  return null;
}

export function validateAgentId(rawAgentId: string | undefined | null): string | null {
  return validateAgentConnectionId(rawAgentId);
}
