import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { bindFrontmatterDoc } from '@inkeep/openknowledge-core';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  createTestClient,
  createTestServer,
  pollUntil,
  seedPoolServerInstanceId,
  type TestServer,
} from '../../tests/integration/test-harness';
import type { ShellRouter } from '../cloud-web/router';
import { writeHeldFrontmatter } from '../components/held-frontmatter-writes';
import { type FullStateFlush, UNKNOWN_BRANCH_SENTINEL } from './client-persistence';
import { type HeldWriteHandlers, ProviderPool } from './provider-pool.test-helper';
import * as replayOutbox from './replay-outbox';
import { consumeReplayOutboxEntry, writeReplayOutboxEntry } from './replay-outbox';
import { localBrainScope } from './stored-names.test-helper';

vi.mock('./replay-outbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./replay-outbox')>();
  return {
    ...actual,
    consumeReplayOutboxEntry: vi.fn(actual.consumeReplayOutboxEntry),
  };
});

let pool: ProviderPool | undefined;
let server: TestServer | undefined;

afterEach(async () => {
  vi.mocked(consumeReplayOutboxEntry).mockReset();
  pool?.dispose();
  pool = undefined;
  await server?.cleanup();
  server = undefined;
});

const HIGHEST_CLIENT_ID = 0xffffffff;

const ignorePageClose = () => {};

function writeTitle(onPage: (page: HocuspocusProvider) => void = () => {}): HeldWriteHandlers {
  return {
    write: (page) => {
      onPage(page);
      writeHeldFrontmatter(page, { properties: { title: 'T' }, drafts: [] });
      return 'taken';
    },
    pageClosed: ignorePageClose,
  };
}

async function openLivePageOnServer() {
  const page = await openLivePage();
  if (server === undefined) throw new Error('expected a test server');
  return { ...page, server, documentPath: page.provider.configuration.name ?? '' };
}

async function openLivePage() {
  server = await createTestServer();
  pool = new ProviderPool(3, `${server.wsUrl}/collab`);
  await seedPoolServerInstanceId(server, pool);
  const documentPath = `await-server-${randomUUID()}.md`;
  pool.open(documentPath);
  pool.setActive(documentPath);
  const live = pool;
  await pollUntil(() => live.getActive()?.provider.isSynced === true, 10_000, 50);
  const provider = live.getActive()?.provider;
  if (provider === undefined) throw new Error('expected an open page');
  return { pool: live, provider };
}

function typeParagraph(doc: Y.Doc, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  doc.getXmlFragment('default').insert(doc.getXmlFragment('default').length, [paragraph]);
}

test('local edits await the server until a commit event reports that it holds them, with their echo already in place', async () => {
  const { pool, provider } = await openLivePage();
  expect(pool.localEditsAwaitServer(provider)).toBe(false);
  const atCommit: { awaiting: boolean; source: string }[] = [];
  const stop = pool.addCommitListener(() =>
    atCommit.push({
      awaiting: pool.localEditsAwaitServer(provider),
      source: provider.document.getText('source').toString(),
    }),
  );
  try {
    typeParagraph(provider.document, 'Typed body');
    expect(pool.localEditsAwaitServer(provider)).toBe(true);

    await pollUntil(() => atCommit.some((commit) => !commit.awaiting), 10_000, 50);

    expect(atCommit.find((commit) => !commit.awaiting)?.source).toBe('Typed body\n');
  } finally {
    stop();
  }
});

test('a resync probe sent while edits are in flight does not end the wait at the first acknowledgement', async () => {
  const { pool, provider } = await openLivePage();
  const awaitingWhenCounterFirstReachedZero: boolean[] = [];
  const onUnsyncedChanges = ({ number }: { number: number }) => {
    if (number === 0 && awaitingWhenCounterFirstReachedZero.length === 0)
      awaitingWhenCounterFirstReachedZero.push(pool.localEditsAwaitServer(provider));
  };
  provider.on('unsyncedChanges', onUnsyncedChanges);
  try {
    typeParagraph(provider.document, 'First paragraph');
    typeParagraph(provider.document, 'Second paragraph');
    provider.forceSync();
    expect(provider.unsyncedChanges).toBe(1);

    await pollUntil(() => awaitingWhenCounterFirstReachedZero.length > 0, 10_000, 50);
    await pollUntil(() => !pool.localEditsAwaitServer(provider), 10_000, 50);

    expect(awaitingWhenCounterFirstReachedZero).toEqual([true]);
  } finally {
    provider.off('unsyncedChanges', onUnsyncedChanges);
  }
});

