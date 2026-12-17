import './idb-preload';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { getMetrics, resetMetrics } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { getCollaborationLifecycle } from '../../src/lib/collaboration-lifecycle';
import { CollaborationSession } from '../../src/lib/collaboration-session';
import { isDocumentListed } from '../brain-listing.test-helper';
import {
  agentWriteMd,
  createInspectableServer,
  createPageRequest,
  createTestServer,
  deletePageRequest,
  type InspectableServer,
  pollUntil,
  seedPoolServerInstanceId,
  type TestServer,
  wait,
  waitForSync,
} from './test-harness';

const REPLACED = `# Launch tracker

Shared row SHARED-ROW-ALPHA.

Row that only the replaced document has: REPLACED-DOCUMENT-ONLY.
`;

const SUCCESSOR = `# Launch tracker

Shared row SHARED-ROW-ALPHA.

Row that only the new document has: NEW-DOCUMENT-ONLY.
`;

const STALE_TAB_EDIT = 'STALE-TAB-OFFLINE-EDIT-5e1c';
const SAME_DOC_EDIT = 'SAME-DOCUMENT-OFFLINE-EDIT-8b07';

const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  resetMetrics();
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
}, 60_000);

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

async function startLocalBrainServer(): Promise<InspectableServer> {
  const server = await createInspectableServer();
  cleanups.push(() => server.shutdown());
  return server;
}

async function startFileServer(): Promise<TestServer> {
  const server = await createTestServer();
  cleanups.push(() => server.cleanup());
  return server;
}

async function seedThroughBrain(server: InspectableServer, documentPath: string): Promise<void> {
  expect((await createPageRequest(server.port, { path: documentPath })).status).toBe(201);
  await agentWriteMd(server.port, REPLACED, { documentPath, position: 'replace' });
  const filePath = join(server.contentDir, documentPath);
  await pollUntil(
    () =>
      existsSync(filePath) && readFileSync(filePath, 'utf-8').includes('REPLACED-DOCUMENT-ONLY'),
    15_000,
    50,
    'the seeded document to reach disk',
  );
}

async function seedOnDisk(server: TestServer, documentPath: string): Promise<void> {
  writeFileSync(join(server.contentDir, documentPath), REPLACED, 'utf-8');
  await pollUntil(
    () => isDocumentListed(server.port, documentPath),
    20_000,
    50,
    'the seeded document',
  );
}

interface OfflineTab {
  pool: ProviderPool;
  session: CollaborationSession;
  provider: HocuspocusProvider;
  epoch: string;
  reconnect: () => void;
}

async function openTabThenGoOffline(port: number, documentPath: string): Promise<OfflineTab> {
  const url = `ws://127.0.0.1:${port}/collab`;
  const session = new CollaborationSession(url, getCollaborationLifecycle());
  const pool = new ProviderPool(3, url, { session });
  cleanups.push(() => {
    pool.dispose();
    session.dispose();
  });
  await seedPoolServerInstanceId({ port }, pool);
  pool.open(documentPath);
  pool.setActive(documentPath);
  await pollUntil(() => pool.getActive()?.provider.isSynced === true, 15_000, 50);
  await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 15_000, 50);
  const provider = pool.getActive()?.provider;
  if (!provider) throw new Error('the tab has no provider after its first sync');
  const epoch = provider.document.getMap('lifecycle').get(LINEAGE_EPOCH_KEY);
  if (typeof epoch !== 'string') throw new Error('the tab synced without a lineage epoch');
  session.websocket.disconnect();
  await pollUntil(() => pool.getActive()?.syncState === 'disconnected', 5_000, 20);
  return { pool, session, provider, epoch, reconnect: () => void session.websocket.connect() };
}

function typeOffline(provider: HocuspocusProvider, marker: string): void {
  const source = provider.document.getText('source');
  provider.document.transact(() => {
    source.insert(source.length, `\n${marker}\n`);
  });
  expect(provider.unsyncedChanges).toBeGreaterThan(0);
}

