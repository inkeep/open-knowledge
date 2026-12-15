import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fnv1aDigest } from '@inkeep/openknowledge-core/bridge';
import {
  assetOpenRefusalRevealsInstead,
  type CloudLocalOnlyEntry,
  type CloudLocalOnlyListResult,
  type CloudLocalOnlyOpenResult,
  type CloudLocalOnlyRefusal,
  type OkAssetOpenAttempt,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { isLocalOnlyViewPath } from '@inkeep/openknowledge-server';
import { z } from 'zod';
import { errnoCode } from '../errno-code.ts';
import {
  diskFailure,
  isItemPath,
  type SyncedDiskFailure,
  type SyncedFileAnswer,
} from './synced-file-actions.ts';

export interface LocalOnlyFilesDeps {
  readonly boundFolder: (brainUrl: string) => string | null;
  readonly openSafely: (folder: string, relPath: string) => Promise<OkAssetOpenAttempt>;
  readonly showItemInFolder: (absolutePath: string) => void;
}

export interface LocalOnlyFiles {
  list(
    brainUrl: string | null,
    request: unknown,
  ): Promise<SyncedFileAnswer<CloudLocalOnlyListResult>>;
  open(
    brainUrl: string | null,
    request: unknown,
  ): Promise<SyncedFileAnswer<CloudLocalOnlyOpenResult>>;
}

const MAX_PAGE = 1_000;

const DirPath = z
  .string()
  .max(4_096)
  .refine((path) => path === '' || isItemPath(path));

const ListRequest = z.strictObject({
  kind: z.literal('local-only-list'),
  path: DirPath,
  cursor: z
    .string()
    .regex(/^\d{1,9}$/)
    .optional(),
  limit: z.number().int().min(1).max(MAX_PAGE),
});

const OpenRequest = z.strictObject({
  kind: z.literal('local-only-open'),
  relPath: z.string().max(4_096).refine(isItemPath),
});

type Located =
  | { readonly kind: 'located'; readonly folder: string; readonly stats: Stats }
  | {
      readonly kind: 'refused';
      readonly reason: CloudLocalOnlyRefusal;
      readonly failure?: SyncedDiskFailure;
    };

function refused(reason: CloudLocalOnlyRefusal): Located {
  return { kind: 'refused', reason };
}

function diskRefused(
  reason: CloudLocalOnlyRefusal,
  step: SyncedDiskFailure['step'],
  errCode: string | undefined,
): Located {
  return { kind: 'refused', reason, failure: diskFailure(step, errCode) };
}

function refusal(
  located: Extract<Located, { kind: 'refused' }>,
): SyncedFileAnswer<{ readonly ok: false; readonly reason: CloudLocalOnlyRefusal }> {
  const result = { ok: false, reason: located.reason } as const;
  return located.failure === undefined ? { result } : { result, failure: located.failure };
}

function entryOf(dirent: Dirent): CloudLocalOnlyEntry['kind'] | null {
  if (dirent.isDirectory()) return 'folder';
  return dirent.isFile() ? 'file' : null;
}

function byName(a: CloudLocalOnlyEntry, b: CloudLocalOnlyEntry): number {
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
}

export function createLocalOnlyFiles(deps: LocalOnlyFilesDeps): LocalOnlyFiles {
  async function locate(brainUrl: string | null, relPath: string): Promise<Located> {
    if (brainUrl === null) return refused('not-cloud-window');
    const bound = deps.boundFolder(brainUrl);
    if (bound === null) return refused('not-bound');
    if (!isAbsolute(bound)) return refused('path-escape');
    let folder: string;
    let stats: Stats;
    try {
      folder = await realpath(bound);
      stats = await lstat(folder);
    } catch (err) {
      const code = errnoCode(err);
      const missing = code === 'ENOENT' || code === 'ENOTDIR';
      return diskRefused(missing ? 'folder-missing' : 'disk', 'folder', code);
    }
    if (!stats.isDirectory()) return refused('folder-missing');
    let absolutePath = folder;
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
    return { kind: 'located', folder, stats };
  }

  return {
    async list(brainUrl, raw) {
      const request = ListRequest.safeParse(raw);
      if (!request.success) {
        return { result: { ok: false, reason: 'invalid-request' }, invalid: request.error };
      }
      const { path, cursor, limit } = request.data;
      const located = await locate(brainUrl, path);
      if (located.kind === 'refused') return refusal(located);
      if (!located.stats.isDirectory()) return { result: { ok: false, reason: 'not-found' } };
      let dirents: Dirent[];
      try {
        dirents = await readdir(join(located.folder, path), { withFileTypes: true });
      } catch (err) {
        const code = errnoCode(err);
        if (code === 'ENOENT') return { result: { ok: false, reason: 'not-found' } };
        return { result: { ok: false, reason: 'disk' }, failure: diskFailure('readdir', code) };
      }
      const entries: CloudLocalOnlyEntry[] = [];
      for (const dirent of dirents) {
        const kind = entryOf(dirent);
        if (kind === null) continue;
        if (!isLocalOnlyViewPath(path === '' ? dirent.name : `${path}/${dirent.name}`)) continue;
        entries.push({ name: dirent.name, kind });
      }
      entries.sort(byName);
      const offset = cursor === undefined ? 0 : Number(cursor);
      const end = offset + limit;
      return {
        result: {
          ok: true,
          entries: entries.slice(offset, end),
          nextCursor: end < entries.length ? String(end) : null,
          totalCount: entries.length,
          revision: Number.parseInt(fnv1aDigest(JSON.stringify(entries)), 16),
        },
      };
    },

    async open(brainUrl, raw) {
      const request = OpenRequest.safeParse(raw);
      if (!request.success) {
        return { result: { ok: false, reason: 'invalid-request' }, invalid: request.error };
      }
      const { relPath } = request.data;
      if (!isLocalOnlyViewPath(relPath)) return { result: { ok: false, reason: 'not-found' } };
      const located = await locate(brainUrl, relPath);
      if (located.kind === 'refused') return refusal(located);
      if (located.stats.isDirectory()) {
        deps.showItemInFolder(join(located.folder, relPath));
        return { result: { ok: true, outcome: 'revealed' } };
      }
      if (!located.stats.isFile()) return { result: { ok: false, reason: 'not-a-file' } };
      const opened = await deps.openSafely(located.folder, relPath);
      if (opened.ok) return { result: { ok: true, outcome: 'opened' } };
      if (opened.reason === 'path-escape' || opened.reason === 'not-found') {
        return { result: { ok: false, reason: opened.reason } };
      }
      if (!assetOpenRefusalRevealsInstead(opened.reason)) {
        return { result: { ok: false, reason: 'disk' }, failure: diskFailure('hand-off') };
      }
      deps.showItemInFolder(join(located.folder, relPath));
      return { result: { ok: true, outcome: 'revealed' } };
    },
  };
}
