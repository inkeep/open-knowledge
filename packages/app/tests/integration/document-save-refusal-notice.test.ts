import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { forceUnloadCurrentDocument } from '../../../server/src/forced-unload.ts';
import {
  dismissAllDocumentSaveNotices,
  docSavesRefused,
} from '../../src/editor/document-save-notices';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import {
  CLIENT_FORCED_CLOSE_REASON,
  createInspectableServer,
  type InspectableServer,
  pollDiskContentStable,
  pollUntil,
  seedPoolServerInstanceId,
} from './test-harness';

const DOC = 'test-doc';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  dismissAllDocumentSaveNotices();
  vi.clearAllMocks();
});

type BrainDb = NonNullable<InspectableServer['localBrain']>['project']['db'];
type Transaction = Parameters<Parameters<BrainDb['transaction']>[0]>[0];

function fullDiskOnAppend(server: InspectableServer): { full: boolean } {
  const db = server.localBrain?.project.db;
  if (db === undefined) throw new Error('The store-backed rig exposes no project database');
  const disk = { full: false };
  const transaction = db.transaction.bind(db);
  const spy = vi.spyOn(db, 'transaction').mockImplementation(((
    fn: (tx: Transaction) => unknown,
    options?: Parameters<BrainDb['transaction']>[1],
  ) =>
    transaction(
      (tx) =>
        fn(
          new Proxy(tx, {
            get(target, property) {
              if (property === 'query' && disk.full)
                return (text: string, params?: readonly unknown[]) => {
                  if (text.startsWith('INSERT INTO doc_updates'))
                    throw Object.assign(new Error('database or disk is full'), {
                      code: 'SQLITE_FULL',
                    });
                  return target.query(text, params);
                };
              const value = Reflect.get(target, property, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          }),
        ) as never,
      options,
    )) as BrainDb['transaction']);
  cleanups.push(() => spy.mockRestore());
  return disk;
}

function refusalShown(): boolean {
  return docSavesRefused() === DOC;
}

function refusalDismissed(): boolean {
  return docSavesRefused() === null;
}

async function openEditor(server: InspectableServer): Promise<ProviderPool> {
  const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`);
  cleanups.push(() => pool.dispose());
  await seedPoolServerInstanceId(server, pool);
  pool.open(DOC);
  pool.setActive(DOC);
  await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 50);
  return pool;
}

function type(pool: ProviderPool, text: string): void {
  const provider = pool.getActive()?.provider;
  if (provider === undefined) throw new Error('The editor has no active provider');
  provider.document.getText('source').insert(0, text);
}

async function writeOnServer(server: InspectableServer, text: string): Promise<void> {
  const direct = await server.hocuspocus.openDirectConnection(DOC);
  await direct.transact((document) => {
    document.getText('source').insert(0, text);
  });
  await direct.disconnect({ unloadImmediately: false });
}

async function savedToDisk(
  server: InspectableServer,
  text: string,
  timeoutMs = 10_000,
): Promise<string> {
  return pollDiskContentStable(
    join(server.contentDir, `${DOC}.md`),
    (content) => content.includes(text),
    { timeoutMs, settleMs: 300 },
  );
}

function copiesOf(content: string, text: string): number {
  return content.split(text).length - 1;
}

function recordServerCloseReasons(pool: ProviderPool): string[] {
  const reasons: string[] = [];
  pool.getActive()?.provider.on('close', ({ event }: { event?: { reason?: string } }) => {
    if (event?.reason && event.reason !== CLIENT_FORCED_CLOSE_REASON) {
      reasons.push(event.reason);
    }
  });
  return reasons;
}

describe('a page a full disk stops saving', () => {
  test('tells the open editor when its own typing is refused, and clears once the edit lands', async () => {
    const server = await createInspectableServer();
    cleanups.push(() => server.shutdown());
    const disk = fullDiskOnAppend(server);
    const pool = await openEditor(server);
    const closeReasons = recordServerCloseReasons(pool);

    disk.full = true;
    type(pool, 'Typed while the disk is full. ');
    await pollUntil(refusalShown, 10_000, 50);
    await pollUntil(() => closeReasons.length > 0, 10_000, 50);
    expect(new Set(closeReasons)).toEqual(new Set(['saves-refused-storage-full']));
    expect(refusalDismissed()).toBe(false);

    disk.full = false;
    await pollUntil(refusalDismissed, 15_000, 50);
    await savedToDisk(server, 'Typed while the disk is full.');
  });

  test('tells the open editor when a halted save is refused, and clears after a restart lands it', async () => {
    let server = await createInspectableServer();
    cleanups.push(() => server.shutdown());
    const disk = fullDiskOnAppend(server);
    const pool = await openEditor(server);

    disk.full = true;
    await writeOnServer(server, 'Held by a full disk. ');
    await pollUntil(refusalShown, 10_000, 50);

    type(pool, 'Typed while saves are refused. ');
    await pollUntil(
      () =>
        pool
          .getActive()
          ?.provider.document.getText('source')
          .toString()
          .includes('Held by a full disk.') ?? false,
      10_000,
      50,
    );
    expect(refusalDismissed()).toBe(false);

    server = await server.gracefulRestartOnSamePort();
    await seedPoolServerInstanceId(server, pool);
    expect(refusalDismissed()).toBe(true);

    await savedToDisk(server, 'Held by a full disk.');
    await savedToDisk(server, 'Typed while saves are refused.');
    type(pool, 'Typed after the restart. ');
    await savedToDisk(server, 'Typed after the restart.');
    expect(refusalShown()).toBe(false);
  });

  test('clears a halted save without a restart once the disk has room, and saves what was typed meanwhile', async () => {
    const server = await createInspectableServer();
    cleanups.push(() => server.shutdown());
    const disk = fullDiskOnAppend(server);
    const pool = await openEditor(server);
    const closeReasons = recordServerCloseReasons(pool);

    disk.full = true;
    await writeOnServer(server, 'Held by a full disk. ');
    await pollUntil(refusalShown, 10_000, 50);
    for (const word of ['Typed ', 'while ', 'the ', 'save ', 'is ', 'held. ']) {
      type(pool, word);
      await wait(100);
    }
    await pollUntil(() => closeReasons.length > 0, 10_000, 50);
    expect(refusalDismissed()).toBe(false);

    disk.full = false;
    await pollUntil(refusalDismissed, 60_000, 50);
    await savedToDisk(server, 'Held by a full disk.');
    const onDisk = await savedToDisk(server, 'held. is save the while Typed', 60_000);
    const inEditor = pool.getActive()?.provider.document.getText('source').toString() ?? '';
    for (const content of [onDisk, inEditor]) {
      expect(copiesOf(content, 'Held by a full disk.')).toBe(1);
      expect(copiesOf(content, 'held. is save the while Typed')).toBe(1);
    }
    expect(new Set(closeReasons)).toEqual(new Set(['saves-refused-storage-full']));
  }, 120_000);

  test('keeps what the server wrote while the disk was full when the page closes before the disk has room', async () => {
    const server = await createInspectableServer();
    cleanups.push(() => server.shutdown());
    const disk = fullDiskOnAppend(server);

    disk.full = true;
    const direct = await server.hocuspocus.openDirectConnection(DOC);
    await direct.transact((document) => {
      document.getText('source').insert(0, 'Held by a full disk. ');
    });
    await direct.transact((document) => {
      document.getText('source').insert(0, 'Turned away by a full disk. ');
    });
    await direct.disconnect();

    disk.full = false;
    const onDisk = await savedToDisk(server, 'Turned away by a full disk.', 30_000);
    expect(copiesOf(onDisk, 'Held by a full disk.')).toBe(1);
    expect(copiesOf(onDisk, 'Turned away by a full disk.')).toBe(1);
  }, 60_000);

  test('still unloads a page a rename or delete closes while the disk is full', async () => {
    const server = await createInspectableServer();
    cleanups.push(() => server.shutdown());
    const disk = fullDiskOnAppend(server);

    disk.full = true;
    const direct = await server.hocuspocus.openDirectConnection(DOC);
    await direct.transact((document) => {
      document.getText('source').insert(0, 'Held by a full disk. ');
    });
    await direct.transact((document) => {
      document.getText('source').insert(0, 'Turned away by a full disk. ');
    });
    await direct.disconnect();
    const resident = server.hocuspocus.documents.get(DOC);
    if (resident === undefined) throw new Error('The page unloaded before the disk had room');

    await forceUnloadCurrentDocument(server.hocuspocus, resident);
    expect(server.hocuspocus.documents.get(DOC)).toBeUndefined();
  }, 60_000);

  test('still unloads a page the disk is holding when the brain shuts down', async () => {
    const server = await createInspectableServer();
    let running = true;
    cleanups.push(() => (running ? server.shutdown() : undefined));
    const disk = fullDiskOnAppend(server);

    disk.full = true;
    const direct = await server.hocuspocus.openDirectConnection(DOC);
    await direct.transact((document) => {
      document.getText('source').insert(0, 'Held by a full disk. ');
    });
    await direct.transact((document) => {
      document.getText('source').insert(0, 'Turned away by a full disk. ');
    });
    await direct.disconnect();
    expect(server.hocuspocus.documents.get(DOC)).toBeDefined();

    running = false;
    await server.shutdown();
    expect(server.hocuspocus.documents.get(DOC)).toBeUndefined();
  }, 60_000);
});
