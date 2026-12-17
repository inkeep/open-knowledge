import './idb-preload';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HocuspocusProvider, type onMessageParameters } from '@hocuspocus/provider';
import { getMetrics, resetMetrics } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { toast } from '@/lib/toast';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import {
  recoveredEditToastMessages,
  shownRecoveredEditToast,
} from '../../src/editor/recovered-edit-toast.test-helper';
import { readRecoveredEdits } from '../../src/editor/recovered-edits';
import { readServerSnapshot } from '../../src/editor/server-sync-update';
import { localBrainScope } from '../../src/editor/stored-names.test-helper';
import { getCollaborationLifecycle } from '../../src/lib/collaboration-lifecycle';
import { CollaborationSession } from '../../src/lib/collaboration-session';
import { isDocumentListed } from '../brain-listing.test-helper';
import {
  createInspectableServer,
  dbOf,
  type InspectableServer,
  pollUntil,
  seedPoolServerInstanceId,
  wait,
  waitForSync,
} from './test-harness';

vi.mock('@/lib/toast', { spy: true });

const OLD = '# Launch tracker\n\nRow that only the replaced document has: OLD-DOCUMENT-ONLY.\n';
const NEW = '# Launch tracker\n\nRow that only the new document has: NEW-DOCUMENT-ONLY.\n';
const OFFLINE_EDIT = 'Typed while offline: FIRST-OPEN-OFFLINE-EDIT-7c41';

const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  resetMetrics();
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  for (const copy of await readRecoveredEdits({
    namespace: null,
    storageScope: localBrainScope(),
  })) {
    expect(await shownRecoveredEditToast(copy.id).onDiscard()).toBe(true);
  }
  toast.clearAll();
  vi.clearAllMocks();
}, 60_000);

async function startServer(): Promise<InspectableServer> {
  const server = await createInspectableServer();
  cleanups.push(() => server.shutdown());
  return server;
}

async function readWithFreshTab(port: number, documentPath: string): Promise<string> {
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `ws://127.0.0.1:${port}/collab`,
    name: documentPath,
    document,
  });
  try {
    await waitForSync(provider);
    return document.getText('source').toString();
  } finally {
    provider.destroy();
    document.destroy();
  }
}

async function deletionPublished(server: InspectableServer, relPath: string): Promise<boolean> {
  const { rows } = await dbOf(server).query<{ pending: number }>(
    'SELECT COUNT(*) AS pending FROM local_projection_obligations WHERE rel_path = ? AND settled_at IS NULL AND superseded_by IS NULL',
    [relPath],
  );
  return Number(rows[0]?.pending) === 0;
}

async function openFirstTimeThenGoOffline(
  server: InspectableServer,
  documentPath: string,
  cache: boolean,
) {
  const url = `ws://127.0.0.1:${server.port}/collab`;
  const session = new CollaborationSession(url, getCollaborationLifecycle());
  const pool = new ProviderPool(3, url, { session });
  cleanups.push(() => {
    pool.dispose();
    session.dispose();
  });
  if (cache) await seedPoolServerInstanceId({ port: server.port }, pool);
  pool.open(documentPath);
  pool.setActive(documentPath);
  await pollUntil(() => pool.getActive()?.provider.isSynced === true, 15_000, 50);
  await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 15_000, 50);
  await pollUntil(() => (pool.getActive()?.persistence !== null) === cache, 15_000, 50);
  const provider = pool.getActive()?.provider;
  if (!provider) throw new Error('the tab has no provider after its first sync');
  session.websocket.disconnect();
  await pollUntil(() => pool.getActive()?.syncState === 'disconnected', 5_000, 20);
  return { pool, provider, reconnect: () => void session.websocket.connect() };
}

function typeOffline(provider: HocuspocusProvider): void {
  const source = provider.document.getText('source');
  source.insert(source.length, `\n${OFFLINE_EDIT}\n`);
  expect(provider.unsyncedChanges).toBeGreaterThan(0);
}

async function replaceOnDisk(server: InspectableServer, documentPath: string): Promise<string> {
  const filePath = join(server.contentDir, documentPath);
  unlinkSync(filePath);
  await pollUntil(async () => !(await isDocumentListed(server.port, documentPath)), 20_000, 50);
  await pollUntil(
    () => deletionPublished(server, documentPath),
    20_000,
    50,
    'the deletion to be published',
  );
  writeFileSync(filePath, NEW, 'utf-8');
  await pollUntil(
    () => isDocumentListed(server.port, documentPath),
    20_000,
    50,
    'the new document listed',
  );
  expect(await readWithFreshTab(server.port, documentPath)).toContain('NEW-DOCUMENT-ONLY');
  return filePath;
}

function repeatTheServerSnapshot(provider: HocuspocusProvider): void {
  const onMessage = ({ event, message }: onMessageParameters) => {
    if (readServerSnapshot(message.decoder.arr) === null) return;
    provider.off('message', onMessage);
    queueMicrotask(() => provider.onMessage(event));
  };
  provider.on('message', onMessage);
}

