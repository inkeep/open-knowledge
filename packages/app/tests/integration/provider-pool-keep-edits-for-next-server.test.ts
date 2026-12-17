import './idb-preload';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { UNKNOWN_BRANCH_SENTINEL } from '../../src/editor/client-persistence';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { readRecoveredEdits } from '../../src/editor/recovered-edits';
import { readReplayOutboxEntry } from '../../src/editor/replay-outbox';
import { localBrainScope } from '../../src/editor/stored-names.test-helper';
import { CollaborationLifecycle } from '../../src/lib/collaboration-lifecycle';
import { CollaborationSession } from '../../src/lib/collaboration-session';
import {
  createInspectableServer,
  createRestartableServer,
  pollUntil,
  type RestartableServer,
  readTestDoc,
  seedPoolServerInstanceId,
  testTimeoutForPhases,
} from './test-harness';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
}, 30_000);

const SEED_MD = '# Kept Doc\n\nBase paragraph.\n';

function occurrences(text: string, marker: string): number {
  return text.split(marker).length - 1;
}

async function poolOn(server: RestartableServer, documentPath: string): Promise<ProviderPool> {
  const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`);
  cleanups.push(() => pool.dispose());
  await seedPoolServerInstanceId(server, pool);
  pool.open(documentPath);
  pool.setActive(documentPath);
  await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 50, 'pool synced');
  await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 10_000, 50);
  return pool;
}

function typeParagraph(pool: ProviderPool, marker: string): void {
  const provider = pool.getActive()?.provider;
  if (provider === undefined) throw new Error('the pool shows no document');
  const paragraph = new Y.XmlElement('paragraph');
  const text = new Y.XmlText();
  text.applyDelta([{ insert: marker }]);
  paragraph.insert(0, [text]);
  provider.document.getXmlFragment('default').push([paragraph]);
  expect(provider.unsyncedChanges).toBeGreaterThan(0);
}

async function serverGoesAway(server: RestartableServer, pools: readonly ProviderPool[]) {
  server.killNetwork();
  await server.exited;
  await pollUntil(
    () => pools.every((pool) => pool.getActive()?.syncState === 'disconnected'),
    5_000,
    25,
    'every pool saw its server go away',
  );
}

async function expectMarkerOnce(
  server: RestartableServer,
  pool: ProviderPool,
  documentPath: string,
  marker: string,
) {
  const live = () => pool.getActive()?.provider.document.getText('source').toString() ?? '';
  await pollUntil(() => occurrences(live(), marker) === 1, 10_000, 25, `${marker} in the document`);
  await pollUntil(
    () => occurrences(readTestDoc(server.contentDir, documentPath), marker) === 1,
    10_000,
    25,
    `${marker} on disk`,
  );
}

describe('unsent typing kept for the next server of the same brain', () => {
  test(
    'keeps a source insertion and a visual deletion when restart replay is too large',
    async () => {
      let server = await createInspectableServer();
      cleanups.push(() => server.shutdown());
      const documentPath = 'mixed-restart-edits.md';
      const initialMarkdown = 'Keep this paragraph.\n\nDelete this paragraph.\n';
      writeFileSync(join(server.contentDir, documentPath), initialMarkdown, 'utf8');

      const storageScope = localBrainScope(randomUUID());
      const recoveryScope = { namespace: null, storageScope };
      const url = `ws://127.0.0.1:${server.port}/collab`;
      const session = new CollaborationSession(url, new CollaborationLifecycle(), {
        websocket: { WebSocketPolyfill: WebSocket },
      });
      const pool = new ProviderPool(3, url, { session, storageScope });
      let sawConnectionLoss = false;
      const stopHolding = session.holdOnLoss(() => {
        sawConnectionLoss = true;
      });
      cleanups.push(() => {
        stopHolding();
        pool.dispose();
        session.dispose();
      });

      const firstInstance = await seedPoolServerInstanceId(server, pool);
      const entry = pool.open(documentPath);
      if (entry?.kind !== 'active') throw new Error('Expected the page to open');
      pool.setActive(documentPath);
      const doc = entry.provider.document;
      const source = doc.getText('source');
      const visual = doc.getXmlFragment('default');
      await pollUntil(
        () => entry.hasSynced && source.toString() === initialMarkdown && visual.length === 2,
        10_000,
        50,
        'the initial page in both editor roots',
      );
      expect(await readRecoveredEdits(recoveryScope)).toEqual([]);

      server.killNetwork();
      await pollUntil(
        () => sawConnectionLoss && entry.syncState === 'disconnected',
        10_000,
        50,
        'the lost connection held for restart recovery',
      );
      const replayByteLimit = 1024 * 1024;
      const insertion = `\n${'x'.repeat(replayByteLimit + 1)}\nSource insert.\n`;
      source.insert(source.length, insertion);
      visual.delete(1, 1);
      expect(Y.encodeStateAsUpdate(doc).byteLength).toBeGreaterThan(replayByteLimit);
      expect(pool.documentPathsWithPendingEdits()).toContain(documentPath);
      const branch = entry.persistenceBranch;

      server = await server.gracefulRestartOnSamePort();
      expect(await seedPoolServerInstanceId(server, pool)).not.toBe(firstInstance);
      await pool.awaitMismatchSettled();

      expect(await readReplayOutboxEntry({ storageScope, branch, documentPath })).toBeNull();
      const copies = (await readRecoveredEdits(recoveryScope)).filter(
        (edit) => edit.documentPath === documentPath && edit.branch === branch,
      );
      expect(
        copies.some((copy) => copy.markdown === initialMarkdown + insertion),
        'the source insertion is recoverable',
      ).toBe(true);
      expect(
        copies.some((copy) => copy.markdown === 'Keep this paragraph.\n'),
        'the visual deletion is recoverable',
      ).toBe(true);
      expect(copies, 'one copy for each editor form').toHaveLength(2);
    },
    testTimeoutForPhases(10_000, 10_000, 2_500),
  );

  test('typing made while the server was gone reaches the server that answers at another address, once', async () => {
    let server = await createRestartableServer({ keepContentDir: true });
    cleanups.push(() => server.shutdown());
    const documentPath = 'kept-doc.md';
    writeFileSync(join(server.contentDir, documentPath), SEED_MD, 'utf-8');
    const before = await poolOn(server, documentPath);
    const firstPort = server.port;

    await serverGoesAway(server, [before]);
    typeParagraph(before, 'KEPT-ACROSS-ADDRESS-4f1c');
    await before.keepUnsentEditsForNextServer();
    before.dispose();

    server = await server.killAndRestartOnAnotherPort({ downtimeMs: 200 });
    cleanups.push(() => server.shutdown());
    expect(server.port).not.toBe(firstPort);
    const after = await poolOn(server, documentPath);

    await expectMarkerOnce(server, after, documentPath, 'KEPT-ACROSS-ADDRESS-4f1c');
    expect(
      await readReplayOutboxEntry({
        branch: UNKNOWN_BRANCH_SENTINEL,
        documentPath,
        storageScope: localBrainScope(),
      }),
    ).toBeNull();
    expect(occurrences(readTestDoc(server.contentDir, documentPath), '# Kept Doc')).toBe(1);
  }, 70_000);

  test('two windows that both typed into one document during the outage both keep their typing, once, whichever new window syncs first', async () => {
    let server = await createRestartableServer({ keepContentDir: true });
    cleanups.push(() => server.shutdown());
    const documentPath = 'shared-doc.md';
    writeFileSync(join(server.contentDir, documentPath), SEED_MD, 'utf-8');
    const first = await poolOn(server, documentPath);
    const second = await poolOn(server, documentPath);

    await serverGoesAway(server, [first, second]);
    typeParagraph(first, 'FIRST-WINDOW-TYPED-8a20');
    typeParagraph(second, 'SECOND-WINDOW-TYPED-3d97');
    await first.keepUnsentEditsForNextServer();
    await second.keepUnsentEditsForNextServer();
    first.dispose();
    second.dispose();

    server = await server.killAndRestartOnAnotherPort({ downtimeMs: 200 });
    cleanups.push(() => server.shutdown());
    const [firstAgain, secondAgain] = await Promise.all([
      poolOn(server, documentPath),
      poolOn(server, documentPath),
    ]);

    for (const pool of [firstAgain, secondAgain]) {
      await expectMarkerOnce(server, pool, documentPath, 'FIRST-WINDOW-TYPED-8a20');
      await expectMarkerOnce(server, pool, documentPath, 'SECOND-WINDOW-TYPED-3d97');
    }
    expect(
      await readReplayOutboxEntry({
        branch: UNKNOWN_BRANCH_SENTINEL,
        documentPath,
        storageScope: localBrainScope(),
      }),
    ).toBeNull();
  }, 90_000);
});
