import {
  CONNECTION_TYPE_HEADER,
  parseConnectionType,
} from '@inkeep/openknowledge-core/client-version';
import {
  isHeaderRepresentable,
  normalizeAgentDisplayName,
} from '@inkeep/openknowledge-core/public-api';
import { validateAgentId } from '../../../agent-id-validation.ts';
import { MCP_SESSION_ID_HEADER, MCP_SESSION_NAME_HEADER } from '../../agent-identity.ts';
import type { ForwardedAgentIdentity } from './types.ts';

export function agentIdentityHeaders(
  identity: ForwardedAgentIdentity | undefined,
): Record<string, string> {
  const name = normalizeAgentDisplayName(identity?.agentName);
  const agentName = name !== null && isHeaderRepresentable(name) ? name : null;
  const connectionId = validateAgentId(identity?.connectionId);
  const connectionType = parseConnectionType(identity?.connectionType);
  return {
    ...(connectionType === undefined || connectionType === 'invalid'
      ? {}
      : { [CONNECTION_TYPE_HEADER]: connectionType }),
    ...(agentName === null ? {} : { [MCP_SESSION_NAME_HEADER]: agentName }),
    ...(connectionId === null ? {} : { [MCP_SESSION_ID_HEADER]: connectionId }),
  };
}