test('a page with no synced connection does not wait for the server', async () => {
  const { pool, provider } = await openLivePage();
  typeParagraph(provider.document, 'Typed body');
  provider.synced = false;

  expect(pool.localEditsAwaitServer(provider)).toBe(false);
});

test('a held write runs once the server holds every page edit, not at a receipt that leaves the wait on', async () => {
  const { pool, provider } = await openLivePage();
  const atWrite: { awaiting: boolean; source: string }[] = [];
  typeParagraph(provider.document, 'First paragraph');
  typeParagraph(provider.document, 'Second paragraph');
  provider.forceSync();

  pool.holdWriteUntilServerHoldsLocalEdits(
    provider,
    {},
    {
      write: () => {
        atWrite.push({
          awaiting: pool.localEditsAwaitServer(provider),
          source: provider.document.getText('source').toString(),
        });
        return 'taken';
      },
      pageClosed: ignorePageClose,
    },
  );

  expect(atWrite).toEqual([]);
  await pollUntil(() => atWrite.length > 0, 10_000, 50);
  expect(atWrite).toEqual([{ awaiting: false, source: 'First paragraph\n\nSecond paragraph\n' }]);
});

test('a held write runs right away when nothing awaits it', async () => {
  const { pool, provider } = await openLivePage();
  const writes: string[] = [];

  pool.holdWriteUntilServerHoldsLocalEdits(
    provider,
    {},
    {
      write: () => {
        writes.push('written');
        return 'taken';
      },
      pageClosed: ignorePageClose,
    },
  );

  expect(writes).toEqual(['written']);
});

test("a released held write never runs, and holding again replaces the owner's write", async () => {
  const { pool, provider } = await openLivePage();
  const writes: string[] = [];
  const released = {};
  const replaced = {};
  typeParagraph(provider.document, 'Typed body');
  const recordWrite = (name: string): HeldWriteHandlers => ({
    write: () => {
      writes.push(name);
      return 'taken';
    },
    pageClosed: ignorePageClose,
  });
  pool.holdWriteUntilServerHoldsLocalEdits(provider, released, recordWrite('released'));
  pool.holdWriteUntilServerHoldsLocalEdits(provider, replaced, recordWrite('first'));
  pool.holdWriteUntilServerHoldsLocalEdits(provider, replaced, recordWrite('second'));
  pool.releaseHeldWrite(provider, released);

  await pollUntil(() => writes.length > 0, 10_000, 50);
  expect(writes).toEqual(['second']);
});

function serverHoldsEveryClock(serverDoc: Y.Doc | undefined, sent: Uint8Array): boolean {
  if (serverDoc === undefined) return false;
  const held = Y.decodeStateVector(Y.encodeStateVector(serverDoc));
  return [...Y.decodeStateVector(sent)].every(
    ([client, clock]) => (held.get(client) ?? 0) >= clock,
  );
}

test('closing a page while its first property is held never puts the property below the typed body on the server, and tells the owner it was dropped', async () => {
  const { pool, provider, server: live, documentPath } = await openLivePageOnServer();
  const observer = await createTestClient(live.port, documentPath, { createOnStoreBacked: false });
  const closedPages: string[] = [];
  try {
    provider.document.clientID = HIGHEST_CLIENT_ID;
    typeParagraph(provider.document, 'Typed body');
    pool.holdWriteUntilServerHoldsLocalEdits(
      provider,
      {},
      {
        ...writeTitle(),
        pageClosed: () => closedPages.push(documentPath),
      },
    );

    pool.close(documentPath);
    const sentByClose = Y.encodeStateVector(provider.document);
    expect(closedPages).toEqual([documentPath]);

    const serverDoc = () => live.hocuspocus.documents.get(documentPath);
    await pollUntil(() => serverHoldsEveryClock(serverDoc(), sentByClose), 10_000, 50);
    await pollUntil(() => observer.ytext.toString().includes('Typed body'), 10_000, 50);
    expect(serverDoc()?.getText('source').toString()).toBe('Typed body\n');
  } finally {
    await observer.cleanup();
  }
});

