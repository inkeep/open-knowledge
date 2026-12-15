import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { openLocalBrainRuntime } from './runtime.ts';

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

test('a text file the asset lane read alone is stored once a page of its name appears beside it', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-asset-page-sibling-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  await mkdir(folder, { recursive: true });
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
  const registry = runtime.storage.docRegistry;

  await writeFile(join(folder, 'real.csv'), 'local,csv\n');
  await runtime.assets.reconcile();
  expect(registry.resolveAssetPath('real.csv')).toBeUndefined();

  await writeFile(join(folder, 'real.csv.md'), '# Notes on the data\n');
  await runtime.assets.reconcile();
  expect(registry.resolveAssetPath('real.csv')).toMatchObject({ path: 'real.csv' });
});
