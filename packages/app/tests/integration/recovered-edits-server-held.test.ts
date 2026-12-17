import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { MessageType } from '@hocuspocus/provider';
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { createClientPersistence } from '../../src/editor/client-persistence';
import {
  type ClientRemovalReconciliationPorts,
  createClientRemovalReconciler,
} from '../../src/editor/client-removal-reconciliation';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { readRecoveredEdits } from '../../src/editor/recovered-edits';
import { readReplayOutboxEntry } from '../../src/editor/replay-outbox';
import { localBrainScope } from '../../src/editor/stored-names.test-helper';
import { CollaborationLifecycle } from '../../src/lib/collaboration-lifecycle';
import { CollaborationSession } from '../../src/lib/collaboration-session';
import { toast } from '../../src/lib/toast';
import { isDocumentListed } from '../brain-listing.test-helper';
import { attachSystemDocSubscriber } from './renderer-harness.test-helper';
import {
  agentWriteMd,
  type BrainApiBase,
  createDocument,
  createRestartableServer,
  createTestServer,
  deletePageRequest,
  fetchDocumentContent,
  HARNESS_BOOT_TIMEOUT_MS,
  movePathRequest,
  pollUntil,
  RESTART_SHUTDOWN_TIMEOUT_MS,
  type RestartableServer,
  seedPoolServerInstanceId,
  type TestServer,
  testTimeoutForPhases,
} from './test-harness';

beforeEach(() => {
  vi.spyOn(toast, 'show');
});

const BASELINE = '# Other\n\nBaseline paragraph.\n';
const TYPED = 'Typed and acknowledged: TYPED-EDIT-4f1c';
const AGENT_WRITTEN = 'Written by an agent: AGENT-WRITE-9d27';
const ABSENCE_WINDOW_MS = 1_000;
const ABSENCE_SAMPLE_MS = 50;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  vi.restoreAllMocks();
  toast.clearAll();
}, 60_000);

async function createPage(server: BrainApiBase | TestServer, documentPath: string) {
  await createDocument(server, documentPath);
  await agentWriteMd(server, BASELINE, { documentPath, position: 'replace' });
}

function removalPorts(pool: ProviderPool): ClientRemovalReconciliationPorts {
  const noop = () => {};
  return {
    captureRenameSnapshots: noop,
    beginAuthRenameFocus: () => null,
    cancelRenameFocus: noop,
    getActivePoolPath: () => pool.getActivePath(),
    hasPooledDocument: (name) => pool.has(name),
    closeAndClear: (name, reason) => pool.closeAndClearPersistence(name, false, reason),
    renameAndClear: (from, to) => pool.renameAndClearPersistence(from, to),
    renamePendingDraft: (from, to, retarget) => pool.renamePendingDraft(from, to, retarget),
    discardPendingDraft: (name) => pool.discardPendingDraft(name),
    openAndActivate: (name) => {
      pool.open(name);
      pool.setActive(name);
    },
    remapTabs: noop,
    closeTabs: noop,
    currentTabMountKey: () => undefined,
    removeDocumentTab: noop,
    isSkillRelocating: () => false,
    remapActiveTargetForRename: () => false,
    clearActiveTargetForRemoval: noop,
    navigateToDocument: noop,
    announceFollowedRename: noop,
    navigateHome: noop,
  };
}

interface HostAddress {
  readonly port: number;
  readonly wsUrl: string;
}