test('a first property held on a recycled page is carried to the page that replaces it and lands above the typed body once that page reaches the server', async () => {
  const { pool, provider, server: live, documentPath } = await openLivePageOnServer();
  const closedPages: string[] = [];
  const writtenTo: HocuspocusProvider[] = [];
  typeParagraph(provider.document, 'Typed body');
  pool.holdWriteUntilServerHoldsLocalEdits(
    provider,
    {},
    {
      ...writeTitle((page) => writtenTo.push(page)),
      pageClosed: () => closedPages.push(documentPath),
    },
  );

  pool.recycleAllEntries(false);
  const replacement = pool.getActive()?.provider;
  if (replacement === undefined || replacement === provider)
    throw new Error('expected a replacement page');

  const serverSource = () =>
    live.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '';
  await pollUntil(() => serverSource().includes('title: T'), 10_000, 50);

  expect(closedPages).toEqual([]);
  expect(writtenTo).toHaveLength(1);
  expect(writtenTo[0]).toBe(replacement);
  expect(serverSource()).toBe('---\ntitle: T\n---\nTyped body\n');
  expect(provider.document.getText('source').toString()).not.toContain('title');
});

test('a first property held again for the page that replaces a recycled one is written there once, above the typed body', async () => {
  const { pool, provider, server: live, documentPath } = await openLivePageOnServer();
  const owner = {};
  const closedPages: string[] = [];
  const writes: string[] = [];
  typeParagraph(provider.document, 'Typed body');
  pool.holdWriteUntilServerHoldsLocalEdits(provider, owner, {
    ...writeTitle(() => writes.push('carried')),
    pageClosed: () => closedPages.push(documentPath),
  });

  pool.recycleAllEntries(false);
  expect(closedPages).toEqual([]);
  const replacement = pool.getActive()?.provider;
  if (replacement === undefined || replacement === provider)
    throw new Error('expected a replacement page');
  pool.holdWriteUntilServerHoldsLocalEdits(
    replacement,
    owner,
    writeTitle(() => writes.push('held again')),
  );
  const replacementSourceWhenHeld = replacement.document.getText('source').toString();

  const serverSource = () =>
    live.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '';
  await pollUntil(() => serverSource().includes('title: T'), 10_000, 50);

  expect(replacementSourceWhenHeld).toBe('');
  expect(writes).toEqual(['held again']);
  expect(serverSource()).toBe('---\ntitle: T\n---\nTyped body\n');
  expect(provider.document.getText('source').toString()).not.toContain('title');
});

test('a held write on a recycled page that is not reopened tells its owner the page closed and never runs', async () => {
  const { pool, provider, documentPath } = await openLivePageOnServer();
  const closedPages: string[] = [];
  const writes: string[] = [];
  typeParagraph(provider.document, 'Typed body');
  pool.holdWriteUntilServerHoldsLocalEdits(
    provider,
    {},
    {
      write: () => {
        writes.push('written');
        return 'taken';
      },
      pageClosed: () => closedPages.push(documentPath),
    },
  );
  const shown = `await-server-${randomUUID()}.md`;
  pool.open(shown);
  pool.setActive(shown);

  pool.recycleAllEntries(false);

  expect(closedPages).toEqual([documentPath]);
  expect(writes).toEqual([]);
});

