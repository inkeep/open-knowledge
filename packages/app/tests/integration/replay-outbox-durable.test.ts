import './idb-preload';
import { writeFileSync } from 'node:fs';
import { type AddressInfo, createServer, connect as dialTcp, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { readRecoveredEdits } from '../../src/editor/recovered-edits';
import { readReplayOutboxEntry } from '../../src/editor/replay-outbox';
import { localBrainScope, TEST_LOCAL_BRAIN_ID } from '../../src/editor/stored-names.test-helper';
import {
  createRestartableServer,
  pollUntil,
  readTestDoc,
  seedPoolServerInstanceId,
  withServerRestart,
} from './test-harness';

const SEED_MD = `# Durable Doc

Base paragraph.
`;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
}, 30_000);

function coversStateVector(doc: Y.Doc, vector: Uint8Array): boolean {
  const live = Y.decodeStateVector(Y.encodeStateVector(doc));
  for (const [client, clock] of Y.decodeStateVector(vector)) {
    if ((live.get(client) ?? 0) < clock) return false;
  }
  return true;
}

async function openPoolGate(target: () => number) {
  let open = true;
  const sockets = new Set<Socket>();
  const gate = createServer((downstream) => {
    sockets.add(downstream);
    downstream.on('close', () => sockets.delete(downstream));
    if (!open) {
      downstream.destroy();
      return;
    }
    const upstream = dialTcp(target(), '127.0.0.1');
    sockets.add(upstream);
    upstream.on('close', () => sockets.delete(upstream));
    downstream.pipe(upstream);
    upstream.pipe(downstream);
    downstream.on('error', () => upstream.destroy());
    upstream.on('error', () => downstream.destroy());
    downstream.on('close', () => upstream.destroy());
    upstream.on('close', () => downstream.destroy());
  });
  await new Promise<void>((resolve) => gate.listen(0, '127.0.0.1', resolve));
  return {
    port: (gate.address() as AddressInfo).port,
    setOpen(next: boolean) {
      open = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        gate.close(() => resolve());
      }),
  };
}

async function serverCoversStateVector(
  port: number,
  documentPath: string,
  vector: Uint8Array,
): Promise<boolean> {
  const probe = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `ws://127.0.0.1:${port}/collab`,
    name: documentPath,
    document: probe,
  });
  try {
    await pollUntil(
      () => provider.isSynced,
      5_000,
      20,
      'the probe syncs with the restarted server',
    );
    return coversStateVector(probe, vector);
  } finally {
    provider.destroy();
    probe.destroy();
  }
}

function occurrences(text: string, marker: string): number {
  return text.split(marker).length - 1;
}

async function pollMarkerOnce(
  read: () => string,
  marker: string,
  timeoutMs: number,
  what: string,
): Promise<void> {
  let last = '';
  let readError: unknown;
  try {
    await pollUntil(
      () => {
        try {
          last = read();
        } catch (error) {
          readError = error;
          throw error;
        }
        return occurrences(last, marker) === 1;
      },
      timeoutMs,
      20,
      what,
    );
  } catch (error) {
    if (error === readError) throw error;
    const seen = last === '' ? 'nothing to read' : `the marker ${occurrences(last, marker)} times`;
    throw new Error(`${(error as Error).message}; last read saw ${seen}`, { cause: error });
  }
}

async function outboxDbsForDoc(documentPath: string): Promise<string[]> {
  const dbs = await indexedDB.databases();
  return dbs
    .map((d) => d.name)
    .filter((n): n is string => typeof n === 'string')
    .filter(
      (n) =>
        n.startsWith(`ok@local/${TEST_LOCAL_BRAIN_ID}:replay-outbox-v1:`) &&
        n.endsWith(`:${encodeURIComponent(documentPath)}`),
    );
}

