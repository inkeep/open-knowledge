import type * as z from 'zod';
import { sha256Hex } from '../uploads/digest.ts';
import {
  type BrainIdentity,
  type CloudAccountRef,
  type CloudBrainId,
  type CloudPlaceRef,
  type DeviceBrainId,
  type PlaceRef,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from './references.ts';

export type BrainKey = string & z.$brand<'key:brain'>;

export type AccountKey = string & z.$brand<'key:account'>;

export type PlaceKey = string & z.$brand<'key:place'>;

export type LoneFileDigest = string & z.$brand<'lone-file-digest'>;

export type BrainScopeRef =
  | { readonly host: 'device'; readonly brainId: DeviceBrainId }
  | { readonly host: 'cloud'; readonly account: CloudAccountRef; readonly brainId: CloudBrainId };

export type StorageScope =
  | { readonly per: 'app' }
  | { readonly per: 'account'; readonly account: CloudAccountRef | undefined }
  | { readonly per: 'workspace'; readonly workspace: CloudPlaceRef | undefined }
  | { readonly per: 'brain'; readonly brain: BrainScopeRef | undefined }
  | { readonly per: 'lone-file'; readonly digest: LoneFileDigest | undefined };

export type ScopedStorageScope = Exclude<StorageScope, { readonly per: 'app' }>;

const STORAGE_NAME_LEAD = 'ok@';

const THIS_COMPUTER_KEY = 'this-computer';

const LONE_FILE_DIGEST_LENGTH = 16;

const LONE_FILE_DIGEST = new RegExp(`^[0-9a-f]{${LONE_FILE_DIGEST_LENGTH}}$`);

function scopeText(...parts: readonly string[]): string {
  return parts.map(encodeURIComponent).join('/');
}

function accountText(account: CloudAccountRef): string {
  return scopeText(account.server, 'a', account.accountId);
}

function workspaceText(place: CloudPlaceRef): string {
  return scopeText(place.account.server, 'a', place.account.accountId, 'w', place.workspaceId);
}

function brainScopeText(brain: BrainScopeRef): string {
  switch (brain.host) {
    case 'device':
      return scopeText('local', brain.brainId);
    case 'cloud':
      return scopeText(brain.account.server, 'a', brain.account.accountId, 'b', brain.brainId);
  }
}

function storageScopeText(scope: ScopedStorageScope): string | undefined {
  switch (scope.per) {
    case 'account':
      return scope.account === undefined ? undefined : accountText(scope.account);
    case 'workspace':
      return scope.workspace === undefined ? undefined : workspaceText(scope.workspace);
    case 'brain':
      return scope.brain === undefined ? undefined : brainScopeText(scope.brain);
    case 'lone-file':
      return scope.digest === undefined ? undefined : scopeText('file', scope.digest);
  }
}

export function brainKey(brain: BrainIdentity): BrainKey {
  switch (brain.host) {
    case 'device':
      return scopeText('local', brain.brainId) as BrainKey;
    case 'cloud':
      return scopeText(brain.server, 'b', brain.brainId) as BrainKey;
  }
}

function brainOfParts(parts: readonly string[]): BrainIdentity | undefined {
  const [lead = '', mark = '', id = ''] = parts;
  if (parts.length === 2 && lead === 'local') {
    const brainId = parseDeviceBrainId(mark);
    return brainId === undefined ? undefined : { host: 'device', brainId };
  }
  if (parts.length !== 3 || mark !== 'b') return undefined;
  const server = parseCloudServer(lead);
  const brainId = parseCloudBrainId(id);
  return server === undefined || brainId === undefined
    ? undefined
    : { host: 'cloud', server, brainId };
}

export function parseBrainKey(text: string): BrainIdentity | undefined {
  const parts = decodedScopeParts(text);
  const brain = parts === undefined ? undefined : brainOfParts(parts);
  return brain !== undefined && brainKey(brain) === text ? brain : undefined;
}

export function accountKey(account: CloudAccountRef): AccountKey {
  return accountText(account) as AccountKey;
}

export function placeKey(place: PlaceRef): PlaceKey {
  switch (place.host) {
    case 'device':
      return THIS_COMPUTER_KEY as PlaceKey;
    case 'cloud':
      return workspaceText(place) as PlaceKey;
  }
}

export type HomeKey = `home:${PlaceKey}`;

export function homeKey(place: PlaceRef): HomeKey {
  return `home:${placeKey(place)}`;
}

export function parseHomeKey(text: string): PlaceRef | undefined {
  return text.startsWith('home:') ? parsePlaceKey(text.slice('home:'.length)) : undefined;
}

export function parsePlaceKey(text: string): PlaceRef | undefined {
  if (text === THIS_COMPUTER_KEY) return { host: 'device' };
  const scope = scopeOfText(text);
  return scope?.per === 'workspace' &&
    scope.workspace !== undefined &&
    placeKey(scope.workspace) === text
    ? scope.workspace
    : undefined;
}

export function storageName(base: string, scope: StorageScope): string | undefined {
  if (scope.per === 'app') return base;
  const text = storageScopeText(scope);
  return text === undefined ? undefined : `${STORAGE_NAME_LEAD}${text}:${base}`;
}

export function storageNameBase(name: string): string | undefined {
  if (!name.startsWith(STORAGE_NAME_LEAD)) return undefined;
  const scopeEnd = name.indexOf(':', STORAGE_NAME_LEAD.length);
  if (scopeEnd === -1) return undefined;
  const tailStart = name.indexOf(':', scopeEnd + 1);
  return name.slice(scopeEnd + 1, tailStart === -1 ? undefined : tailStart);
}

function decodedScopeParts(text: string): readonly string[] | undefined {
  try {
    return text.split('/').map(decodeURIComponent);
  } catch {
    return undefined;
  }
}

function cloudScopeOfParts(parts: readonly string[]): ScopedStorageScope | undefined {
  const [serverText = '', accountMark, accountId, kind, id = ''] = parts;
  const server = parseCloudServer(serverText);
  if (server === undefined || accountMark !== 'a' || accountId === undefined) return undefined;
  const account: CloudAccountRef = { server, accountId };
  if (parts.length === 3) return { per: 'account', account };
  if (parts.length !== 5) return undefined;
  if (kind === 'w')
    return { per: 'workspace', workspace: { host: 'cloud', account, workspaceId: id } };
  if (kind !== 'b') return undefined;
  const brainId = parseCloudBrainId(id);
  return brainId === undefined
    ? undefined
    : { per: 'brain', brain: { host: 'cloud', account, brainId } };
}

function scopeOfText(text: string): ScopedStorageScope | undefined {
  const parts = decodedScopeParts(text);
  if (parts === undefined) return undefined;
  const [lead = '', id = ''] = parts;
  if (parts.length === 2 && lead === 'local') {
    const brainId = parseDeviceBrainId(id);
    return brainId === undefined ? undefined : { per: 'brain', brain: { host: 'device', brainId } };
  }
  if (parts.length === 2 && lead === 'file')
    return LONE_FILE_DIGEST.test(id)
      ? { per: 'lone-file', digest: id as LoneFileDigest }
      : undefined;
  return cloudScopeOfParts(parts);
}

export function storageNameScope(name: string): ScopedStorageScope | undefined {
  if (!name.startsWith(STORAGE_NAME_LEAD)) return undefined;
  const scopeEnd = name.indexOf(':', STORAGE_NAME_LEAD.length);
  if (scopeEnd === -1) return undefined;
  const text = name.slice(STORAGE_NAME_LEAD.length, scopeEnd);
  const scope = scopeOfText(text);
  return scope !== undefined && storageScopeText(scope) === text ? scope : undefined;
}

export function isStorageNameInScope(name: string, scope: ScopedStorageScope): boolean {
  const text = storageScopeText(scope);
  if (text === undefined) return false;
  const lead = `${STORAGE_NAME_LEAD}${text}`;
  if (!name.startsWith(lead)) return false;
  const boundary = name.charAt(lead.length);
  return boundary === ':' || boundary === '/';
}

export async function loneFileDigest(canonicalPath: string): Promise<LoneFileDigest> {
  const digest = await sha256Hex(new TextEncoder().encode(canonicalPath));
  return digest.slice(0, LONE_FILE_DIGEST_LENGTH) as LoneFileDigest;
}
