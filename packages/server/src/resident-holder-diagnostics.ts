import { documentSourceBytes, isPrincipalId } from '@inkeep/openknowledge-core';
import { z } from 'zod';
import { CollaborationRoleHintSchema } from './auth-token-schema.ts';
import type { FolderSyncConnectionEvidence } from './folder-sync/admission.ts';
import { folderSyncPurposeOf } from './folder-sync/socket-admission.ts';

type Role = 'page' | 'live_embed' | 'folder_sync' | 'unknown';
const FOLDER_SYNC_PURPOSES: ReadonlySet<FolderSyncConnectionEvidence['purpose'] | undefined> =
  new Set(['daemon-folder-sync', 'daemon-legacy']);
// oxlint-disable-next-line ok/no-raw-uuid-validator -- tab and socket session IDs in holder diagnostics are per-connection tokens
const uuid = z.uuid();
const roleHint = CollaborationRoleHintSchema.optional().catch(undefined);
const emptyRoles = (): Record<Role, number> => ({
  page: 0,
  live_embed: 0,
  folder_sync: 0,
  unknown: 0,
});
const safeId = (value: unknown): string | undefined =>
  typeof value === 'string' && uuid.safeParse(value).success ? value.toLowerCase() : undefined;
const safePrincipalId = (value: unknown): string | undefined =>
  typeof value === 'string' && isPrincipalId(value) ? value : undefined;

const contextData = (context: unknown): Record<string, unknown> =>
  context !== null && typeof context === 'object' ? (context as Record<string, unknown>) : {};

export function residentHolderRole(context: unknown): Role {
  if (FOLDER_SYNC_PURPOSES.has(folderSyncPurposeOf(context))) return 'folder_sync';
  const hint = roleHint.parse(contextData(context).collaborationRoleHint);
  return hint === 'live-embed' ? 'live_embed' : (hint ?? 'unknown');
}

export function residentHolderIdentity(context: unknown, socketId: unknown) {
  const data = contextData(context);
  const tab_id = safeId(data.tabSessionId);
  const role = residentHolderRole(context);
  return {
    principal_id: safePrincipalId(data.principalId),
    tab_id,
    tab_trace_id: tab_id?.replaceAll('-', ''),
    socket_id: safeId(socketId),
    role,
  };
}

interface HolderDocument {
  getConnections(): readonly { context: unknown; socketId: string }[];
  getConnectionsCount(): number;
  getText(name: string): { toString(): string };
}

interface HolderClient {
  principal_id: string;
  tab_id: string;
  documents: number;
  connections: number;
  source_bytes: number;
  roles: Record<Role, number>;
}

export function residentHolderSnapshot(documents: Iterable<HolderDocument>) {
  const clients = new Map<string, HolderClient>();
  const principals = new Set<string>();
  const physicalSocketIds = new Set<string>();
  const roles = emptyRoles();
  let websocket_connections = 0;
  let direct_connections = 0;
  let shared_documents = 0;
  let unknown_identity_connections = 0;
  let unknown_socket_connections = 0;
  let known_source_bytes = 0;
  for (const document of documents) {
    const sourceBytes = documentSourceBytes(document.getText('source').toString());
    known_source_bytes += sourceBytes;
    const connections = document.getConnections();
    websocket_connections += connections.length;
    direct_connections += Math.max(0, document.getConnectionsCount() - connections.length);
    const documentClients = new Set<string>();
    for (const connection of connections) {
      const identity = residentHolderIdentity(connection.context, connection.socketId);
      if (identity.socket_id) physicalSocketIds.add(identity.socket_id);
      else unknown_socket_connections++;
      roles[identity.role]++;
      if (identity.principal_id) principals.add(identity.principal_id);
      if (!identity.principal_id || !identity.tab_id) {
        unknown_identity_connections++;
        continue;
      }
      const key = `${identity.principal_id}:${identity.tab_id}`;
      let client = clients.get(key);
      if (!client) {
        client = {
          principal_id: identity.principal_id,
          tab_id: identity.tab_id,
          documents: 0,
          connections: 0,
          source_bytes: 0,
          roles: emptyRoles(),
        };
        clients.set(key, client);
      }
      client.connections++;
      client.roles[identity.role]++;
      if (!documentClients.has(key)) {
        client.documents++;
        client.source_bytes += sourceBytes;
        documentClients.add(key);
      }
    }
    if (documentClients.size > 1) shared_documents++;
  }
  const ranked = [...clients.values()].sort(
    (a, b) =>
      b.source_bytes - a.source_bytes ||
      b.connections - a.connections ||
      a.principal_id.localeCompare(b.principal_id) ||
      a.tab_id.localeCompare(b.tab_id),
  );
  return {
    websocket_connections,
    physical_sockets: physicalSocketIds.size,
    unknown_socket_connections,
    direct_connections,
    known_source_bytes,
    clients: clients.size,
    principals: principals.size,
    shared_documents,
    unknown_identity_connections,
    roles,
    sample: ranked.slice(0, 8),
    omitted_clients: Math.max(0, ranked.length - 8),
    omitted_connections: ranked.slice(8).reduce((sum, client) => sum + client.connections, 0),
  };
}