describe('durable replay outbox across server-instance-mismatch', () => {
  test('unsynced edit survives the same-tab recycle and its durable outbox is written then consumed', async () => {
    let server = await createRestartableServer();
    cleanups.push(() => server.shutdown());

    const gate = await openPoolGate(() => server.port);
    cleanups.push(() => gate.close());
    const pool = new ProviderPool(3, `ws://127.0.0.1:${gate.port}/collab`);
    cleanups.push(() => pool.dispose());
    await seedPoolServerInstanceId(server, pool);

    const documentPath = 'durable-doc.md';
    writeFileSync(join(server.contentDir, documentPath), SEED_MD, 'utf-8');
    pool.open(documentPath);
    pool.setActive(documentPath);
    await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 50);
    await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 10_000, 50);
    await wait(150);

    const marker = 'DURABLE-OUTBOX-MARKER-7b21';
    const firstProvider = pool.getActive()?.provider;
    if (!firstProvider) throw new Error('expected active provider');
    const syncedVector = Y.encodeStateVector(firstProvider.document);
    const lineageContinues = await withServerRestart(pool.session.websocket, async () => {
      server.killNetwork();
      expect(await server.exited).toEqual({ code: null, signal: 'SIGKILL' });
      await pollUntil(() => pool.getActive()?.syncState === 'disconnected', 5_000, 25);
      const paragraph = new Y.XmlElement('paragraph');
      const xmlText = new Y.XmlText();
      xmlText.applyDelta([{ insert: marker }]);
      paragraph.insert(0, [xmlText]);
      firstProvider.document.getXmlFragment('default').push([paragraph]);

      expect(firstProvider.unsyncedChanges).toBeGreaterThan(0);

      gate.setOpen(false);
      server = await server.killAndRestartOnSamePort({ downtimeMs: 400 });
      cleanups.unshift(() => server.shutdown());
      const lineageContinues = await serverCoversStateVector(
        server.port,
        documentPath,
        syncedVector,
      );
      expect(lineageContinues, 'the store-backed host reloads the stored CRDT state').toBe(true);
      gate.setOpen(true);
      return lineageContinues;
    });
    await pollUntil(
      () => pool.getActive()?.provider.isSynced === true,
      15_000,
      50,
      'the pool resyncs through the reopened gate',
    );

    const live = pool.getActive()?.provider.document;
    if (!live) throw new Error('expected active provider after restart');
    const liveSource = () => live.getText('source').toString();
    const copies = async () =>
      (await readRecoveredEdits({ namespace: null, storageScope: localBrainScope() })).filter(
        (edit) => edit.documentPath === documentPath,
      );
    if (lineageContinues) {
      await pollMarkerOnce(liveSource, marker, 5_000, 'the replayed edit in the live source');
      expect(occurrences(liveSource(), marker)).toBe(1);
      for (const copy of await copies()) {
        expect(copy.reason).toBe('merge-unavailable');
        expect(occurrences(copy.markdown, marker)).toBe(1);
      }
      expect((await copies()).length).toBeLessThanOrEqual(1);
    } else {
      await pollUntil(async () => (await copies()).length > 0, 5_000, 20);
      const saved = await copies();
      expect(saved).toHaveLength(1);
      expect(saved[0]?.markdown.split(marker)).toHaveLength(2);
      expect(liveSource()).not.toContain(marker);
    }

    const outboxDbs = await outboxDbsForDoc(documentPath);
    expect(outboxDbs.length).toBeGreaterThanOrEqual(1);
    for (const dbName of outboxDbs) {
      const withoutDoc = dbName.slice(0, -(encodeURIComponent(documentPath).length + 1));
      const branch = decodeURIComponent(
        withoutDoc.slice(`ok@local/${TEST_LOCAL_BRAIN_ID}:replay-outbox-v1:`.length),
      );
      expect(branch).not.toContain(':');
      expect(
        await readReplayOutboxEntry({ branch, documentPath, storageScope: localBrainScope() }),
      ).toBeNull();
    }

    const onDisk = () => readTestDoc(server.contentDir, documentPath);
    if (lineageContinues) {
      await pollMarkerOnce(onDisk, marker, 5_000, 'the replayed edit on disk');
      expect(occurrences(onDisk(), marker)).toBe(1);
    } else {
      expect(onDisk()).not.toContain(marker);
    }
    expect((onDisk().match(/# Durable Doc/g) ?? []).length).toBe(1);
  }, 70_000);
});
