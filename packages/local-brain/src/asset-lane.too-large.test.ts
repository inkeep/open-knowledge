import { mkdir, mkdtemp, realpath, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_INTAKE_MAX_ASSET_BYTES } from '@inkeep/openknowledge-core';
import { afterEach, expect, test, vi } from 'vitest';
import { openLocalBrainRuntime } from './runtime.ts';

const warnings = vi.hoisted((): unknown[] => []);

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

test('a file past the 20 MiB intake cap is reported once, and not again while it is unchanged', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-asset-too-large-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'a.md'), '# A\n');
  await writeFile(join(folder, 'huge.bin'), Buffer.from([0x00, 0x01]));
  await truncate(join(folder, 'huge.bin'), CLOUD_INTAKE_MAX_ASSET_BYTES + 1);
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  cleanups.push(() => runtime.close());

  for (let pass = 0; pass < 3; pass += 1) await runtime.assets.reconcile();

  expect(
    warnings.filter(
      (record) => (record as { relPath?: unknown } | undefined)?.relPath === 'huge.bin',
    ),
  ).toEqual([
    {
      outcome: 'asset-too-large',
      relPath: 'huge.bin',
      detail: `${CLOUD_INTAKE_MAX_ASSET_BYTES + 1} bytes; the cap is ${CLOUD_INTAKE_MAX_ASSET_BYTES} bytes`,
    },
  ]);
  expect(runtime.storage.docRegistry.resolveAssetPath('huge.bin')).toBeUndefined();
});