test('a held write its owner cannot take yet stays held, so closing its page still tells the owner', async () => {
  const { pool, provider, documentPath } = await openLivePageOnServer();
  const attempts: string[] = [];
  const closedPages: string[] = [];
  typeParagraph(provider.document, 'Typed body');
  pool.holdWriteUntilServerHoldsLocalEdits(
    provider,
    {},
    {
      write: () => {
        attempts.push('declined');
        return 'still-held';
      },
      pageClosed: () => closedPages.push(documentPath),
    },
  );
  await pollUntil(() => attempts.length > 0, 10_000, 50);

  pool.close(documentPath);

  expect(attempts).toEqual(['declined']);
  expect(closedPages).toEqual([documentPath]);
});

test('a first property refused by the pool gate and held until the server holds the typed body lands above it on the server', async () => {
  const { pool, provider, server: live, documentPath } = await openLivePageOnServer();
  provider.document.clientID = HIGHEST_CLIENT_ID;
  const binding = bindFrontmatterDoc(provider, {
    localEditsAwaitServer: () => pool.localEditsAwaitServer(provider),
  });
  try {
    typeParagraph(provider.document, 'Typed body');
    const refused = binding.patch({ title: 'T' });
    pool.holdWriteUntilServerHoldsLocalEdits(provider, {}, writeTitle());

    const serverSource = () =>
      live.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '';
    await pollUntil(() => serverSource().includes('title: T'), 10_000, 50);

    expect(refused.ok ? 'written' : refused.error.code).toBe('NOT_SYNCED');
    expect(serverSource()).toBe('---\ntitle: T\n---\nTyped body\n');
  } finally {
    binding.dispose();
  }
});

async function recycleWithReplayHeldAtItsClaim(
  pool: ProviderPool,
  documentPath: string,
  buffered: Uint8Array,
) {
  await writeReplayOutboxEntry(
    { branch: UNKNOWN_BRANCH_SENTINEL, documentPath, storageScope: localBrainScope() },
    { delta: buffered, fullState: buffered },
  );
  const claim = Promise.withResolvers<void>();
  const actual = await vi.importActual<typeof import('./replay-outbox')>('./replay-outbox');
  vi.mocked(consumeReplayOutboxEntry).mockImplementationOnce(async (key) => {
    await claim.promise;
    return actual.consumeReplayOutboxEntry(key);
  });
  pool.recycleAllEntries(false);
  const replacement = pool.getActive()?.provider;
  if (replacement === undefined) throw new Error('expected a replacement page');
  await pollUntil(() => vi.mocked(consumeReplayOutboxEntry).mock.calls.length > 0, 10_000, 50);
  return { replacement, releaseReplay: () => claim.resolve() };
}

test('a first property held while its recycled page replays unsent typing lands above that typing on the server', async () => {
  const { pool, server: live, documentPath } = await openLivePageOnServer();
  const unsent = new Y.Doc();
  typeParagraph(unsent, 'Typed body');
  const buffered = Y.encodeStateAsUpdate(unsent);
  unsent.destroy();
  const { replacement, releaseReplay } = await recycleWithReplayHeldAtItsClaim(
    pool,
    documentPath,
    buffered,
  );
  const writes: string[] = [];

  const awaitingWhileReplaying = pool.localEditsAwaitServer(replacement);
  pool.holdWriteUntilServerHoldsLocalEdits(
    replacement,
    {},
    writeTitle((page) => writes.push(page.document.getText('source').toString())),
  );
  const writtenWhileReplaying = writes.length > 0;
  releaseReplay();

  const serverDoc = () => live.hocuspocus.documents.get(documentPath);
  await pollUntil(
    () =>
      writes.length > 0 &&
      !pool.hasPendingReplay() &&
      serverHoldsEveryClock(serverDoc(), Y.encodeStateVector(replacement.document)),
    10_000,
    50,
  );

  expect(awaitingWhileReplaying).toBe(true);
  expect(writtenWhileReplaying).toBe(false);
  expect(writes).toEqual(['Typed body\n']);
  expect(serverDoc()?.getText('source').toString()).toBe('---\ntitle: T\n---\nTyped body\n');
});

