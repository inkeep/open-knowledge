import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  forgetNativeSubscriptions,
  nativeSubscriptionOn,
} from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { LocalFileSync } from './file-sync.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector } from './projector.ts';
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

async function watchedFolder() {
  forgetNativeSubscriptions();
  onTestFinished(installWatcherClock(createManualClock()));
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-untracked-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  await mkdir(join(folder, 'assets'), { recursive: true });
  await writeFile(join(folder, 'a.md'), '# A\n');
  await writeFile(join(folder, '.gitignore'), 'secret.txt\n');
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  cleanups.push(() => runtime.close());
  await runtime.files.close();
  forgetNativeSubscriptions();
  const onUntrackedFileChange = vi.fn();
  const files = new LocalFileSync({
    db: runtime.project.db,
    storage: runtime.storage,
    root: await identifyRoot(folder),
    filter: runtime.project.intakeFilter,
    bindingId: runtime.project.bindingId,
    projector: new LocalProjector({
      db: runtime.project.db,
      bindingId: runtime.project.bindingId,
      folder,
      transactCanonical: runtime.storage.transactCanonical,
    }),
    onUntrackedFileChange,
    publishResident: async () => undefined,
    invalidateResident: async () => undefined,
  });
  cleanups.push(() => files.close());
  await files.start(() => undefined, { safetyFloorMs: 3_600_000 });
  const deliver = (type: 'create' | 'update' | 'delete', name: string) =>
    nativeSubscriptionOn(folder).deliver([{ path: join(folder, name), type }]);
  return { files, folder, deliver, onUntrackedFileChange };
}

test('a watcher batch announces an untracked arrival and removal without waiting for the interval', async () => {
  const f = await watchedFolder();
  const calls = () => f.onUntrackedFileChange.mock.calls.length;

  await writeFile(join(f.folder, 'assets', 'report.pdf'), '%PDF-1.4\n');
  await f.deliver('create', 'assets/report.pdf');
  await expect.poll(calls, { timeout: 15_000 }).toBe(1);

  await rm(join(f.folder, 'assets', 'report.pdf'));
  await f.deliver('delete', 'assets/report.pdf');
  await expect.poll(calls, { timeout: 15_000 }).toBe(2);
  expect(f.onUntrackedFileChange.mock.calls).toEqual(
    [['assets/report.pdf'], ['assets/report.pdf']].map((paths) => [paths]),
  );
});

test('rewriting a file the catalog does not track announces nothing', async () => {
  const f = await watchedFolder();
  await writeFile(join(f.folder, 'assets', 'report.pdf'), '%PDF-1.4\n');
  await f.files.reconcile();
  expect(f.onUntrackedFileChange).toHaveBeenCalledTimes(1);

  await writeFile(join(f.folder, 'assets', 'report.pdf'), '%PDF-1.7\n');
  await f.deliver('update', 'assets/report.pdf');
  await f.files.reconcile();

  expect(f.onUntrackedFileChange).toHaveBeenCalledTimes(1);
});

test('a file the watcher never reports is noticed by the next pass', async () => {
  const f = await watchedFolder();

  await writeFile(join(f.folder, 'assets', 'report.pdf'), '%PDF-1.4\n');
  await f.files.reconcile();
  expect(f.onUntrackedFileChange).toHaveBeenCalledTimes(1);

  await rm(join(f.folder, 'assets', 'report.pdf'));
  await f.files.reconcile();
  expect(f.onUntrackedFileChange).toHaveBeenCalledTimes(2);

  await f.files.reconcile();
  expect(f.onUntrackedFileChange).toHaveBeenCalledTimes(2);
});

test('documents, ignored files and atomic temp files announce nothing', async () => {
  const f = await watchedFolder();
  await writeFile(join(f.folder, 'assets', 'secret.txt'), 'hidden\n');
  await writeFile(
    join(f.folder, 'assets', 'report.pdf.tmp.0f8e2b1c-3d4e-4f5a-8b6c-7d8e9f0a1b2c'),
    '%PDF-1.4\n',
  );
  await writeFile(join(f.folder, 'a.md'), '# A changed\n');

  await f.deliver('create', 'a.md');
  await f.deliver('create', 'assets/secret.txt');
  await f.deliver('create', '.git/index');
  await f.deliver('create', 'assets/report.pdf.tmp.0f8e2b1c-3d4e-4f5a-8b6c-7d8e9f0a1b2c');
  await f.files.reconcile();

  expect(f.onUntrackedFileChange).not.toHaveBeenCalled();
});