async function readWithFreshTab(
  port: number,
  documentPath: string,
): Promise<{ text: string; epoch: unknown }> {
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `ws://127.0.0.1:${port}/collab`,
    name: documentPath,
    document,
  });
  try {
    await waitForSync(provider);
    return {
      text: document.getText('source').toString(),
      epoch: document.getMap('lifecycle').get(LINEAGE_EPOCH_KEY),
    };
  } finally {
    provider.destroy();
    document.destroy();
  }
}

function activeText(pool: ProviderPool): string {
  return pool.getActive()?.provider.document.getText('source').toString() ?? '';
}

async function expectOnlyTheNewDocument(opts: {
  port: number;
  documentPath: string;
  filePath: string;
  serverText: () => string;
  tab: OfflineTab;
}): Promise<{ epoch: unknown }> {
  const { port, documentPath, filePath, serverText, tab } = opts;
  tab.reconnect();
  await pollUntil(
    () => tab.pool.getActive()?.syncState === 'synced',
    20_000,
    50,
    'the reconnecting tab to settle',
  );
  await wait(1_500);

  expect(
    count(serverText(), 'REPLACED-DOCUMENT-ONLY'),
    'the replaced document leaked into its successor on the server',
  ).toBe(0);
  expect(count(serverText(), 'SHARED-ROW-ALPHA')).toBe(1);
  expect(count(serverText(), 'NEW-DOCUMENT-ONLY')).toBe(1);
  expect(getMetrics().docLineageForeignFrameCount).toBeGreaterThan(0);

  const witness = await readWithFreshTab(port, documentPath);
  expect(count(witness.text, 'REPLACED-DOCUMENT-ONLY')).toBe(0);
  expect(count(witness.text, 'SHARED-ROW-ALPHA')).toBe(1);
  expect(count(witness.text, 'NEW-DOCUMENT-ONLY')).toBe(1);
  expect(witness.epoch).not.toBe(tab.epoch);

  await pollUntil(
    () => {
      const text = activeText(tab.pool);
      return text.includes('NEW-DOCUMENT-ONLY') && !text.includes('REPLACED-DOCUMENT-ONLY');
    },
    15_000,
    50,
    'the refused tab to reopen on the new document',
  );
  expect(count(activeText(tab.pool), 'SHARED-ROW-ALPHA')).toBe(1);

  await pollUntil(
    () => existsSync(filePath) && readFileSync(filePath, 'utf-8').includes('NEW-DOCUMENT-ONLY'),
    10_000,
    50,
    'the new document on disk',
  );
  await wait(1_000);
  const disk = readFileSync(filePath, 'utf-8');
  expect(count(disk, 'REPLACED-DOCUMENT-ONLY'), 'the replaced document reached disk').toBe(0);
  expect(count(disk, 'SHARED-ROW-ALPHA')).toBe(1);
  return { epoch: witness.epoch };
}

async function expectSameDocumentEditLands(opts: {
  port: number;
  documentPath: string;
  serverText: () => string;
  tab: OfflineTab;
}): Promise<void> {
  const { port, documentPath, serverText, tab } = opts;
  tab.reconnect();
  await pollUntil(
    () => count(serverText(), SAME_DOC_EDIT) === 1,
    20_000,
    50,
    'the offline edit to reach the server',
  );
  await wait(1_000);
  expect(tab.pool.getActive()?.provider).toBe(tab.provider);
  expect(count(serverText(), SAME_DOC_EDIT)).toBe(1);
  expect(count(serverText(), 'SHARED-ROW-ALPHA')).toBe(1);
  const witness = await readWithFreshTab(port, documentPath);
  expect(count(witness.text, SAME_DOC_EDIT)).toBe(1);
  expect(witness.epoch).toBe(tab.epoch);
  expect(getMetrics().docLineageForeignFrameCount).toBe(0);
}