test('a first property requested during Home waits for the saved deletion to reach the server', async () => {
  const { goToThisComputerHome } = await import(
    '../cloud-web/desktop-window/local-brain-navigation'
  );
  const { resetBrainSwitchForTests } = await import('../cloud-web/brain-switch');
  const { getBrainScope, switchBrainScope } = await import('../lib/brain-scope');
  const { registerBrainSessionRecovery } = await import('../lib/brain-session-ended');
  const actual = await vi.importActual<typeof import('./replay-outbox')>('./replay-outbox');
  const brainId = randomUUID();
  const brainPath = `/this-device/brn_${brainId}`;
  const documentPath = `${randomUUID()}.md`;
  const storageScope = localBrainScope(brainId);
  const live = await createTestServer();
  server = live;
  const peer = await createTestClient(live.port, documentPath, { resetOnCleanup: false });
  const previous = getBrainScope();
  const offline = new Y.Doc();
  let unregister: (() => void) | undefined;
  try {
    peer.ytext.insert(0, 'Obsolete body');
    const serverText = () =>
      live.hocuspocus.documents.get(documentPath)?.getText('source').toString();
    await pollUntil(() => serverText() === 'Obsolete body');
    Y.applyUpdate(offline, Y.encodeStateAsUpdate(peer.doc));
    const baseline = Y.encodeStateVector(offline);
    offline.getText('source').delete(0, peer.ytext.length);
    await writeReplayOutboxEntry(
      { storageScope, documentPath, branch: UNKNOWN_BRANCH_SENTINEL },
      {
        delta: Y.encodeStateAsUpdate(offline, baseline),
        fullState: Y.encodeStateAsUpdate(offline),
      },
    );
    const pagePool = new ProviderPool(3, `${live.wsUrl}/collab`, { storageScope });
    pool = pagePool;
    await seedPoolServerInstanceId(live, pagePool);
    vi.stubGlobal(
      'window',
      Object.assign(Object.create(globalThis), {
        location: new URL(brainPath, 'http://localhost'),
        okDesktop: { platform: 'darwin' },
      }),
    );
    switchBrainScope({ brainPath });
    unregister = registerBrainSessionRecovery({
      save: (_, departure) => pagePool.prepareForNavigation(departure),
      resume: () => pagePool.resumeAccountSession(),
    });
    const entry = pagePool.open(documentPath);
    if (entry?.kind !== 'active') throw new Error('Expected an active page');
    pagePool.setActive(documentPath);
    const { provider } = entry;
    const savedDeletionRead = Promise.withResolvers<boolean>();
    const release = Promise.withResolvers<void>();
    const read = replayOutbox.readReplayOutboxEntry;
    vi.mocked(consumeReplayOutboxEntry).mockImplementationOnce(async (key) => {
      await release.promise;
      return actual.consumeReplayOutboxEntry(key);
    });
    const pending = vi
      .spyOn(replayOutbox, 'readReplayOutboxEntry')
      .mockImplementationOnce(async (key) => {
        const beforeSync = !entry.hasSynced;
        const row = await read(key);
        savedDeletionRead.resolve(beforeSync && row !== null);
        await release.promise;
        return row;
      });
    const router = { state: { location: { pathname: brainPath } }, navigate: async () => {} };
    const home = goToThisComputerHome(router as ShellRouter);
    const atDispatch: (string | undefined)[] = [];
    const readDeadline = new AbortController();
    try {
      const sawSavedDeletionBeforeSync = await Promise.race([
        savedDeletionRead.promise,
        wait(5000, undefined, { signal: readDeadline.signal }).then(() => {
          throw new Error('Timed out waiting for Home to read the replay outbox');
        }),
      ]).finally(() => readDeadline.abort());
      expect(sawSavedDeletionBeforeSync).toBe(true);
      const source = provider.document.getText('source');
      await pollUntil(() => provider.isSynced && source.toString() === 'Obsolete body');
      typeParagraph(provider.document, 'Receipt witness');
      expect(pagePool.localEditsAwaitServer(provider)).toBe(true);
      pagePool.holdWriteUntilServerHoldsLocalEdits(
        provider,
        {},
        writeTitle(() => {
          atDispatch.push(serverText());
        }),
      );
      expect(atDispatch).toEqual([]);
      await pollUntil(
        () => source.toString().includes('Receipt witness') && provider.unsyncedChanges === 0,
      );
    } finally {
      release.resolve();
      await home.finally(() => pending.mockRestore());
    }
    await pollUntil(() => {
      const text = serverText();
      return text?.includes('title: T') === true && !text.includes('Obsolete body');
    });
    expect(atDispatch).toHaveLength(1);
    expect(atDispatch[0]).toContain('Receipt witness');
    expect(atDispatch[0], 'server text when the first property was dispatched').not.toContain(
      'Obsolete body',
    );
  } finally {
    unregister?.();
    pool?.session.dispose();
    pool?.dispose();
    pool = undefined;
    resetBrainSwitchForTests();
    switchBrainScope(previous);
    vi.unstubAllGlobals();
    offline.destroy();
    await peer.cleanup();
  }
});

