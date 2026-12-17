import { posix } from 'node:path';
import type { CloudSyncedItem } from '@inkeep/openknowledge-core/desktop-bridge';
import { HOST_NAME_RULES, type HostNameRules } from './windows-names.ts';

export type SyncedItem = CloudSyncedItem;

export type SyncedEntry = 'file' | 'folder';

export type SyncedLocationResult =
  | { readonly kind: 'located'; readonly relPath: string; readonly entry: SyncedEntry }
  | { readonly kind: 'not-in-folder' }
  | { readonly kind: 'folder-missing' }
  | { readonly kind: 'disk-error' }
  | { readonly kind: 'refused'; readonly reason: 'stopping' | 'invalid-item' };

export function isFolderRelPath(
  relPath: string,
  hostNames: HostNameRules = HOST_NAME_RULES,
): boolean {
  return (
    relPath !== '' &&
    (hostNames !== 'windows' || !relPath.includes('\\')) &&
    !relPath.includes('\0') &&
    !posix.isAbsolute(relPath) &&
    posix.normalize(relPath) === relPath &&
    relPath !== '..' &&
    !relPath.startsWith('../')
  );
}

function hasOnlyKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function folderRelPathOf(value: object, key: string): string | null {
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'string' && isFolderRelPath(field) ? field : null;
}

function itemRelPathOf(value: object): string | null {
  const relPath = folderRelPathOf(value, 'relPath');
  return relPath !== null && hasOnlyKeys(value, ['kind', 'relPath']) ? relPath : null;
}

type SyncedItemParsers = {
  readonly [Kind in SyncedItem['kind']]: (
    value: object,
  ) => Extract<SyncedItem, { readonly kind: Kind }> | null;
};

const PARSE_SYNCED_ITEM: SyncedItemParsers = {
  root: (value) => (hasOnlyKeys(value, ['kind']) ? { kind: 'root' } : null),
  document: (value) => {
    const documentPath = folderRelPathOf(value, 'documentPath');
    return documentPath !== null && hasOnlyKeys(value, ['kind', 'documentPath'])
      ? { kind: 'document', documentPath }
      : null;
  },
  asset: (value) => {
    const relPath = itemRelPathOf(value);
    return relPath === null ? null : { kind: 'asset', relPath };
  },
  folder: (value) => {
    const relPath = itemRelPathOf(value);
    return relPath === null ? null : { kind: 'folder', relPath };
  },
};

function isSyncedItemKind(kind: unknown): kind is SyncedItem['kind'] {
  return typeof kind === 'string' && Object.hasOwn(PARSE_SYNCED_ITEM, kind);
}

export function parseSyncedItem(value: unknown): SyncedItem | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const kind = (value as { kind?: unknown }).kind;
  return isSyncedItemKind(kind) ? PARSE_SYNCED_ITEM[kind](value) : null;
}
