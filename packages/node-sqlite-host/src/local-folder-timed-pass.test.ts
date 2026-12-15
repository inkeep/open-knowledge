import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { expect, onTestFinished, test, vi } from 'vitest';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { getLogger } from '../../server/src/logger.ts';
import {
  forgetNativeSubscriptions,
  nativeSubscriptionOn,
  refuseNativeSubscriptions,
} from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const GIVE_UP_FAILURES = 8;

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

async function bootWatchedBrain() {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-boot-timed-pass-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'content');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge/config.yml'), '');
  await writeFile(join(folder, 'note.md'), '# Note\n');
  const clock = createManualClock(Date.now());
  const restoreClock = installWatcherClock(clock);
  let host: LocalFolderHost | undefined;
  onTestFinished(async () => {
    try {
      await host?.close();
    } finally {
      restoreClock();
      await rm(root, { recursive: true, force: true });
    }
  });
  host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    brainDir: folder,
    stateRoot: join(root, 'state'),
    skillsHome: join(root, 'home'),
    authorityRegistryPath: testAuthorityRegistryPath,
  });
  await host.opening;
  const registry = host.localBrain.storage.docRegistry;
  return {
    folder,
    clock,
    registry,
    async advanceUntil(condition: () => boolean, stepMs: number, what: string): Promise<void> {
      await until(() => {
        if (condition()) return true;
        clock.advance(stepMs);
        return false;
      }, what);
    },
  };
}

test("a booted local brain's file sync timed pass finds a write no watcher reported", async () => {
  const brain = await bootWatchedBrain();
  const { folder, registry } = brain;

  await writeFile(join(folder, 'delivered.md'), '# Delivered\n');
  await nativeSubscriptionOn(folder).deliver([
    { path: join(folder, 'delivered.md'), type: 'create' },
  ]);
  await until(
    () => registry.idForPath(storedDocumentPath('delivered.md')) !== undefined,
    'the delivered page',
  );

  await writeFile(join(folder, 'never-delivered.md'), '# Never delivered\n');
  await brain.advanceUntil(
    () => registry.idForPath(storedDocumentPath('never-delivered.md')) !== undefined,
    5_000,
    'the timed pass to find the page no watcher reported',
  );
  expect(registry.idForPath(storedDocumentPath('never-delivered.md'))).toBeDefined();
});

test('a booted local brain whose content watcher stops resubscribing names the file sync timed pass as what still finds outside changes', async () => {
  const brain = await bootWatchedBrain();
  const { folder } = brain;
  const warnings: string[] = [];
  const warn = vi
    .spyOn(getLogger('watcher-freshness'), 'warn')
    .mockImplementation((_data, message) => {
      if (typeof message === 'string') warnings.push(message);
    });
  onTestFinished(() => warn.mockRestore());
  const gaveUp = () => warnings.find((message) => message.includes('times in a row'));

  refuseNativeSubscriptions(folder, GIVE_UP_FAILURES);
  await nativeSubscriptionOn(folder).deliver([], new Error('Native watcher unavailable'));
  await brain.advanceUntil(() => gaveUp() !== undefined, 30_000, 'the content watcher to give up');

  expect(gaveUp()).toContain(
    'until it is back the file sync timed pass still finds changes made outside the app, every 5 to 30 seconds',
  );
});
