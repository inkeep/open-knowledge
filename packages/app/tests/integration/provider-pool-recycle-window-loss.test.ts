import './idb-preload';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import {
  agentWriteMd,
  createInspectableServer,
  createPageRequest,
  createRestartableServer,
  type InspectableServer,
  pollUntil,
  type RestartableServer,
  seedPoolServerInstanceId,
  withServerRestart,
} from './test-harness';

const SEED = `# Seed

Adeline: 1652

## TODO

- item one
`;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
}, 30_000);

async function startServer(
  localBrainState: boolean,
): Promise<RestartableServer | InspectableServer> {
  if (!localBrainState) return createRestartableServer();
  return createInspectableServer();
}

async function seedDocument(
  server: RestartableServer | InspectableServer,
  documentPath: string,
): Promise<void> {
  if (!('localBrain' in server) || !server.localBrain) {
    writeFileSync(join(server.contentDir, documentPath), SEED, 'utf-8');
    return;
  }
  const response = await createPageRequest(server.port, { path: documentPath });
  expect(response.ok).toBe(true);
  await agentWriteMd(server.port, SEED, { documentPath, position: 'replace' });
}

describe('disconnect-recycle window vs local edit', () => {
  test.each([false, true])(
    'a WYSIWYG edit survives the recycle window, local-brain state root=%s',
    async (localBrainState) => {
      let server = await startServer(localBrainState);
      cleanups.push(() => server.shutdown());

      const documentPath = `recycle-window-${crypto.randomUUID()}.md`;
      const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`, {
        recycleDebounceMs: 250,
      });
      cleanups.push(() => pool.dispose());
      await seedPoolServerInstanceId(server, pool);

      await seedDocument(server, documentPath);
      pool.open(documentPath);
      pool.setActive(documentPath);
      await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 50);
      await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 10_000, 50);

      const firstProvider = pool.getActive()?.provider;
      if (!firstProvider) throw new Error('no active provider after seed');

      const MARKER = 'RW-LOCAL-EDIT-MARKER-c41d';
      const { epoch, recycled } = await withServerRestart(pool.session.websocket, async () => {
        server.killNetwork();
        await pollUntil(() => pool.getActive()?.syncState === 'disconnected', 5_000, 20);

        const doc = firstProvider.document;
        const epoch = doc.getMap('lifecycle').get(LINEAGE_EPOCH_KEY);
        expect(typeof epoch).toBe('string');
        const paragraph = new Y.XmlElement('paragraph');
        const xtext = new Y.XmlText();
        xtext.applyDelta([{ insert: MARKER }]);
        paragraph.insert(0, [xtext]);
        doc.getXmlFragment('default').push([paragraph]);
        expect(firstProvider.unsyncedChanges).toBeGreaterThan(0);

        await wait(700);
        const recycled = pool.getActive()?.provider !== firstProvider;

        server =
          'gracefulRestartOnSamePort' in server
            ? await server.gracefulRestartOnSamePort()
            : await server.killAndRestartOnSamePort({ downtimeMs: 300 });
        return { epoch, recycled };
      });
      await pollUntil(() => pool.getActive()?.provider.isSynced === true, 15_000, 50);
      await wait(1_000);

      const finalText =
        pool.getActive()?.provider.document.getXmlFragment('default').toString() ?? '';
      const finalSource = pool.getActive()?.provider.document.getText('source').toString() ?? '';

      console.info(
        JSON.stringify({
          event: 'recycle-window-loss-diagnostic',
          recycled,
          markerInFragment: finalText.includes(MARKER),
          markerInSource: finalSource.includes(MARKER),
        }),
      );

      const liveEpoch = pool
        .getActive()
        ?.provider.document.getMap('lifecycle')
        .get(LINEAGE_EPOCH_KEY);
      expect(liveEpoch).toBe(epoch);
      expect(finalText).toContain(MARKER);
      expect(finalSource).toContain(MARKER);
      expect(finalText.split(MARKER).length - 1).toBeLessThanOrEqual(1);
      expect(finalSource.split(MARKER).length - 1).toBeLessThanOrEqual(1);
    },
    40_000,
  );

  test.each([false, true])(
    'a source edit survives a server-identity change, local-brain state root=%s',
    async (localBrainState) => {
      let server = await startServer(localBrainState);
      cleanups.push(() => server.shutdown());

      const documentPath = `recycle-window-src-${crypto.randomUUID()}.md`;
      const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`, {
        recycleDebounceMs: 250,
      });
      cleanups.push(() => pool.dispose());
      await seedPoolServerInstanceId(server, pool);

      await seedDocument(server, documentPath);
      pool.open(documentPath);
      pool.setActive(documentPath);
      await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 50);
      await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 10_000, 50);

      const firstProvider = pool.getActive()?.provider;
      if (!firstProvider) throw new Error('no active provider after seed');

      const MARKER = 'RW-SOURCE-EDIT-MARKER-9a3b';
      const epoch = await withServerRestart(pool.session.websocket, async () => {
        server.killNetwork();
        await pollUntil(() => pool.getActive()?.syncState === 'disconnected', 5_000, 20);

        const ytext = firstProvider.document.getText('source');
        const epoch = firstProvider.document.getMap('lifecycle').get(LINEAGE_EPOCH_KEY);
        expect(typeof epoch).toBe('string');
        firstProvider.document.transact(() => {
          ytext.insert(ytext.length, `\n${MARKER}\n`);
        });
        expect(firstProvider.unsyncedChanges).toBeGreaterThan(0);

        await wait(700);

        server =
          'gracefulRestartOnSamePort' in server
            ? await server.gracefulRestartOnSamePort()
            : await server.killAndRestartOnSamePort({ downtimeMs: 300 });
        return epoch;
      });
      await pollUntil(() => pool.getActive()?.provider.isSynced === true, 15_000, 50);
      await wait(1_000);

      const finalSource = pool.getActive()?.provider.document.getText('source').toString() ?? '';
      const liveEpoch = pool
        .getActive()
        ?.provider.document.getMap('lifecycle')
        .get(LINEAGE_EPOCH_KEY);
      expect(liveEpoch).toBe(epoch);
      expect(finalSource.split(MARKER)).toHaveLength(2);
    },
    40_000,
  );

  test('a dirty entry is not recycled when the debounce window elapses offline', async () => {
    const server = await createRestartableServer();
    cleanups.push(() => server.shutdown());

    const documentPath = `recycle-window-dirty-${crypto.randomUUID()}.md`;
    const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`, {
      recycleDebounceMs: 250,
    });
    cleanups.push(() => pool.dispose());
    await seedPoolServerInstanceId(server, pool);

    writeFileSync(join(server.contentDir, documentPath), SEED, 'utf-8');
    pool.open(documentPath);
    pool.setActive(documentPath);
    await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 50);
    await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 10_000, 50);

    const firstProvider = pool.getActive()?.provider;
    if (!firstProvider) throw new Error('no active provider after seed');

    server.killNetwork();
    await pollUntil(() => pool.getActive()?.syncState === 'disconnected', 5_000, 20);

    const MARKER = 'RW-DIRTY-EDIT-MARKER-77e2';
    const doc = firstProvider.document;
    const paragraph = new Y.XmlElement('paragraph');
    const xtext = new Y.XmlText();
    xtext.applyDelta([{ insert: MARKER }]);
    paragraph.insert(0, [xtext]);
    doc.getXmlFragment('default').push([paragraph]);
    expect(firstProvider.unsyncedChanges).toBeGreaterThan(0);

    await wait(700);

    expect(pool.getActive()?.provider).toBe(firstProvider);
    expect(firstProvider.document.getXmlFragment('default').toString().includes(MARKER)).toBe(true);
  }, 40_000);

  test('a clean content-bearing entry is preserved across the debounce window', async () => {
    const server = await createRestartableServer();
    cleanups.push(() => server.shutdown());

    const documentPath = `recycle-window-clean-${crypto.randomUUID()}.md`;
    const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`, {
      recycleDebounceMs: 250,
    });
    cleanups.push(() => pool.dispose());
    await seedPoolServerInstanceId(server, pool);

    writeFileSync(join(server.contentDir, documentPath), SEED, 'utf-8');
    pool.open(documentPath);
    pool.setActive(documentPath);
    await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 50);
    await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 10_000, 50);

    const firstProvider = pool.getActive()?.provider;
    if (!firstProvider) throw new Error('no active provider after seed');

    server.killNetwork();
    await pollUntil(() => pool.getActive()?.syncState === 'disconnected', 5_000, 20);

    expect(pool.getActive()?.pendingRecycleTimer ?? null).toBeNull();

    await wait(600);
    expect(pool.getActive()?.provider).toBe(firstProvider);
    expect(firstProvider.document.getText('source').toString()).toContain('Adeline: 1652');

    const reopened = pool.open(documentPath);
    expect(reopened?.provider).toBe(firstProvider);
    expect(firstProvider.document.getText('source').toString()).toContain('Adeline: 1652');
  }, 40_000);
});
