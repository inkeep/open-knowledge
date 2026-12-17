import type {
  CloudSyncedFile,
  CloudSyncedItem,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { IpcInvoker } from '../shared/ipc-invoke.ts';

type SyncedFilesBridge = Pick<OkDesktopBridge['cloud'], 'revealSyncedItem' | 'openSyncedFile'>;

type SyncedItemProjections<Item extends CloudSyncedItem> = {
  readonly [Kind in Item['kind']]: (
    item: object,
  ) => Extract<Item, { readonly kind: Kind }> | undefined;
};

const BRAIN_SYNCED_FILE: SyncedItemProjections<CloudSyncedFile> = {
  document: (item) =>
    'documentPath' in item && typeof item.documentPath === 'string'
      ? { kind: 'document', documentPath: item.documentPath }
      : undefined,
  asset: (item) =>
    'relPath' in item && typeof item.relPath === 'string'
      ? { kind: 'asset', relPath: item.relPath }
      : undefined,
};

const BRAIN_SYNCED_ITEM: SyncedItemProjections<CloudSyncedItem> = {
  ...BRAIN_SYNCED_FILE,
  folder: (item) =>
    'relPath' in item && typeof item.relPath === 'string'
      ? { kind: 'folder', relPath: item.relPath }
      : undefined,
  root: () => ({ kind: 'root' }),
};

function isSyncedItemKind(kind: unknown): kind is CloudSyncedItem['kind'] {
  return typeof kind === 'string' && Object.hasOwn(BRAIN_SYNCED_ITEM, kind);
}

function syncedItemPayload(item: unknown): CloudSyncedItem | undefined {
  if (typeof item !== 'object' || item === null || !('kind' in item)) return undefined;
  return isSyncedItemKind(item.kind) ? BRAIN_SYNCED_ITEM[item.kind](item) : undefined;
}

function isSyncedFile(item: CloudSyncedItem): item is CloudSyncedFile {
  return Object.hasOwn(BRAIN_SYNCED_FILE, item.kind);
}

function syncedFilePayload(item: unknown): CloudSyncedFile | undefined {
  const projected = syncedItemPayload(item);
  return projected !== undefined && isSyncedFile(projected) ? projected : undefined;
}

export function createSyncedFilesBridge(invoke: IpcInvoker): SyncedFilesBridge {
  return {
    revealSyncedItem: async (item) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'synced-reveal',
        item: syncedItemPayload(item),
      });
      if (result.kind !== 'synced-reveal') {
        throw new Error(`ok:cloud:dispatch: expected synced-reveal, got ${result.kind}`);
      }
      return result.result;
    },
    openSyncedFile: async (item) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'synced-open',
        item: syncedFilePayload(item),
      });
      if (result.kind !== 'synced-open') {
        throw new Error(`ok:cloud:dispatch: expected synced-open, got ${result.kind}`);
      }
      return result.result;
    },
  };
}
