import { chmod, mkdir, mkdtemp, realpath, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_INTAKE_MAX_ASSET_BYTES } from '@inkeep/openknowledge-core';
import { afterEach, expect, test, vi } from 'vitest';
import { ASSET_HASH_BYTES_PER_PASS } from './asset-lane.ts';
import { openLocalBrainRuntime } from './runtime.ts';

const warnings = vi.hoisted((): unknown[] => []);
const streaming = vi.hoisted(() => ({ notify: (): void => undefined }));

vi.mock('node:crypto', async (importOriginal) => {
  const crypto = await importOriginal<typeof import('node:crypto')>();
  return {
    ...crypto,
    createHash: (...args: Parameters<typeof crypto.createHash>) => {
      const hash = crypto.createHash(...args);
      const write = hash.write.bind(hash);
      hash.write = ((...chunk: Parameters<typeof write>) => {
        streaming.notify();
        return write(...chunk);
      }) as typeof hash.write;
      return hash;
    },
  };
});

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    getLogger: (name: string) => {
      const logger = server.getLogger(name);
      if (name !== 'local-asset-lane') return logger;
      return Object.assign(Object.create(logger), {
        warn: (data: unknown) => {
          warnings.push(data);
        },
      });
    },
  };
});

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openWith(files: Record<string, number>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-asset-oversized-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'a.md'), '# A\n');
  for (const [name, size] of Object.entries(files)) await sparse(join(folder, name), size);
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  cleanups.push(() => runtime.close());
  const catalogued = (relPath: string) =>
    runtime.storage.docRegistry.resolveAssetPath(relPath)?.path === relPath;
  return { runtime, folder, catalogued };
}

async function sparse(path: string, size: number) {
  await writeFile(path, Buffer.from([0x00, 0x01]));
  await truncate(path, size);
}

test('a file past the cloud intake limit is stored as a local asset without a warning', async () => {
  const { runtime, catalogued } = await openWith({ 'huge.bin': CLOUD_INTAKE_MAX_ASSET_BYTES + 1 });

  await runtime.assets.reconcile();

  expect(catalogued('huge.bin')).toBe(true);
  expect(
    warnings.filter(
      (record) => (record as { relPath?: unknown } | undefined)?.relPath === 'huge.bin',
    ),
  ).toEqual([]);
});

test('opening hashes new files only up to the first pass budget and admits the rest in later passes', async () => {
  const part = Math.floor(ASSET_HASH_BYTES_PER_PASS * 0.6);
  const { catalogued } = await openWith({
    'a.bin': part,
    'b.bin': part,
    'big.bin': ASSET_HASH_BYTES_PER_PASS + 1,
  });

  expect([catalogued('a.bin'), catalogued('b.bin')].filter(Boolean)).toHaveLength(1);
  expect(catalogued('big.bin')).toBe(false);

  await expect
    .poll(() => ['a.bin', 'b.bin', 'big.bin'].every(catalogued), { timeout: 30_000 })
    .toBe(true);
}, 60_000);

test('a file that cannot be read does not hold back files after it', async () => {
  const { runtime, folder, catalogued } = await openWith({});
  await sparse(join(folder, 'a-locked.bin'), ASSET_HASH_BYTES_PER_PASS + 1);
  await chmod(join(folder, 'a-locked.bin'), 0o000);
  cleanups.push(() => chmod(join(folder, 'a-locked.bin'), 0o600));
  await sparse(join(folder, 'b.bin'), ASSET_HASH_BYTES_PER_PASS + 1);

  await runtime.assets.reconcile();

  expect(catalogued('a-locked.bin')).toBe(false);
  expect(catalogued('b.bin')).toBe(true);
}, 60_000);

test('closing the lane stops a hash in progress without a warning', async () => {
  const { runtime, folder, catalogued } = await openWith({});
  await runtime.assets.reconcile();
  await sparse(join(folder, 'huge.bin'), 64 * ASSET_HASH_BYTES_PER_PASS);
  const started = new Promise<void>((resolve) => {
    streaming.notify = resolve;
  });

  const pass = runtime.assets.reconcile();
  await started;
  runtime.assets.close();
  await pass;

  expect(catalogued('huge.bin')).toBe(false);
  expect(
    warnings.filter(
      (record) => (record as { relPath?: unknown } | undefined)?.relPath === 'huge.bin',
    ),
  ).toEqual([]);
}, 60_000);
