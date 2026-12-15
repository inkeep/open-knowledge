import type { ConnectionType } from '@inkeep/openknowledge-core/client-version';
import {
  normalizeMcpClientName,
  SESSION_ID_HEADER,
  SESSION_NAME_HEADER,
} from '@inkeep/openknowledge-core/public-api';

/**
 * Per architectural precedent #identity-apart-from-session: long-lived identity is separate from short-lived session
 * concerns.
 */

export interface AgentIdentity {
  connectionId: string;
  clientInfo?: {
    name: string;
    version: string;
  };
  displayName: string;
  colorSeed: string;
  connectionType: ConnectionType;
}

export const MCP_SESSION_ID_HEADER = SESSION_ID_HEADER;

export const MCP_SESSION_NAME_HEADER = SESSION_NAME_HEADER;

export function sanitizeClientName(name: string | undefined, fallback: string): string {
  return normalizeMcpClientName(name) ?? fallback;
}