async function openTab(
  host: HostAddress,
  documentPath: string,
  options: { holdServerRenames?: Promise<void>; session?: CollaborationSession } = {},
) {
  const cacheWrites: Promise<unknown>[] = [];
  const recordWrite = <T>(write: Promise<T>): Promise<T> => {
    cacheWrites.push(write);
    return write;
  };
  const pool = new ProviderPool(3, `${host.wsUrl}/collab`, {
    session: options.session,
    persistenceFactory: (args) => {
      const persistence = createClientPersistence(args);
      const storeUpdate = persistence.storeUpdate.bind(persistence);
      const flushFullState = persistence.flushFullState.bind(persistence);
      persistence.storeUpdate = (update, hash) => recordWrite(storeUpdate(update, hash));
      persistence.flushFullState = () => recordWrite(flushFullState());
      return persistence;
    },
  });
  let systemDoc: ReturnType<typeof attachSystemDocSubscriber> | undefined;
  let open = true;
  const close = async () => {
    if (!open) return;
    open = false;
    await systemDoc?.dispose();
    pool.dispose();
  };
  cleanups.push(close);
  await seedPoolServerInstanceId(host, pool);
  systemDoc = attachSystemDocSubscriber(pool, host.port);
  await systemDoc.ready;
  const reconciler = createClientRemovalReconciler(removalPorts(pool));
  const serverDriven: Promise<void>[] = [];
  pool.setOnDocDeleted(({ documentPath: name }) => {
    serverDriven.push(reconciler.reconcileAuthRemoval({ documentPath: name }));
  });
  pool.setOnRenameRedirect(({ fromDocumentPath, toDocumentPath }) => {
    const reconcile = () =>
      reconciler.reconcileAuthRename({ fromDocumentPath, toDocumentPath, announce: false });
    serverDriven.push(
      options.holdServerRenames === undefined
        ? reconcile()
        : options.holdServerRenames.then(reconcile),
    );
  });
  pool.open(documentPath);
  pool.setActive(documentPath);
  await pollUntil(() => pool.getActive()?.provider.isSynced === true, 15_000, 50);
  await pollUntil(() => pool.getActive()?.persistence != null, 15_000, 50);
  const entry = pool.getActive();
  if (entry?.kind !== 'active' || entry.persistence === null)
    throw new Error('the page opened without a local cache');
  await entry.persistence.whenSynced;
  return {
    pool,
    entry,
    reconciler,
    close,
    cacheWritesSettled: () => Promise.allSettled(cacheWrites),
    serverDrivenSettled: () => Promise.all(serverDriven),
    serverDrivenCount: () => serverDriven.length,
  };
}

async function waitForTextOnDisk(contentDir: string, documentPath: string, text: string) {
  await pollUntil(
    () => {
      try {
        return readFileSync(join(contentDir, documentPath), 'utf-8').includes(text);
      } catch {
        return false;
      }
    },
    20_000,
    50,
    `${JSON.stringify(text)} to reach disk`,
  );
}

type Tab = Awaited<ReturnType<typeof openTab>>;

function typeInSource(tab: Tab) {
  const source = tab.entry.provider.document.getText('source');
  source.insert(source.length, `\n${TYPED}\n`);
}

async function typeAndWaitForAcknowledgement(server: TestServer, tab: Tab, documentPath: string) {
  typeInSource(tab);
  await pollUntil(() => tab.entry.provider.unsyncedChanges === 0, 15_000, 50);
  await waitForTextOnDisk(server.contentDir, documentPath, TYPED);
  await waitForSaveAcknowledgement(tab);
}

function diskAckCoversOwnEdits(tab: Tab): boolean {
  const doc = tab.entry.provider.document;
  const saved = tab.entry.lastDiskAckedSV;
  return (
    saved !== null &&
    (Y.decodeStateVector(saved).get(doc.clientID) ?? 0) >= Y.getState(doc.store, doc.clientID)
  );
}

async function waitForSaveAcknowledgement(tab: Tab) {
  await pollUntil(
    () => diskAckCoversOwnEdits(tab),
    15_000,
    20,
    'the server to report the page saved',
  );
}

async function waitForServerClose(tab: Tab, status: 'deleted-upstream' | 'renamed') {
  await pollUntil(
    () => tab.entry.provider.document.getMap('lifecycle').get('status') === status,
    15_000,
    20,
    `the open page to receive the server's ${status} status`,
  );
}

async function deleteOnServer(server: TestServer, documentPath: string) {
  const response = await deletePageRequest(server, documentPath);
  expect(response.ok, await response.clone().text()).toBe(true);
}

async function moveOnServer(server: TestServer, fromDocumentPath: string, toDocumentPath: string) {
  const response = await movePathRequest(server, {
    kind: 'file',
    fromPath: fromDocumentPath,
    toPath: toDocumentPath,
  });
  expect(response.ok, await response.clone().text()).toBe(true);
}

async function expectNoRecoveryCopy() {
  const until = performance.now() + ABSENCE_WINDOW_MS;
  do {
    expect(await readRecoveredEdits({ namespace: null, storageScope: localBrainScope() })).toEqual(
      [],
    );
    await wait(ABSENCE_SAMPLE_MS);
  } while (performance.now() < until);
  expect(toast.show).not.toHaveBeenCalledWith(expect.objectContaining({ tone: 'warning' }));
}

