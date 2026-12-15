import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test, vi } from 'vitest';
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

test.each([
  'ordinary',
  'populated notice',
  'empty notice',
  'ignored-path notice',
  'ignored ordinary',
  'unrelated error',
] as const)('local canonical content responds to %s without a periodic pass', async (delivery) => {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-notice-')));
  const folder = join(root, 'content');
  await mkdir(folder);
  const file = join(folder, 'note.md');
  await writeFile(file, '# Before\n');
  const errors: unknown[] = [];
  let runtime: Awaited<ReturnType<typeof openLocalBrainRuntime>> | undefined;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const clock = createManualClock();
  const restoreClock = installWatcherClock(clock);
  try {
    runtime = await openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot: join(root, 'state'),
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: (error) => errors.push(error),
    });
    expect(
      await runtime.storage.collaborationPersistence.readStoredHead(storedDocumentPath('note.md')),
    ).toMatchObject({
      ok: true,
      content: '# Before\n',
    });
    await writeFile(file, '# After notice\n');
    const unchanged = delivery === 'ignored ordinary';
    const error =
      delivery === 'unrelated error'
        ? new Error('Native watcher unavailable')
        : delivery.includes('notice')
          ? new Error('Too many events. File system must be re-scanned.')
          : null;
    const deliveredPath = delivery.startsWith('ignored') ? join(folder, '.git', 'HEAD') : file;
    await nativeSubscriptionOn(folder).deliver(
      delivery === 'empty notice' ? [] : [{ path: deliveredPath, type: 'update' }],
      error,
    );
    if (delivery === 'unrelated error') {
      const active = runtime;
      clock.advance(0);
      const deadline = performance.now() + 10_000;
      for (;;) {
        const head = await active.storage.collaborationPersistence.readStoredHead(
          storedDocumentPath('note.md'),
        );
        if (head.ok && head.content === '# After notice\n') break;
        if (performance.now() > deadline)
          throw new Error('timed out waiting for the pass after the new subscription');
        await sleep(10);
      }
    }
    await runtime.files.close();
    expect(
      await runtime.storage.collaborationPersistence.readStoredHead(storedDocumentPath('note.md')),
    ).toMatchObject({
      ok: true,
      content: unchanged ? '# Before\n' : '# After notice\n',
    });
    expect(errors).toEqual(delivery === 'unrelated error' ? [error] : []);
  } finally {
    try {
      await runtime?.close();
    } finally {
      restoreClock();
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  }
});

test.each(['ordinary', 'rescan'] as const)(
  'local intake queues a follow-up after %s input during a pass',
  async (delivery) => {
    forgetNativeSubscriptions();
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-busy-notice-')));
    const folder = join(root, 'content');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const errors: unknown[] = [];
    let runtime: Awaited<ReturnType<typeof openLocalBrainRuntime>> | undefined;
    let files: LocalFileSync | undefined;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const restoreClock = installWatcherClock(createManualClock());
    try {
      await mkdir(folder);
      const first = join(folder, 'a.md');
      const later = join(folder, 'z.md');
      await writeFile(first, '# Before first\n');
      await writeFile(later, '# Before later\n');
      const onError = (error: unknown) => {
        errors.push(error);
        entered.reject(error);
      };
      runtime = await openLocalBrainRuntime({
        folder,
        projectDir: folder,
        stateRoot: join(root, 'state'),
        resident: async () => undefined,
        invalidateResident: async () => undefined,
        onError,
      });
      await runtime.files.close();
      forgetNativeSubscriptions();
      const firstId = runtime.storage.docRegistry.idForPath(storedDocumentPath('a.md'));
      expect(firstId).toBeDefined();
      files = new LocalFileSync({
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
        publishResident: async (docId) => {
          if (docId === firstId) {
            entered.resolve();
            await release.promise;
          }
        },
      });
      await files.start(onError);
      await writeFile(first, '# After first\n');
      await nativeSubscriptionOn(folder).deliver([{ path: first, type: 'update' }]);
      await entered.promise;
      await writeFile(later, '# After late notification\n');
      await nativeSubscriptionOn(folder).deliver(
        delivery === 'ordinary' ? [{ path: later, type: 'update' }] : [],
        delivery === 'ordinary'
          ? null
          : new Error('Too many events. File system must be re-scanned.'),
      );
      release.resolve();
      await files.close();
      expect(
        await runtime.storage.collaborationPersistence.readStoredHead(storedDocumentPath('a.md')),
      ).toMatchObject({
        ok: true,
        content: '# After first\n',
      });
      expect(
        await runtime.storage.collaborationPersistence.readStoredHead(storedDocumentPath('z.md')),
      ).toMatchObject({
        ok: true,
        content: '# After late notification\n',
      });
      expect(errors).toEqual([]);
    } finally {
      release.resolve();
      try {
        await files?.close();
        await runtime?.close();
      } finally {
        restoreClock();
        vi.useRealTimers();
        await rm(root, { recursive: true, force: true });
      }
    }
  },
);

const RESCAN = new Error('Too many events. File system must be re-scanned.');
const attribution = { actor: 'user', session: 'editor', summary: undefined };

async function openDroppedEventsRuntime(
  file: string,
  onInvalidate: (path: DocumentPath) => Promise<void> = async () => undefined,
) {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-dropped-')));
  const folder = join(root, 'content');
  await mkdir(folder);
  await writeFile(join(folder, file), '# Before\n');
  const errors: unknown[] = [];
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(installWatcherClock(createManualClock()));
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: onInvalidate,
    onError: (error) => errors.push(error),
  });
  onTestFinished(async () => {
    try {
      await runtime.close();
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });
  return { runtime, folder, errors };
}

test('a deletion seen only through a rescan notice removes the page', async () => {
  const { runtime, folder, errors } = await openDroppedEventsRuntime('note.md');
  const original = runtime.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
  expect(original).toBeDefined();
  await rm(join(folder, 'note.md'));
  expect(runtime.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBe(original);

  await nativeSubscriptionOn(folder).deliver([], RESCAN);
  await runtime.files.close();

  expect({
    identity: runtime.storage.docRegistry.idForPath(storedDocumentPath('note.md')),
    head: (
      await runtime.storage.collaborationPersistence.readStoredHead(storedDocumentPath('note.md'))
    ).ok,
    errors,
  }).toEqual({ identity: undefined, head: false, errors: [] });
});

test('a page recreated in the app while a rescan notice removes the deleted page survives as a new page', async () => {
  let recreate = false;
  let recreated: unknown;
  const opened = await openDroppedEventsRuntime('note.md', async (name) => {
    if (name !== 'note.md' || !recreate) return;
    recreate = false;
    recreated = await opened.runtime.storage.docRegistry.create(
      storedDocumentPath('note.md'),
      attribution,
    );
  });
  const { runtime, folder, errors } = opened;
  const original = runtime.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
  await rm(join(folder, 'note.md'));
  recreate = true;

  await nativeSubscriptionOn(folder).deliver([], RESCAN);
  await runtime.files.reconcile();
  await runtime.files.close();

  const replacement = runtime.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
  expect(recreated).toMatchObject({ ok: true });
  expect(replacement).toBeDefined();
  expect(replacement).not.toBe(original);
  expect({
    head: await runtime.storage.collaborationPersistence.readStoredHead(
      storedDocumentPath('note.md'),
    ),
    disk: await readFile(join(folder, 'note.md'), 'utf8'),
    errors,
  }).toEqual({
    head: expect.objectContaining({ ok: true, content: '' }),
    disk: '',
    errors: [],
  });
});