async function reconnectOntoTheNewDocument(
  tab: Awaited<ReturnType<typeof openFirstTimeThenGoOffline>>,
): Promise<void> {
  tab.reconnect();
  await pollUntil(
    () => {
      const active = tab.pool.getActive();
      return (
        active !== null &&
        active.provider !== tab.provider &&
        active.provider.document.getText('source').toString().includes('NEW-DOCUMENT-ONLY')
      );
    },
    20_000,
    50,
    'the refused tab to reopen on the new document',
  );
  await wait(1_000);
}

function noticeMessages(): string[] {
  return recoveredEditToastMessages();
}

async function expectOnlyTheNewDocument(
  server: InspectableServer,
  documentPath: string,
  filePath: string,
) {
  for (const text of [
    await readWithFreshTab(server.port, documentPath),
    server.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '',
    readFileSync(filePath, 'utf-8'),
  ]) {
    expect(text).toContain('NEW-DOCUMENT-ONLY');
    expect(text).not.toContain('OLD-DOCUMENT-ONLY');
    expect(text).not.toContain(OFFLINE_EDIT);
  }
}

test.each([
  { cache: false, repeated: false },
  { cache: true, repeated: false },
  { cache: false, repeated: true },
  { cache: true, repeated: true },
])(
  'a first-open tab refused after the replacement merged in keeps its offline edit and is told (cache: $cache, snapshot repeated: $repeated)',
  async ({ cache, repeated }) => {
    const server = await startServer();
    const documentPath = 'launch-tracker.md';
    writeFileSync(join(server.contentDir, documentPath), OLD, 'utf-8');
    await pollUntil(() => isDocumentListed(server.port, documentPath), 20_000, 50);
    const tab = await openFirstTimeThenGoOffline(server, documentPath, cache);

    typeOffline(tab.provider);
    const filePath = await replaceOnDisk(server, documentPath);
    if (repeated) repeatTheServerSnapshot(tab.provider);
    await reconnectOntoTheNewDocument(tab);

    expect(getMetrics().docLineageForeignFrameCount).toBeGreaterThan(0);
    const copies = await readRecoveredEdits({ namespace: null, storageScope: localBrainScope() });
    expect(copies).toHaveLength(1);
    expect(copies[0]?.reason).toBe('document-changed');
    expect(copies[0]?.markdown).toContain('OLD-DOCUMENT-ONLY');
    expect(copies[0]?.markdown).toContain(OFFLINE_EDIT);
    expect(copies[0]?.markdown).not.toContain('NEW-DOCUMENT-ONLY');
    expect(noticeMessages()).toEqual([
      `Unsent edits to launch-tracker were saved on this device because the document was changed elsewhere.`,
    ]);
    await expectOnlyTheNewDocument(server, documentPath, filePath);
  },
  90_000,
);

test.each([{ cache: false }, { cache: true }])(
  'a first-open tab that typed nothing keeps no copy when its document is replaced (cache: $cache)',
  async ({ cache }) => {
    const server = await startServer();
    const documentPath = 'launch-tracker.md';
    writeFileSync(join(server.contentDir, documentPath), OLD, 'utf-8');
    await pollUntil(() => isDocumentListed(server.port, documentPath), 20_000, 50);
    const tab = await openFirstTimeThenGoOffline(server, documentPath, cache);

    const filePath = await replaceOnDisk(server, documentPath);
    await reconnectOntoTheNewDocument(tab);

    expect(getMetrics().docLineageForeignFrameCount).toBeGreaterThan(0);
    expect(await readRecoveredEdits({ namespace: null, storageScope: localBrainScope() })).toEqual(
      [],
    );
    expect(noticeMessages()).toEqual([]);
    await expectOnlyTheNewDocument(server, documentPath, filePath);
  },
  90_000,
);

test('an offline edit to a document that was not replaced lands with no copy', async () => {
  const server = await startServer();
  const documentPath = 'launch-tracker.md';
  const filePath = join(server.contentDir, documentPath);
  writeFileSync(filePath, OLD, 'utf-8');
  await pollUntil(() => isDocumentListed(server.port, documentPath), 20_000, 50);
  const tab = await openFirstTimeThenGoOffline(server, documentPath, true);

  typeOffline(tab.provider);
  tab.reconnect();
  await pollUntil(
    async () => (await readWithFreshTab(server.port, documentPath)).includes(OFFLINE_EDIT),
    20_000,
    100,
    'the offline edit to reach the server',
  );
  await pollUntil(
    () => existsSync(filePath) && readFileSync(filePath, 'utf-8').includes(OFFLINE_EDIT),
    20_000,
    100,
    'the offline edit to reach disk',
  );
  await wait(1_000);

  expect(tab.pool.getActive()?.provider).toBe(tab.provider);
  expect(getMetrics().docLineageForeignFrameCount).toBe(0);
  expect(await readRecoveredEdits({ namespace: null, storageScope: localBrainScope() })).toEqual(
    [],
  );
  expect(noticeMessages()).toEqual([]);
}, 90_000);