async function bootHostHoldingPublication(heldWhile: string): Promise<RestartableServer> {
  const dir = mkdtempSync(join(tmpdir(), 'ok-held-publication-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const hostModule = pathToFileURL(
    createRequire(import.meta.url).resolve('@inkeep/openknowledge-node-sqlite-host/local-folder'),
  ).href;
  const modulePath = join(dir, 'held-publication-host.mjs');
  writeFileSync(
    modulePath,
    [
      `import { existsSync } from 'node:fs';`,
      `import { startLocalFolderHost as startHost } from ${JSON.stringify(hostModule)};`,
      `export function startLocalFolderHost(options) {`,
      `  return startHost({ ...options, holdPublication: () => existsSync(${JSON.stringify(heldWhile)}) });`,
      `}`,
    ].join('\n'),
  );
  vi.stubEnv('OK_TEST_RESTART_HOST_MODULE', pathToFileURL(modulePath).href);
  try {
    return await createRestartableServer();
  } finally {
    vi.unstubAllEnvs();
  }
}

test(
  'an edit the store-backed host confirmed survives a crash before the host saved it to the file',
  async () => {
    const holdDir = mkdtempSync(join(tmpdir(), 'ok-held-publication-marker-'));
    cleanups.push(() => rmSync(holdDir, { recursive: true, force: true }));
    const heldWhile = join(holdDir, 'held');
    let server = await bootHostHoldingPublication(heldWhile);
    cleanups.push(() => server.shutdown());
    const documentPath = `confirmed-${randomUUID()}.md`;
    await createPage(server.port, documentPath);
    await waitForTextOnDisk(server.contentDir, documentPath, 'Baseline paragraph.');
    writeFileSync(heldWhile, '');
    const tab = await openTab(
      { port: server.port, wsUrl: `ws://127.0.0.1:${server.port}` },
      documentPath,
    );

    typeInSource(tab);
    await pollUntil(() => tab.entry.provider.unsyncedChanges === 0, 15_000, 50);
    expect(tab.entry.hasSynced).toBe(true);
    expect(diskAckCoversOwnEdits(tab)).toBe(false);
    await tab.close();
    expect(readFileSync(join(server.contentDir, documentPath), 'utf-8')).not.toContain(TYPED);

    server = await server.killAndRestartOnSamePort({ downtimeMs: 0 });
    const response = await fetchDocumentContent(server.port, documentPath);
    expect(response.ok, await response.clone().text()).toBe(true);
    expect(((await response.json()) as { content: string }).content).toContain(TYPED);
  },
  testTimeoutForPhases(
    HARNESS_BOOT_TIMEOUT_MS,
    RESTART_SHUTDOWN_TIMEOUT_MS,
    HARNESS_BOOT_TIMEOUT_MS,
  ),
);

test.each([{ tabOpen: true }, { tabOpen: false }])(
  'deleting from the sidebar a page whose typed edits the server acknowledged keeps no recovery copy (tab open: $tabOpen)',
  async ({ tabOpen }) => {
    const server = await createTestServer();
    cleanups.push(() => server.cleanup());
    const documentPath = `other-${randomUUID()}.md`;
    await createPage(server, documentPath);
    const tab = await openTab(server, documentPath);
    await typeAndWaitForAcknowledgement(server, tab, documentPath);
    if (!tabOpen) {
      tab.pool.close(documentPath);
      await tab.cacheWritesSettled();
    }

    await deleteOnServer(server, documentPath);
    if (tabOpen) {
      await waitForServerClose(tab, 'deleted-upstream');
      await pollUntil(
        () => tab.serverDrivenCount() > 0,
        15_000,
        50,
        'the tab to learn of the delete',
      );
    }
    await tab.reconciler.reconcileLocalRemoval({
      tabIdsToClose: [],
      documentPathsToClear: [documentPath],
    });
    await tab.serverDrivenSettled();
    await expectNoRecoveryCopy();

    await pollUntil(async () => !(await isDocumentListed(server.port, documentPath)), 20_000, 50);
    await createPage(server, documentPath);
    await openTab(server, documentPath);
    await expectNoRecoveryCopy();
  },
  90_000,
);

test('a page an agent wrote to and another agent then deleted leaves no recovery copy in the tab viewing it', async () => {
  const server = await createTestServer();
  cleanups.push(() => server.cleanup());
  const documentPath = `agent-page-${randomUUID()}.md`;
  await createPage(server, documentPath);
  const tab = await openTab(server, documentPath);

  await agentWriteMd(server, `\n${AGENT_WRITTEN}\n`, {
    documentPath,
    position: 'append',
    agentId: 'writer-agent',
    agentName: 'Writer',
  });
  await pollUntil(
    () => tab.entry.provider.document.getText('source').toString().includes(AGENT_WRITTEN),
    15_000,
    50,
    'the agent write to reach the open page',
  );
  expect(tab.entry.provider.unsyncedChanges).toBe(0);
  await waitForSaveAcknowledgement(tab);

  await deleteOnServer(server, documentPath);
  await pollUntil(() => tab.serverDrivenCount() > 0, 15_000, 50, 'the tab to learn of the delete');
  await tab.serverDrivenSettled();
  await expectNoRecoveryCopy();
}, 90_000);

test('a warm-cache viewer reconnects after losing its reply acknowledgement without a false recovery copy', async () => {
  const server = await createTestServer();
  cleanups.push(() => server.cleanup());
  const documentPath = `viewer-reconnect-${randomUUID()}.md`;
  await createPage(server, documentPath);
  await agentWriteMd(server, `Old text.\n\n${BASELINE}`, { documentPath, position: 'replace' });
  await agentWriteMd(server, BASELINE, { documentPath, position: 'replace' });
  let watched: ReturnType<ProviderPool['getActive']> = null;
  let dropAcks = false;
  let holdSync = false;
  const held: (() => boolean)[] = [];
  let dropped = 0;
  let replies = 0;
  const closed = new Map<WebSocket, Promise<void>>();
  class LossySocket extends WebSocket {
    constructor(url: string) {
      super(url);
      closed.set(this, new Promise((resolve) => this.once('close', () => resolve())));
    }

    override emit(event: string | symbol, ...args: unknown[]): boolean {
      const data = args[0];
      const bytes =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : data instanceof Uint8Array
            ? data
            : null;
      if (event === 'message' && bytes !== null && bytes.byteLength > 1) {
        const decoder = createDecoder(bytes);
        const address = readVarString(decoder);
        const type = readVarUint(decoder);
        if (holdSync && address === watched?.provider.effectiveName && type === MessageType.Sync) {
          held.push(() => super.emit(event, ...args));
          return true;
        }
        if (
          dropAcks &&
          address === watched?.provider.effectiveName &&
          type === MessageType.SyncStatus
        ) {
          dropped += 1;
          return true;
        }
      }
      return super.emit(event, ...args);
    }

    override send(data: Parameters<WebSocket['send']>[0]): void {
      if (data instanceof Uint8Array && data.byteLength > 1) {
        const decoder = createDecoder(data);
        const address = readVarString(decoder);
        if (
          address === watched?.provider.effectiveName &&
          readVarUint(decoder) === MessageType.Sync &&
          readVarUint(decoder) === 1
        )
          replies += 1;
      }
      super.send(data);
    }
  }
  const session = new CollaborationSession(`${server.wsUrl}/collab`, new CollaborationLifecycle(), {
    websocket: { WebSocketPolyfill: LossySocket },
  });
  cleanups.push(async () => {
    session.dispose();
    for (const socket of closed.keys()) socket.terminate();
    await Promise.all(closed.values());
  });
  const tab = await openTab(server, documentPath, { session });
  expect(
    [...tab.entry.provider.document.store.clients.values()].some((structs) =>
      structs.some(
        (struct) =>
          struct instanceof Y.Item &&
          struct.deleted &&
          struct.parent === tab.entry.provider.document.getText('source'),
      ),
    ),
  ).toBe(true);
  const originalPersistence = tab.entry.persistence;
  if (originalPersistence === null) throw new Error('Missing original persistence');
  const destroy = vi.spyOn(originalPersistence, 'destroy');
  tab.pool.close(documentPath);
  await tab.cacheWritesSettled();
  await pollUntil(() => destroy.mock.results.length > 0, 15_000, 20);
  for (const result of destroy.mock.results) if (result.type === 'return') await result.value;
  dropAcks = true;
  holdSync = true;
  const entry = tab.pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('Missing reopened viewer');
  watched = entry;
  tab.pool.setActive(documentPath);
  await pollUntil(() => entry.persistence !== null, 15_000, 20, 'the warm cache to attach');
  await entry.persistence?.whenSynced;
  expect(entry.hasSynced).toBe(false);
  expect(entry.provider.document.getText('source').toString()).toBe(BASELINE);
  await pollUntil(
    () => held.length > 0,
    15_000,
    20,
    'the server sync frame to be held behind hydration',
  );
  holdSync = false;
  while (held.length > 0) held.shift()?.();
  await pollUntil(() => dropped > 0, 15_000, 20, 'the actual reply acknowledgement to be dropped');
  expect(replies).toBeGreaterThan(0);
  expect(entry.provider.document.getText('source').toString()).toBe(BASELINE);
  const previous = [...closed].at(-1);
  if (previous === undefined) throw new Error('Missing viewer socket');
  const [oldSocket, socketClosed] = previous;
  oldSocket.close();
  await socketClosed;
  const lostReplies = replies;
  dropAcks = false;
  void session.websocket.connect();
  await pollUntil(
    () => replies > lostReplies && entry.provider.unsyncedChanges === 0 && entry.provider.synced,
    15_000,
    20,
    'the fresh socket handshake acknowledgement',
  );
  expect([...closed.keys()].at(-1)).not.toBe(oldSocket);
  expect(tab.pool.peek(documentPath)).toBe(entry);
  await agentWriteMd(server, `\n${AGENT_WRITTEN}\n`, { documentPath, position: 'append' });
  await pollUntil(
    () => entry.provider.document.getText('source').toString().includes(AGENT_WRITTEN),
    15_000,
    20,
  );
  await deleteOnServer(server, documentPath);
  await pollUntil(() => tab.serverDrivenCount() > 0, 15_000, 20);
  await tab.serverDrivenSettled();
  await expectNoRecoveryCopy();
}, 90_000);

test('moving a page that another tab has open leaves no recovery copy in either tab', async () => {
  const server = await createTestServer();
  cleanups.push(() => server.cleanup());
  const fromDocumentPath = `moved-${randomUUID()}.md`;
  const toDocumentPath = `archive/${fromDocumentPath}`;
  await createPage(server, fromDocumentPath);
  const moverRenames = Promise.withResolvers<void>();
  const viewerRenames = Promise.withResolvers<void>();
  const mover = await openTab(server, fromDocumentPath, {
    holdServerRenames: moverRenames.promise,
  });
  const viewer = await openTab(server, fromDocumentPath, {
    holdServerRenames: viewerRenames.promise,
  });
  await typeAndWaitForAcknowledgement(server, mover, fromDocumentPath);
  await pollUntil(
    () => viewer.entry.provider.document.getText('source').toString().includes(TYPED),
    15_000,
    50,
    'the typing to reach the other tab',
  );
  const destinationOutbox = {
    storageScope: localBrainScope(),
    branch: mover.entry.persistenceBranch,
    documentPath: toDocumentPath,
  };
  const outboxWhenViewerCleared: boolean[] = [];
  const preserve = viewer.pool.preservePendingEdits.bind(viewer.pool);
  vi.spyOn(viewer.pool, 'preservePendingEdits').mockImplementation(
    async (documentPath, ...rest) => {
      if (documentPath === toDocumentPath)
        outboxWhenViewerCleared.push((await readReplayOutboxEntry(destinationOutbox)) !== null);
      return preserve(documentPath, ...rest);
    },
  );

  await moveOnServer(server, fromDocumentPath, toDocumentPath);
  await waitForServerClose(mover, 'renamed');
  await mover.reconciler.reconcileLocalRename({
    renamed: [{ fromPath: fromDocumentPath, toPath: toDocumentPath }],
  });
  await pollUntil(
    () => viewer.serverDrivenCount() > 0,
    15_000,
    50,
    'the other tab to learn of the move',
  );
  viewerRenames.resolve();
  await viewer.serverDrivenSettled();
  expect(outboxWhenViewerCleared[0]).toBe(true);
  moverRenames.resolve();
  await mover.serverDrivenSettled();
  await pollUntil(
    () =>
      viewer.pool.getActivePath() === toDocumentPath &&
      viewer.pool.getActive()?.provider.isSynced === true &&
      !viewer.pool.hasPendingReplay(),
    15_000,
    50,
    'the other tab to open the moved page',
  );

  const moved = await fetchDocumentContent(server.baseUrl, toDocumentPath);
  expect(((await moved.json()) as { content: string }).content).toContain(TYPED);
  await expectNoRecoveryCopy();
}, 90_000);
