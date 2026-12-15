import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, expect, test, vi } from 'vitest';
import { getLogger } from '../logger.ts';
import { type PersistedThreadMeta, ThreadPersistenceStore } from './thread-persistence.ts';

const gates = vi.hoisted(() => ({
  rename: Promise.resolve(),
  nextAppendFailure: null as Error | null,
  fsOrder: [] as string[],
}));

vi.mock('../fs-traced.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../fs-traced.ts')>();
  return {
    ...actual,
    tracedRename: async (...args: Parameters<typeof actual.tracedRename>) => {
      await gates.rename;
      await actual.tracedRename(...args);
      gates.fsOrder.push('renamed');
    },
    tracedRm: async (...args: Parameters<typeof actual.tracedRm>) => {
      gates.fsOrder.push('removing');
      return actual.tracedRm(...args);
    },
    tracedAppendFile: async (...args: Parameters<typeof actual.tracedAppendFile>) => {
      const failure = gates.nextAppendFailure;
      gates.nextAppendFailure = null;
      if (failure !== null) throw failure;
      gates.fsOrder.push('appending');
      return actual.tracedAppendFile(...args);
    },
    tracedWriteFile: async (...args: Parameters<typeof actual.tracedWriteFile>) => {
      gates.fsOrder.push('writing');
      return actual.tracedWriteFile(...args);
    },
  };
});

const log = getLogger('acp-persist-ordering-test');
const T1 = '0a1b2c3d-0000-4000-8000-0000000000f1';

let dirs: string[] = [];
afterEach(() => {
  gates.rename = Promise.resolve();
  gates.nextAppendFailure = null;
  gates.fsOrder = [];
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

async function makeStore(
  onSavedLogBroken?: ConstructorParameters<typeof ThreadPersistenceStore>[0]['onSavedLogBroken'],
): Promise<ThreadPersistenceStore> {
  const primaryDir = mkdtempSync(join(tmpdir(), 'acp-persist-ordering-'));
  dirs.push(primaryDir);
  const store = new ThreadPersistenceStore({ primaryDir, log, onSavedLogBroken });
  await store.init();
  return store;
}

const info: ThreadInfo = {
  threadId: T1,
  agent: { id: 'a', name: 'A', source: 'custom' },
  title: 'T',
  status: 'exited',
  createdAt: 1,
  lastActivityAt: 2,
  modes: null,
  configOptions: null,
  lastSeq: -1,
  archived: true,
};

const meta: PersistedThreadMeta = {
  version: 1,
  info,
  sessionId: 'sess-1',
  cwd: '/tmp/x',
  agentRef: { source: 'custom', id: 'a' },
};

test('a meta write already in flight when delete starts lands before the files go, so the deleted thread stays gone', async () => {
  const renameGate = Promise.withResolvers<void>();
  gates.rename = renameGate.promise;
  const store = await makeStore();
  store.queueMetaWrite(T1, meta);
  await vi.waitFor(() => expect(existsSync(`${store.metaPath(T1)}.tmp`)).toBe(true));

  const deleting = store.delete(T1);
  renameGate.resolve();

  expect(await deleting).toBe('deleted');
  expect(gates.fsOrder).toEqual(['writing', 'renamed', 'removing', 'removing']);
  expect(existsSync(store.metaPath(T1))).toBe(false);
  expect(await store.scan()).toEqual([]);
});

test('delete cancels the writes queued before it, so none of them reaches the disk', async () => {
  const store = await makeStore();
  store.appendEvents(T1, [{ kind: 'user_message', content: 'm0', ts: 0 }]);
  store.queueMetaWrite(T1, meta);

  expect(await store.delete(T1)).toBe('deleted');

  expect(gates.fsOrder).toEqual(['removing', 'removing']);
  expect(await store.scan()).toEqual([]);
});

test('appends queued behind a failed one never land, even once the disk has room again', async () => {
  gates.nextAppendFailure = Object.assign(new Error('no space left on device'), {
    code: 'ENOSPC',
  });
  const broken: unknown[] = [];
  const store = await makeStore((threadId, failure) => broken.push({ threadId, failure }));

  store.appendEvents(T1, [{ kind: 'user_message', content: 'm0', ts: 0 }]);
  store.appendEvents(T1, [{ kind: 'user_message', content: 'm1', ts: 1 }]);
  await store.whenIdle(T1);

  expect(broken).toEqual([
    { threadId: T1, failure: { reason: 'disk-full', since: expect.any(Number) } },
  ]);
  expect(existsSync(store.eventsPath(T1))).toBe(false);
});
