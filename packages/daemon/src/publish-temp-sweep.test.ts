import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { lstat, readdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, win32 } from 'node:path';
import { ASSET_PUBLISH_TEMP_STEM, atomicTempPath } from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type PublishTempEntry,
  type PublishTempFs,
  STALE_PUBLISH_TEMP_MS,
  sweepPublishTemps,
} from './publish-temp-sweep.ts';

const NOW = 1_800_000_000_000;
const STALE = NOW - STALE_PUBLISH_TEMP_MS;
const FRESH = NOW - STALE_PUBLISH_TEMP_MS + 1;

function publishTempName(): string {
  return atomicTempPath(ASSET_PUBLISH_TEMP_STEM);
}

function entry(parentPath: string, name: string, kind: 'file' | 'directory'): PublishTempEntry {
  return { parentPath, name, isFile: () => kind === 'file' };
}

interface ScriptedDisk {
  readonly fs: PublishTempFs;
  readonly probed: string[];
  readonly removed: string[];
}

function windowsDisk(
  entries: readonly PublishTempEntry[],
  modified: ReadonlyMap<string, number | null>,
  refusals: ReadonlyMap<string, string> = new Map(),
): ScriptedDisk {
  const probed: string[] = [];
  const removed: string[] = [];
  return {
    probed,
    removed,
    fs: {
      path: win32,
      list: async () => entries,
      modifiedMs: async (absPath) => {
        probed.push(absPath);
        const at = modified.get(absPath);
        if (at === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return at;
      },
      remove: async (absPath) => {
        const code = refusals.get(absPath);
        if (code !== undefined) throw Object.assign(new Error(code), { code });
        removed.push(absPath);
      },
    },
  };
}

describe('the launch sweep over a Windows staging folder', () => {
  const folder =
    'C:\\Users\\RUNNER~1\\AppData\\Roaming\\Open Knowledge\\cloud-staging\\0123456789abcdef\\fedcba9876543210\\files';
  const deep = win32.join(folder, 'screens', 'x'.repeat(120), 'y'.repeat(120));
  const namespaced = `\\\\?\\${deep}`;

  test('stale publish temps are removed at Windows paths, past MAX_PATH and under the long-path prefix, and nothing else is touched', async () => {
    const atRoot = publishTempName();
    const atDepth = publishTempName();
    const prefixed = publishTempName();
    const fresh = publishTempName();
    const exactlyStale = publishTempName();
    const tempNamedFolder = publishTempName();
    const listing = [
      entry(folder, atRoot, 'file'),
      entry(deep, atDepth, 'file'),
      entry(namespaced, prefixed, 'file'),
      entry(folder, fresh, 'file'),
      entry(deep, exactlyStale, 'file'),
      entry(folder, tempNamedFolder, 'directory'),
      entry(folder, `${ASSET_PUBLISH_TEMP_STEM}.tmp.not-a-uuid`, 'file'),
      entry(folder, atomicTempPath('shot.png'), 'file'),
      entry(deep, 'shot.png', 'file'),
    ];
    const modified = new Map<string, number | null>([
      [`${folder}\\${atRoot}`, STALE - 5_000],
      [`${deep}\\${atDepth}`, STALE - 5_000],
      [`${namespaced}\\${prefixed}`, STALE - 5_000],
      [`${folder}\\${fresh}`, FRESH],
      [`${deep}\\${exactlyStale}`, STALE],
    ]);
    const disk = windowsDisk(listing, modified);

    const swept = await sweepPublishTemps(folder, NOW, disk.fs);

    const expectedRemoved = [
      `${folder}\\${atRoot}`,
      `${deep}\\${atDepth}`,
      `${namespaced}\\${prefixed}`,
      `${deep}\\${exactlyStale}`,
    ];
    expect(swept).toEqual({ removed: expectedRemoved, failures: [] });
    expect(disk.removed).toEqual(expectedRemoved);
    expect(disk.probed).toEqual([...modified.keys()]);
    expect(disk.probed.every((absPath) => !absPath.includes('/'))).toBe(true);
    expect(`${deep}\\${atDepth}`.length).toBeGreaterThan(260);
  });

  test('a temp the disk will not remove, as Windows answers for a file still open, is reported and the rest are still swept', async () => {
    const held = publishTempName();
    const free = publishTempName();
    const disk = windowsDisk(
      [entry(folder, held, 'file'), entry(folder, free, 'file')],
      new Map([
        [`${folder}\\${held}`, STALE - 1],
        [`${folder}\\${free}`, STALE - 1],
      ]),
      new Map([[`${folder}\\${held}`, 'EBUSY']]),
    );

    const swept = await sweepPublishTemps(folder, NOW, disk.fs);

    expect(swept.removed).toEqual([`${folder}\\${free}`]);
    expect(swept.failures).toHaveLength(1);
    expect(swept.failures[0]).toMatchObject({ step: 'remove', error: { code: 'EBUSY' } });
  });

  test('a temp that vanished between the listing and its probe is reported, never treated as stale', async () => {
    const gone = publishTempName();
    const disk = windowsDisk([entry(folder, gone, 'file')], new Map());

    const swept = await sweepPublishTemps(folder, NOW, disk.fs);

    expect(swept.removed).toEqual([]);
    expect(swept.failures).toMatchObject([{ step: 'remove', error: { code: 'ENOENT' } }]);
    expect(disk.removed).toEqual([]);
  });

  test('a temp whose path no longer names a file is left alone', async () => {
    const replaced = publishTempName();
    const disk = windowsDisk(
      [entry(folder, replaced, 'file')],
      new Map([[`${folder}\\${replaced}`, null]]),
    );

    expect(await sweepPublishTemps(folder, NOW, disk.fs)).toEqual({ removed: [], failures: [] });
  });

  test('a staging folder that cannot be listed removes nothing and reports the listing', async () => {
    const fs: PublishTempFs = {
      ...windowsDisk([], new Map()).fs,
      list: async () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
    };

    expect(await sweepPublishTemps(folder, NOW, fs)).toMatchObject({
      removed: [],
      failures: [{ step: 'list', error: { code: 'EACCES' } }],
    });
  });
});

describe('the launch sweep on this host disk', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const nodeFs: PublishTempFs = {
    path: { join },
    list: (folder) => readdir(folder, { recursive: true, withFileTypes: true }),
    modifiedMs: async (absPath) => {
      const info = await lstat(absPath);
      return info.isFile() ? info.mtimeMs : null;
    },
    remove: (absPath) => unlink(absPath),
  };

  function writeAged(absPath: string, ageMs: number): void {
    writeFileSync(absPath, 'partial');
    const at = new Date(Date.now() - ageMs);
    utimesSync(absPath, at, at);
  }

  test('a staging folder whose paths run past MAX_PATH loses its stale publish temps at every depth and keeps everything else', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-publish-sweep-')));
    roots.push(base);
    const folder = join(base, 'a'.repeat(60), 'b'.repeat(60), 'files');
    const deep = join(folder, 'screens', 'c'.repeat(80), 'd'.repeat(80));
    mkdirSync(deep, { recursive: true });
    const staleAtRoot = join(folder, publishTempName());
    const staleAtDepth = join(deep, publishTempName());
    const fresh = join(deep, publishTempName());
    const tempNamedFolder = join(folder, publishTempName());
    const staged = join(deep, 'shot.png');
    writeAged(staleAtRoot, 2 * STALE_PUBLISH_TEMP_MS);
    writeAged(staleAtDepth, 2 * STALE_PUBLISH_TEMP_MS);
    writeAged(fresh, 0);
    mkdirSync(tempNamedFolder);
    writeAged(staged, 2 * STALE_PUBLISH_TEMP_MS);

    const swept = await sweepPublishTemps(folder, Date.now(), nodeFs);

    expect(staleAtDepth.length).toBeGreaterThan(260);
    expect(swept.failures).toEqual([]);
    expect(swept.removed.map((absPath) => relative(folder, absPath)).sort()).toEqual(
      [relative(folder, staleAtRoot), relative(folder, staleAtDepth)].sort(),
    );
    expect(existsSync(staleAtRoot)).toBe(false);
    expect(existsSync(staleAtDepth)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(tempNamedFolder)).toBe(true);
    expect(existsSync(staged)).toBe(true);
  });
});
