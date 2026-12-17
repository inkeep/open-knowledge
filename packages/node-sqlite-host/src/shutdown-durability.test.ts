import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { getLogger, setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/storage-runtime';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  applyLocalBrainMigrations,
  createBrainStorageProviders,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { composeNodeBrain } from './boot.ts';
import { listenNodeBrain } from './listener.ts';
import { nativeBindingFor } from './native-binding.ts';
import { localTokenResolver } from './token-resolver.ts';

const brainId = '42345678-1234-4234-8234-123456789012';
const principalResolver = localTokenResolver('local-secret', 'local-user');
const RESIDUAL_ACTOR = 'openknowledge-service';
const HOST_SHUTDOWN_MS = 2_500;
const RUNTIME_SHUTDOWN_MS = (HOST_SHUTDOWN_MS * 4) / 5;
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

type BrainDb = ReturnType<typeof openNodeSqliteDb>;
class HeldTransaction extends Error {
  constructor() {
    super('held residual transaction');
  }
}

function withHeldWrites(inner: BrainDb) {
  let holding = false;
  const held = { residual: 0 };
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const isHeld = (params: readonly unknown[] | undefined): boolean =>
    holding && params?.includes(RESIDUAL_ACTOR) === true;
  const transaction: BrainDb['transaction'] = async (fn, options) => {
    for (;;) {
      try {
        return await inner.transaction(
          (tx) =>
            fn({
              query: (text, params) => {
                if (isHeld(params)) throw new HeldTransaction();
                return tx.query(text, params);
              },
              wrote: (entity) => tx.wrote(entity),
              nested: (body) => tx.nested(body),
            }),
          options,
        );
      } catch (error) {
        if (!(error instanceof HeldTransaction)) throw error;
        held.residual += 1;
        await released;
        await sleep(25);
      }
    }
  };
  const db = new Proxy(inner, {
    get(target, property) {
      if (property === 'transaction') return transaction;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    db,
    held,
    hold() {
      holding = true;
    },
    release() {
      holding = false;
      release();
    },
  };
}

async function open(path: string, wrap: (db: BrainDb) => BrainDb = (db) => db) {
  const raw = openNodeSqliteDb(path, { nativeBinding: nativeBindingFor({}) });
  await applyLocalBrainMigrations(raw);
  const db = wrap(raw);
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  const brain = await composeNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    db,
    storage,
    brainId,
    serverInstanceId: randomUUID(),
    principalResolver,
    shutdownTimeoutMs: HOST_SHUTDOWN_MS,
    onClosed: () => raw.close(),
  });
  const host = await listenNodeBrain(brain, 0, HOST_SHUTDOWN_MS);
  return {
    url: host.url,
    async close() {
      await host.close();
      await brain.close();
    },
  };
}

function connect(url: string, documentPath: string) {
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: `${url.replace('http:', 'ws:')}/collab`,
    name: documentPath,
    document,
    token: JSON.stringify({ credential: 'local-secret', clientConnectionType: 'browser' }),
  });
  return {
    document,
    provider,
    close() {
      provider.destroy();
      document.destroy();
    },
  };
}

test('an acknowledged editor edit survives a close and reopen while its residual is held past the runtime budget', async () => {
  const lost: string[] = [];
  const recordLoss = (data: unknown, message: string) => {
    if (/^cloud append .*(lost on exit|exceeded its bound)/.test(String(message)))
      lost.push(`${message} ${JSON.stringify(data)}`);
  };
  const runtimeLoggers = setRuntimeLoggerFactory((name) => ({
    error: recordLoss,
    warn: recordLoss,
    info: (data, message) => runtimeLoggers(name).info(data, message),
    debug: (data, message) => runtimeLoggers(name).debug(data, message),
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
  getLogger('loss-signal-control').error({}, 'cloud append control exceeded its bound');
  expect(lost).toEqual(['cloud append control exceeded its bound {}']);
  lost.length = 0;
  const directory = await mkdtemp(join(tmpdir(), 'project-shutdown-durability-'));
  directories.push(directory);
  const path = join(directory, 'project.sqlite');
  let writes: ReturnType<typeof withHeldWrites> | undefined;
  const first = await open(path, (db) => {
    writes = withHeldWrites(db);
    return writes.db;
  });
  if (writes === undefined) throw new Error('the held-write database was not installed');
  const held = writes;

  const created = await fetch(`${first.url}/v1/brains/local/documents`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      authorization: 'Bearer local-secret',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ path: 'notes/residual.md', content: '' }),
  });
  expect(created.status, await created.text()).toBe(201);
  held.hold();

  const editor = connect(first.url, 'notes/residual.md');
  await expect.poll(() => editor.provider.isSynced, { timeout: 10_000 }).toBe(true);
  editor.document.getText('source').insert(0, '# Kept\n\nan acknowledged body\n');
  await expect.poll(() => editor.provider.unsyncedChanges, { timeout: 10_000 }).toBe(0);
  await expect.poll(() => held.held.residual, { timeout: 10_000 }).toBeGreaterThan(0);

  const closing = first.close();
  await sleep(RUNTIME_SHUTDOWN_MS + 100);
  held.release();
  await closing;
  editor.close();

  const second = await open(path);
  try {
    const reader = connect(second.url, 'notes/residual.md');
    try {
      await expect.poll(() => reader.provider.isSynced, { timeout: 10_000 }).toBe(true);
      expect(reader.document.getText('source').toString()).toBe('# Kept\n\nan acknowledged body\n');
      expect(reader.document.getXmlFragment('default').toString()).toContain(
        'an acknowledged body',
      );
    } finally {
      reader.close();
    }
  } finally {
    await second.close();
  }
  expect(lost).toEqual([]);
}, 60_000);
