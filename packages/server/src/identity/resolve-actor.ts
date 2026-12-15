import {
  type ConnectionType,
  type ConnectionTypeRefusal,
  resolveConnectionType,
} from '@inkeep/openknowledge-core/client-version';
import { BROWSER_SESSION_CLIENT_ID } from '@inkeep/openknowledge-core/cloud-constants';
import {
  normalizeAgentDisplayName,
  normalizeMcpClientName,
  SESSION_ID_HEADER,
  SESSION_NAME_HEADER,
  validateAgentConnectionId,
} from '@inkeep/openknowledge-core/public-api';
import { SERVICE_WRITER_ID } from '@inkeep/openknowledge-core/utils/identity';
import type { ResolvedClient } from './principal-resolver.ts';

export interface WriterActor {
  readonly principalId: string;
  readonly clientId: string | null;
  readonly connectionType: ConnectionType | null;
  readonly sessionId: string | null;
  readonly sessionName: string | null;
}

export interface ActorRequest {
  readonly principalId: string;
  readonly client: Pick<ResolvedClient, 'id' | 'via' | 'firstParty' | 'mcpClientName'> | undefined;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

export type ActorResolution =
  | {
      readonly kind: 'actor';
      readonly actor: WriterActor;
    }
  | ConnectionTypeRefusal;

export const SYSTEM_ACTOR: WriterActor = {
  principalId: SERVICE_WRITER_ID,
  clientId: null,
  connectionType: 'system',
  sessionId: null,
  sessionName: null,
};

export function personActor(principalId: string): WriterActor {
  return { ...SYSTEM_ACTOR, principalId, connectionType: null };
}

export function resolveActor({ principalId, client, headers }: ActorRequest): ActorResolution {
  const browser = client?.id === BROWSER_SESSION_CLIENT_ID;
  const connectionType = resolveConnectionType({ client, headers });
  if (typeof connectionType === 'object') return connectionType;
  return {
    kind: 'actor',
    actor: {
      principalId,
      clientId: browser ? null : (client?.id ?? null),
      connectionType: connectionType ?? null,
      sessionId: validateAgentConnectionId(headers[SESSION_ID_HEADER]),
      sessionName:
        normalizeAgentDisplayName(headers[SESSION_NAME_HEADER]) ??
        normalizeMcpClientName(client?.mcpClientName),
    },
  };
}

export function folderSyncActor(actor: WriterActor, bindingId: string): WriterActor {
  return { ...actor, connectionType: 'folder_sync', sessionId: bindingId, sessionName: null };
}