test('a first property held while its recycled page replays typing the server already holds is written when the replay ends', async () => {
  const { pool, provider, server: live, documentPath } = await openLivePageOnServer();
  typeParagraph(provider.document, 'Typed body');
  await pollUntil(() => !pool.localEditsAwaitServer(provider), 10_000, 50);
  const buffered = Y.encodeStateAsUpdate(provider.document);
  const { replacement, releaseReplay } = await recycleWithReplayHeldAtItsClaim(
    pool,
    documentPath,
    buffered,
  );
  const writes: string[] = [];
  pool.holdWriteUntilServerHoldsLocalEdits(
    replacement,
    {},
    writeTitle((page) => writes.push(page.document.getText('source').toString())),
  );
  const writtenWhileReplaying = writes.length > 0;

  releaseReplay();
  await pollUntil(() => !pool.hasPendingReplay(), 10_000, 50);

  expect(writtenWhileReplaying).toBe(false);
  expect(writes).toEqual(['Typed body\n']);
  const serverSource = () =>
    live.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '';
  await pollUntil(() => serverSource().includes('title: T'), 10_000, 50);
  expect(serverSource()).toBe('---\ntitle: T\n---\nTyped body\n');
});

test('a first property held while its recycled page replays unsent typing is written once the server holds that typing, while the replay is still saving on this device', async () => {
  const { pool, server: live, documentPath } = await openLivePageOnServer();
  const unsent = new Y.Doc();
  typeParagraph(unsent, 'Typed body');
  const buffered = Y.encodeStateAsUpdate(unsent);
  unsent.destroy();
  const { replacement, releaseReplay } = await recycleWithReplayHeldAtItsClaim(
    pool,
    documentPath,
    buffered,
  );
  await pollUntil(() => (pool.entries.get(documentPath)?.persistence ?? null) !== null, 10_000, 50);
  const persistence = pool.entries.get(documentPath)?.persistence;
  if (persistence === undefined || persistence === null)
    throw new Error('expected the replacement page to save on this device');
  const localSave = Promise.withResolvers<FullStateFlush>();
  vi.spyOn(persistence, 'flushFullState').mockImplementation(() => localSave.promise);
  const writes: { source: string; replaySaving: boolean }[] = [];
  pool.holdWriteUntilServerHoldsLocalEdits(
    replacement,
    {},
    writeTitle((page) =>
      writes.push({
        source: page.document.getText('source').toString(),
        replaySaving: pool.hasPendingReplay(),
      }),
    ),
  );

  try {
    releaseReplay();
    const serverSource = () =>
      live.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '';
    await pollUntil(() => serverSource().includes('title: T'), 10_000, 50);

    expect(writes).toEqual([{ source: 'Typed body\n', replaySaving: true }]);
    expect(serverSource()).toBe('---\ntitle: T\n---\nTyped body\n');
  } finally {
    localSave.resolve('loaded-into-document');
    await pollUntil(() => !pool.hasPendingReplay(), 10_000, 50);
  }
});
