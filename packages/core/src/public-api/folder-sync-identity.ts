import { FOLDER_SYNC_PROTOCOL } from './families/folder-sync.ts';
import {
  FOLDER_SYNC_IDENTITY_HEADER,
  type FolderSyncAdmissionRefusal,
} from './folder-sync-refusals.ts';

export const FOLDER_SYNC_BINDING_HEADER_SEPARATOR = '.';

export const OFFICIAL_DAEMON_USER_AGENT_PREFIX = 'ok-daemon/';

export const FOLDER_SYNC_IDENTITY_REFUSALS = [
  'protocol-missing',
  'protocol-unsupported',
  'binding-missing',
  'binding-malformed',
] as const satisfies readonly FolderSyncAdmissionRefusal[];

export type FolderSyncIdentityRefusal = (typeof FOLDER_SYNC_IDENTITY_REFUSALS)[number];

export interface FolderSyncIdentity {
  readonly protocol: typeof FOLDER_SYNC_PROTOCOL;
  readonly bindingId: string;
  readonly incarnationId: string;
}

export type FolderSyncIdentityReading =
  | { readonly kind: 'identified'; readonly identity: FolderSyncIdentity }
  | { readonly kind: 'refused'; readonly reason: FolderSyncIdentityRefusal };

interface HeaderReader {
  get(name: string): string | null;
}

const BINDING_HEADER_VALUE = /^([^.]+)\.([^.]+)$/;

export function isOfficialDaemonUserAgent(userAgent: string | null | undefined): boolean {
  return (
    typeof userAgent === 'string' &&
    userAgent.startsWith(OFFICIAL_DAEMON_USER_AGENT_PREFIX) &&
    userAgent.length > OFFICIAL_DAEMON_USER_AGENT_PREFIX.length
  );
}

export function folderSyncIdentityHeaders(identity: {
  readonly bindingId: string;
  readonly incarnationId: string;
}): Record<string, string> {
  return {
    [FOLDER_SYNC_IDENTITY_HEADER.protocol]: String(FOLDER_SYNC_PROTOCOL),
    [FOLDER_SYNC_IDENTITY_HEADER.binding]: `${identity.bindingId}${FOLDER_SYNC_BINDING_HEADER_SEPARATOR}${identity.incarnationId}`,
  };
}

export function readFolderSyncIdentity(headers: HeaderReader): FolderSyncIdentityReading {
  const protocol = headers.get(FOLDER_SYNC_IDENTITY_HEADER.protocol);
  if (protocol === null) return { kind: 'refused', reason: 'protocol-missing' };
  if (protocol !== String(FOLDER_SYNC_PROTOCOL))
    return { kind: 'refused', reason: 'protocol-unsupported' };
  const binding = headers.get(FOLDER_SYNC_IDENTITY_HEADER.binding);
  if (binding === null) return { kind: 'refused', reason: 'binding-missing' };
  const match = BINDING_HEADER_VALUE.exec(binding);
  const bindingId = match?.[1];
  const incarnationId = match?.[2];
  if (bindingId === undefined || incarnationId === undefined)
    return { kind: 'refused', reason: 'binding-malformed' };
  return {
    kind: 'identified',
    identity: { protocol: FOLDER_SYNC_PROTOCOL, bindingId, incarnationId },
  };
}