describe('a tab still holding a replaced document reconnects at the reused path (local brain)', () => {
  test('the file is deleted and recreated while the tab is offline with an unsynced edit', async () => {
    const server = await startLocalBrainServer();
    const documentPath = `path-reuse-disk-${crypto.randomUUID()}.md`;
    const filePath = join(server.contentDir, documentPath);
    await seedThroughBrain(server, documentPath);
    const registry = server.localBrain?.storage.docRegistry;
    const replacedEpoch = registry?.currentEpochForPath?.(documentPath);
    expect(typeof replacedEpoch).toBe('string');

    const tab = await openTabThenGoOffline(server.port, documentPath);
    expect(tab.epoch).toBe(replacedEpoch);
    typeOffline(tab.provider, STALE_TAB_EDIT);

    rmSync(filePath);
    await pollUntil(async () => !(await isDocumentListed(server.port, documentPath)), 20_000, 50);
    writeFileSync(filePath, SUCCESSOR, 'utf-8');
    await pollUntil(() => isDocumentListed(server.port, documentPath), 20_000, 50);
    const successorEpoch = registry?.currentEpochForPath?.(documentPath);
    expect(successorEpoch).not.toBe(replacedEpoch);

    const serverText = () =>
      server.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '';
    const { epoch } = await expectOnlyTheNewDocument({
      port: server.port,
      documentPath,
      filePath,
      serverText,
      tab,
    });
    expect(epoch).toBe(successorEpoch);
    expect(registry?.currentEpochForPath?.(documentPath)).toBe(successorEpoch);
    expect(count(serverText(), STALE_TAB_EDIT)).toBe(0);
  }, 90_000);

  test('the document is deleted and created again through the API while the tab is offline', async () => {
    const server = await startLocalBrainServer();
    const documentPath = `path-reuse-api-${crypto.randomUUID()}.md`;
    await seedThroughBrain(server, documentPath);
    const tab = await openTabThenGoOffline(server.port, documentPath);

    expect((await deletePageRequest(server.port, documentPath)).status).toBe(200);
    expect((await createPageRequest(server.port, { path: documentPath })).status).toBe(201);
    await agentWriteMd(server.port, SUCCESSOR, { documentPath, position: 'replace' });

    const serverText = () =>
      server.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '';
    const { epoch } = await expectOnlyTheNewDocument({
      port: server.port,
      documentPath,
      filePath: join(server.contentDir, documentPath),
      serverText,
      tab,
    });
    expect(epoch).toBe(server.localBrain?.storage.docRegistry.currentEpochForPath?.(documentPath));
  }, 90_000);

  test('a tab of the same document reconnects with its offline edit and is not refused', async () => {
    const server = await startLocalBrainServer();
    const documentPath = `path-reuse-same-${crypto.randomUUID()}.md`;
    await seedThroughBrain(server, documentPath);
    const tab = await openTabThenGoOffline(server.port, documentPath);
    typeOffline(tab.provider, SAME_DOC_EDIT);

    await expectSameDocumentEditLands({
      port: server.port,
      documentPath,
      serverText: () =>
        server.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '',
      tab,
    });
  }, 90_000);
});

describe('a tab still holding a replaced document reconnects at the reused path (file-backed server)', () => {
  test('the file is deleted and recreated while the tab is offline', async () => {
    const server = await startFileServer();
    const documentPath = `path-reuse-file-${crypto.randomUUID()}.md`;
    const filePath = join(server.contentDir, documentPath);
    await seedOnDisk(server, documentPath);
    const tab = await openTabThenGoOffline(server.port, documentPath);

    rmSync(filePath);
    await pollUntil(() => !server.hocuspocus.documents.has(documentPath), 20_000, 50);
    await pollUntil(async () => !(await isDocumentListed(server.port, documentPath)), 20_000, 50);
    writeFileSync(filePath, SUCCESSOR, 'utf-8');
    await pollUntil(() => isDocumentListed(server.port, documentPath), 20_000, 50);

    await expectOnlyTheNewDocument({
      port: server.port,
      documentPath,
      filePath,
      serverText: () =>
        server.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '',
      tab,
    });
  }, 90_000);

  test('a tab of the same document reconnects with its offline edit and is not refused', async () => {
    const server = await startFileServer();
    const documentPath = `path-reuse-file-same-${crypto.randomUUID()}.md`;
    await seedOnDisk(server, documentPath);
    const tab = await openTabThenGoOffline(server.port, documentPath);
    typeOffline(tab.provider, SAME_DOC_EDIT);

    await expectSameDocumentEditLands({
      port: server.port,
      documentPath,
      serverText: () =>
        server.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '',
      tab,
    });
  }, 90_000);
});
