import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  forgetNativeSubscriptions,
  nativeSubscriptionOn,
} from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { openLocalBrainRuntime } from './runtime.ts';

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const SETTLED_LONG_AGO_MS = 3_600_000;
const MAIN = '# Note\n\nOn main.\n';
const WIP = '# Note\n\nOn main.\n\nUnsaved WIP typed in the app.\n';
const OUTSIDE = '# Note\n\nChanged outside on another branch.\n';

async function openFolder() {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-held-write-same-bytes-')));
  const folder = join(root, 'content');
  await mkdir(folder);
  await writeFile(join(folder, 'note.md'), MAIN);
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: Date.now() + SETTLED_LONG_AGO_MS,
  });
  const restoreClock = installWatcherClock(createManualClock());
  const held = new Set<string>();
  const beforePublication: Array<(relPath: string) => void> = [];
  const errors: unknown[] = [];
  const decisions: Array<[decision: string, kind: string, path: string, diskAtDecision: string]> =
    [];
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => errors.push(error),
    holdPublication: (relPath) => {
      for (const announce of beforePublication.splice(0)) announce(relPath);
      return held.has(relPath);
    },
    recordWatcherDecision: (decision, kind, path) => {
      decisions.push([decision, kind, path, readFileSync(path, 'utf8')]);
    },
  });
  onTestFinished(async () => {
    try {
      await runtime.close();
    } finally {
      restoreClock();
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });
  return {
    folder,
    runtime,
    held,
    beforePublication,
    errors,
    decisions,
    read: () => readFile(join(folder, 'note.md'), 'utf8'),
    live: async () => {
      const head = await runtime.storage.collaborationPersistence.readStoredHead(
        storedDocumentPath('note.md'),
      );
      return head.ok ? head.content : head;
    },
    deliverUpdate: () =>
      nativeSubscriptionOn(folder).deliver([{ path: join(folder, 'note.md'), type: 'update' }]),
    async writeThroughApp(content: string): Promise<void> {
      const document = new Y.Doc();
      type LoadPayload = Parameters<
        NonNullable<typeof runtime.storage.collaborationPersistence.extension.onLoadDocument>
      >[0];
      await runtime.storage.collaborationPersistence.extension.onLoadDocument?.({
        document,
        documentName: storedDocumentPath('note.md'),
      } as unknown as LoadPayload);
      try {
        await runtime.storage.collaborationPersistence.captureAgentWrite?.({
          document,
          origin: { source: 'agent', agentId: 'wip-writer' },
          documentName: storedDocumentPath('note.md'),
          attribution: { actor: 'agent-wip-writer', session: 'test', summary: undefined },
          mutate: (doc) => {
            const text = doc.getText('source');
            text.delete(0, text.length);
            text.insert(0, content);
          },
        });
      } finally {
        document.destroy();
      }
    },
  };
}

type Folder = Awaited<ReturnType<typeof openFolder>>;

async function heldWipAndSameBytesTouch(f: Folder): Promise<void> {
  expect(await f.live()).toBe(MAIN);
  f.held.add('note.md');
  await f.writeThroughApp(WIP);
  await f.runtime.files.project();
  expect(await f.read()).toBe(MAIN);
  expect(await f.live()).toBe(WIP);
  await writeFile(join(f.folder, 'note.md'), MAIN);
}

test('a notification for main bytes delivered while the host write is held, examined before that write, leaves the WIP live and then on disk', async () => {
  const f = await openFolder();
  await heldWipAndSameBytesTouch(f);

  await f.deliverUpdate();
  f.held.delete('note.md');
  await f.runtime.files.project();

  expect(await f.read()).toBe(WIP);
  expect(await f.live()).toBe(WIP);
  await f.runtime.files.reconcile();
  expect(await f.read()).toBe(WIP);
  expect(await f.live()).toBe(WIP);
  expect(f.decisions.filter(([, , path]) => path.endsWith('note.md'))).toEqual([
    ['self-write-skip', 'update', join(f.folder, 'note.md'), MAIN],
  ]);
  expect(f.errors).toEqual([]);
});

test('a notification for main bytes delivered only after the host wrote the WIP to disk does not revert the live text', async () => {
  const f = await openFolder();
  await heldWipAndSameBytesTouch(f);

  f.held.delete('note.md');
  await f.runtime.files.project();
  expect(await f.read()).toBe(WIP);
  expect(await f.live()).toBe(WIP);

  await f.deliverUpdate();
  await f.runtime.files.project();

  expect(await f.read()).toBe(WIP);
  expect(await f.live()).toBe(WIP);
  await f.runtime.files.reconcile();
  expect(await f.read()).toBe(WIP);
  expect(await f.live()).toBe(WIP);
  expect(f.decisions.filter(([, , path]) => path.endsWith('note.md'))).toEqual([
    ['self-write-skip', 'update', join(f.folder, 'note.md'), WIP],
  ]);
  expect(f.errors).toEqual([]);
});

test('older bytes announced just before the host writes newer ones, and examined after that write, leave the newer text live and on disk', async () => {
  const f = await openFolder();
  expect(await f.live()).toBe(MAIN);
  f.held.add('note.md');
  await f.writeThroughApp(WIP);
  await f.runtime.files.project();
  expect(await f.read()).toBe(MAIN);
  expect(await f.live()).toBe(WIP);

  const announced: Array<{ disk: string; delivery: Promise<void> }> = [];
  f.beforePublication.push(() => {
    announced.push({
      disk: readFileSync(join(f.folder, 'note.md'), 'utf8'),
      delivery: f.deliverUpdate(),
    });
  });
  f.held.delete('note.md');
  await f.runtime.files.project();
  await Promise.all(announced.map(({ delivery }) => delivery));
  await f.runtime.files.project();

  expect(announced.map(({ disk }) => disk)).toEqual([MAIN]);
  expect(await f.read()).toBe(WIP);
  expect(await f.live()).toBe(WIP);
  await f.runtime.files.reconcile();
  expect(await f.read()).toBe(WIP);
  expect(await f.live()).toBe(WIP);
  expect(f.decisions.filter(([, , path]) => path.endsWith('note.md'))).toEqual([
    ['self-write-skip', 'update', join(f.folder, 'note.md'), WIP],
  ]);
  expect(f.errors).toEqual([]);
});

test('a real outside change delivered while the host write is held is still taken in', async () => {
  const f = await openFolder();
  expect(await f.live()).toBe(MAIN);
  f.held.add('note.md');
  await f.writeThroughApp(WIP);
  await f.runtime.files.project();
  await writeFile(join(f.folder, 'note.md'), OUTSIDE);

  await f.deliverUpdate();
  f.held.delete('note.md');
  await f.runtime.files.project();

  expect(await f.live()).toContain('Changed outside on another branch.');
  expect(f.errors).toEqual([]);
});
