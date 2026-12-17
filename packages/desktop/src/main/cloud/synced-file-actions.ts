import type { Stats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, resolve, win32 } from 'node:path';
import type {
  CloudSyncedFile,
  CloudSyncedItem,
  CloudSyncedOpenResult,
  CloudSyncedRevealRefusal,
  CloudSyncedRevealResult,
  OkAssetOpenAttempt,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { SyncedEntry, SyncedItem } from '@inkeep/openknowledge-daemon/bindings';
import { z } from 'zod';
import { isPathWithinBrain } from '../../shared/path-containment.ts';
import { revealAssetSafely } from '../asset-allowlist.ts';
import { errnoCode } from '../errno-code.ts';
import type { SchemaPerKind, SyncedItemResolver } from './synced-item-resolver.ts';

export interface SyncedFileActionsDeps {
  readonly resolver: Pick<SyncedItemResolver, 'resolve'>;
  readonly stagingAreas: readonly string[];
  readonly showItemInFolder: (absolutePath: string) => void;
  readonly openSafely: (folder: string, relPath: string) => Promise<OkAssetOpenAttempt>;
}

export interface SyncedDiskFailure {
  readonly step: 'agent' | 'folder' | 'segment' | 'readdir' | 'hand-off';
  readonly errCode?: string;
}

export interface SyncedFileAnswer<Result> {
  readonly result: Result;
  readonly invalid?: z.ZodError;
  readonly failure?: SyncedDiskFailure;
}

export interface SyncedFileActions {
  reveal(senderId: number, request: unknown): Promise<SyncedFileAnswer<CloudSyncedRevealResult>>;
  open(senderId: number, request: unknown): Promise<SyncedFileAnswer<CloudSyncedOpenResult>>;
}

function invalidRequest(
  invalid: z.ZodError,
): SyncedFileAnswer<{ readonly ok: false; readonly reason: 'invalid-request' }> {
  return { result: { ok: false, reason: 'invalid-request' }, invalid };
}

type Located =
  | {
      readonly kind: 'located';
      readonly folder: string;
      readonly relPath: string;
      readonly entry: SyncedEntry | 'other';
      readonly expected: SyncedEntry;
    }
  | {
      readonly kind: 'refused';
      readonly reason: CloudSyncedRevealRefusal;
      readonly failure?: SyncedDiskFailure;
    };

export function isItemPath(path: string): boolean {
  if (path === '' || path.includes('\0') || path.includes('\\')) return false;
  if (posix.isAbsolute(path) || win32.isAbsolute(path)) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

const ITEM_PATH_MAX_LENGTH = 4_096;

const ItemPath = z.string().max(ITEM_PATH_MAX_LENGTH).refine(isItemPath);

const SYNCED_FILE_SCHEMAS = {
  document: z.strictObject({ kind: z.literal('document'), documentPath: ItemPath }),
  asset: z.strictObject({ kind: z.literal('asset'), relPath: ItemPath }),
} satisfies SchemaPerKind<CloudSyncedFile>;

const SYNCED_ITEM_SCHEMAS = {
  ...SYNCED_FILE_SCHEMAS,
  folder: z.strictObject({ kind: z.literal('folder'), relPath: ItemPath }),
  root: z.strictObject({ kind: z.literal('root') }),
} satisfies SchemaPerKind<CloudSyncedItem>;

const RevealRequest = z.strictObject({
  kind: z.literal('synced-reveal'),
  item: z.union(Object.values(SYNCED_ITEM_SCHEMAS)),
});

const OpenRequest = z.strictObject({
  kind: z.literal('synced-open'),
  item: z.union(Object.values(SYNCED_FILE_SCHEMAS)),
});

function refused(reason: CloudSyncedRevealRefusal): Located {
  return { kind: 'refused', reason };
}

export function diskFailure(step: SyncedDiskFailure['step'], errCode?: string): SyncedDiskFailure {
  return errCode === undefined ? { step } : { step, errCode };
}

function diskRefused(
  reason: CloudSyncedRevealRefusal,
  step: SyncedDiskFailure['step'],
  errCode: string | undefined,
): Located {
  return { kind: 'refused', reason, failure: diskFailure(step, errCode) };
}

function entryOf(stats: Stats): SyncedEntry | 'other' {
  if (stats.isFile()) return 'file';
  return stats.isDirectory() ? 'folder' : 'other';
}

async function canonicalArea(area: string): Promise<string> {
  try {
    return await realpath(area);
  } catch {
    return resolve(area);
  }
}

export function createSyncedFileActions(deps: SyncedFileActionsDeps): SyncedFileActions {
  async function inStagingArea(absolutePath: string): Promise<boolean> {
    for (const area of deps.stagingAreas) {
      const canonical = await canonicalArea(area);
      if (isPathWithinBrain(absolutePath, canonical, process.platform)) return true;
    }
    return false;
  }

  async function locate(senderId: number, item: SyncedItem): Promise<Located> {
    const resolution = await deps.resolver.resolve(senderId, item);
    if (resolution.kind === 'refused') {
      if (resolution.reason === 'disk') return diskRefused('disk', 'agent', undefined);
      return refused(resolution.reason === 'invalid-item' ? 'invalid-request' : resolution.reason);
    }
    const { folder, relPath } = resolution;
    if (!isAbsolute(folder) || (relPath !== '' && !isItemPath(relPath))) {
      return refused('path-escape');
    }
    let canonicalFolder: string;
    let stats: Stats;
    try {
      canonicalFolder = await realpath(folder);
      stats = await lstat(canonicalFolder);
    } catch (err) {
      const code = errnoCode(err);
      const missing = code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP';
      return diskRefused(missing ? 'folder-missing' : 'disk', 'folder', code);
    }
    if (!stats.isDirectory()) return refused('folder-missing');

    let absolutePath = canonicalFolder;
    for (const segment of relPath === '' ? [] : relPath.split('/')) {
      absolutePath = join(absolutePath, segment);
      try {
        stats = await lstat(absolutePath);
      } catch (err) {
        const code = errnoCode(err);
        const missing = code === 'ENOENT' || code === 'ENOTDIR';
        return diskRefused(missing ? 'not-found' : 'disk', 'segment', code);
      }
      if (stats.isSymbolicLink()) return refused('path-escape');
    }
    if (await inStagingArea(absolutePath)) return refused('path-escape');
    return {
      kind: 'located',
      folder: canonicalFolder,
      relPath,
      entry: entryOf(stats),
      expected: resolution.entry,
    };
  }

  async function revealItem(
    senderId: number,
    item: SyncedItem,
  ): Promise<SyncedFileAnswer<CloudSyncedRevealResult>> {
    const located = await locate(senderId, item);
    if (located.kind === 'refused') {
      return { result: { ok: false, reason: located.reason }, failure: located.failure };
    }
    if (located.entry !== located.expected) return { result: { ok: false, reason: 'not-found' } };
    const revealed = await revealAssetSafely(
      {
        projectPath: located.folder,
        platform: process.platform,
        showItemInFolder: deps.showItemInFolder,
      },
      located.relPath,
    );
    if (revealed.ok) return { result: revealed };
    if (revealed.reason === 'resolve-error') {
      return { result: { ok: false, reason: 'disk' }, failure: diskFailure('hand-off') };
    }
    return { result: { ok: false, reason: revealed.reason } };
  }

  async function openItem(
    senderId: number,
    item: CloudSyncedFile,
  ): Promise<SyncedFileAnswer<CloudSyncedOpenResult>> {
    const located = await locate(senderId, item);
    if (located.kind === 'refused') {
      return { result: { ok: false, reason: located.reason }, failure: located.failure };
    }
    const opened = await deps.openSafely(located.folder, located.relPath);
    if (opened.ok) return { result: opened };
    if (opened.reason === 'resolve-error') {
      return { result: { ok: false, reason: 'disk' }, failure: diskFailure('hand-off') };
    }
    return { result: { ok: false, reason: opened.reason } };
  }

  return {
    async reveal(senderId, raw) {
      const request = RevealRequest.safeParse(raw);
      if (!request.success) return invalidRequest(request.error);
      return revealItem(senderId, request.data.item);
    },

    async open(senderId, raw) {
      const request = OpenRequest.safeParse(raw);
      if (!request.success) return invalidRequest(request.error);
      return openItem(senderId, request.data.item);
    },
  };
}
