import { lstatSync, type PathLike, type StatOptions } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { forgetNativeSubscriptions } from '../../server/src/parcel-watcher-double.test-helper.ts';
import { openLocalBrainRuntime } from './runtime.ts';

const fileIds = vi.hoisted(() => new Map<bigint, bigint>());

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const reportedLstat = async (path: PathLike, options?: StatOptions) => {
    const exact = await fs.lstat(path, { bigint: true });
    const reported = fileIds.get(exact.ino);
    if (options?.bigint === true)
      return reported === undefined
        ? exact
        : Object.assign(exact, { ino: BigInt.asIntN(64, reported) });
    const stats = await fs.lstat(path);
    return reported === undefined ? stats : Object.assign(stats, { ino: Number(reported) });
  };
  return { ...fs, lstat: reportedLstat as typeof fs.lstat };
});

const ntfsFileId = (sequence: bigint, record: bigint) => (sequence << 48n) | record;
const ROUNDS_WITH_B = ntfsFileId(86n, 629_004n);
const ROUNDS_WITH_A = ntfsFileId(86n, 629_005n);
const ALL_64_BITS = ntfsFileId(65_535n, 629_004n);

const attribution = { actor: 'user', session: 'editor', summary: undefined } as const;
const PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_B = Buffer.concat([PNG_A, Buffer.from('a different picture')]);
const SAME_SIZE_AS_A = Buffer.from(
  PNG_A.map((byte, index) => (index === PNG_A.length - 1 ? byte ^ 1 : byte)),
);
const MTIME = new Date('2026-10-01T12:00:00.123Z');

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  fileIds.clear();
});

async function folderBrain() {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-asset-file-ids-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  await mkdir(join(folder, 'elsewhere'), { recursive: true });
  await writeFile(join(folder, 'a.md'), '# A\n');
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  cleanups.push(() => runtime.close());
  return {
    folder,
    runtime,
    registry: runtime.storage.docRegistry,
    assetAt: (relPath: string) => runtime.storage.docRegistry.resolveAssetPath(relPath)?.assetId,
    place: async (relPath: string, bytes: Uint8Array, fileId: bigint) => {
      const path = join(folder, relPath);
      await writeFile(path, bytes);
      await utimes(path, MTIME, MTIME);
      fileIds.set(lstatSync(path, { bigint: true }).ino, fileId);
      expect((await lstat(path, { bigint: true })).ino).toBe(BigInt.asIntN(64, fileId));
      expect((await lstat(path)).ino).toBe(Number(fileId));
    },
    bytesAt: (relPath: string) => readFile(join(folder, relPath)).catch(() => null),
    pass: async () => {
      await runtime.files.reconcile();
      await runtime.assets.reconcile();
    },
  };
}

test('the fixture file IDs are distinct but round to the same number', () => {
  expect(ROUNDS_WITH_A).not.toBe(ROUNDS_WITH_B);
  expect(Number(ROUNDS_WITH_A)).toBe(Number(ROUNDS_WITH_B));
});

test('an app rename onto a file not yet scanned keeps both files when their IDs round to the same number', async () => {
  const brain = await folderBrain();
  await brain.place('a.png', PNG_A, ROUNDS_WITH_B);
  await brain.pass();
  expect(brain.assetAt('a.png')).toBeDefined();

  await brain.place('b.png', PNG_B, ROUNDS_WITH_A);
  const renamed = await brain.registry.renameAssetRecord?.({
    fromPath: 'a.png',
    toPath: 'b.png',
    attribution,
  });
  expect(renamed?.ok).toBe(true);
  await brain.runtime.assets.reconcile();
  await brain.runtime.files.reconcile();

  expect(await brain.bytesAt('a.png')).toEqual(PNG_A);
  expect(await brain.bytesAt('b.png')).toEqual(PNG_B);
});

test('deleting an image in the app keeps a different file that replaced it when their IDs round to the same number', async () => {
  const brain = await folderBrain();
  await brain.place('a.png', PNG_A, ROUNDS_WITH_B);
  await brain.pass();
  expect(brain.assetAt('a.png')).toBeDefined();

  await brain.place('replacement.png', SAME_SIZE_AS_A, ROUNDS_WITH_A);
  await rename(join(brain.folder, 'replacement.png'), join(brain.folder, 'a.png'));
  const deleted = await brain.registry.deleteAssetRecord?.({ path: 'a.png', attribution });
  expect(deleted?.ok).toBe(true);
  await brain.runtime.assets.reconcile();

  expect(await brain.bytesAt('a.png')).toEqual(SAME_SIZE_AS_A);
});

test('a different file with the same size and time is not taken for a missing image when their IDs round to the same number', async () => {
  const brain = await folderBrain();
  await brain.place('a.png', PNG_A, ROUNDS_WITH_B);
  await brain.pass();
  const original = brain.assetAt('a.png');
  expect(original).toBeDefined();

  await brain.place('elsewhere/c.png', SAME_SIZE_AS_A, ROUNDS_WITH_A);
  await rm(join(brain.folder, 'a.png'));
  await brain.pass();

  const atC = brain.assetAt('elsewhere/c.png');
  expect(atC).toBeDefined();
  expect(atC).not.toBe(original);
});

test('a custody row an earlier version wrote as a rounded number heals on the next pass', async () => {
  const brain = await folderBrain();
  await brain.place('a.png', PNG_A, ALL_64_BITS);
  await brain.pass();
  const original = brain.assetAt('a.png');
  expect(original).toBeDefined();
  await brain.runtime.storage.transactCanonical((tx) =>
    tx.query('UPDATE asset_custody SET inode = ? WHERE rel_path = ?', [
      Number(ALL_64_BITS),
      'a.png',
    ]),
  );
  const stored = await brain.runtime.storage.transactCanonical(
    (tx) =>
      tx.query<{ readonly kind: string }>(
        'SELECT typeof(inode) AS kind FROM asset_custody WHERE rel_path = ?',
        ['a.png'],
      ).rows,
  );
  expect(stored).toEqual([{ kind: 'real' }]);

  await brain.pass();
  await rename(join(brain.folder, 'a.png'), join(brain.folder, 'moved.png'));
  await brain.pass();

  expect(brain.assetAt('moved.png')).toBe(original);
});

test.each([
  { label: 'is above 2^53', fileId: ROUNDS_WITH_A },
  { label: 'uses all 64 bits', fileId: ALL_64_BITS },
])('an image renamed on disk stays the same asset when its file ID $label', async ({ fileId }) => {
  const brain = await folderBrain();
  await brain.place('a.png', PNG_A, fileId);
  await brain.pass();
  const original = brain.assetAt('a.png');
  expect(original).toBeDefined();

  await rename(join(brain.folder, 'a.png'), join(brain.folder, 'moved.png'));
  await brain.pass();

  expect(brain.assetAt('moved.png')).toBe(original);
  expect(brain.assetAt('a.png')).toBeUndefined();
});
