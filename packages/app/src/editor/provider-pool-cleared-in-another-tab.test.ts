import { randomUUID } from 'node:crypto';
import { COLLABORATION_REJECTION, LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { readCopyRows, writeRowsAsAnotherTab } from './another-tab-copy.test-helper';
import {
  clientPersistenceDbName,
  peekStoredLineageEpoch,
  UNKNOWN_BRANCH_SENTINEL,
} from './client-persistence';
import { ProviderPool } from './provider-pool.test-helper';
import { readRecoveredEdits } from './recovered-edits';
import { showRecoveredEdit, showRecoveryFailure } from './recovered-edits-notice';
import { cloudBrainScope } from './stored-names.test-helper';
import { __resetSyncPromiseCache } from './sync-promise';

vi.mock('./recovered-edits-notice', () => ({
  showRecoveredEdit: vi.fn(),
  showRecoveryFailure: vi.fn(),
}));

const namespace = 'https://cloud.example.com/projects/cleared-in-another-tab';
const ACCOUNT = 'account-a';
const pools: ProviderPool[] = [];

type ActiveEntry = Extract<NonNullable<ReturnType<ProviderPool['open']>>, { kind: 'active' }>;

function openTab(peeks: Promise<string | null>[] = []): ProviderPool {
  const pool = new ProviderPool(10, 'ws://127.0.0.1:1/collab', {
    accountId: ACCOUNT,
    storageNamespace: namespace,
    peekStoredLineageEpoch: (args) => {
      const peek = peekStoredLineageEpoch(args);
      peeks.push(peek);
      return peek;
    },
  });
  pools.push(pool);
  pool.setTabIdentity({ principalId: ACCOUNT, tabSessionId: randomUUID() });
  pool.setExpectedServerInstanceId('server-one');
  return pool;
}

function activeEntry(entry: ReturnType<ProviderPool['open']>): ActiveEntry {
  if (entry?.kind !== 'active') throw new Error('expected an active pool entry');
  return entry;
}

function serverPage(text: string, lineage = 'lineage-one'): Uint8Array {
  const server = new Y.Doc();
  server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, lineage);
  server.getText('source').insert(0, text);
  const state = Y.encodeStateAsUpdate(server);
  server.destroy();
  return state;
}

async function openSyncedPage(pool: ProviderPool, docName: string, page: Uint8Array) {
  const entry = activeEntry(pool.open(docName));
  entry.observerCleanup = () => {};
  Y.applyUpdate(entry.provider.document, page, entry.provider);
  entry.provider.unsyncedChanges = 0;
  entry.provider.emit('synced', { state: true });
  await expect.poll(() => entry.persistence).not.toBeNull();
  await expect(entry.persistence?.whenSynced).resolves.toBe('loaded');
  return entry;
}

function localDatabaseName(docName: string): string {
  const name = clientPersistenceDbName({
    accountId: ACCOUNT,
    storageScope: cloudBrainScope(ACCOUNT),
    branch: UNKNOWN_BRANCH_SENTINEL,
    serverInstanceId: 'server-one',
    docName,
  });
  if (name === undefined) throw new Error('expected a local copy name');
  return name;
}

async function localDatabaseExists(docName: string): Promise<boolean> {
  return (await indexedDB.databases()).some(({ name }) => name === localDatabaseName(docName));
}

function recreateCopyAsAnotherTab(docName: string, page: Uint8Array): Promise<void> {
  return writeRowsAsAnotherTab(localDatabaseName(docName), [page]);
}

function recoveryEvents(event: string, docName: string): () => Record<string, unknown>[] {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  onTestFinished(() => warn.mockRestore());
  return () =>
    warn.mock.calls
      .map(([line]: unknown[]) => line)
      .filter(
        (line): line is string => typeof line === 'string' && line.includes(`"event":"${event}"`),
      )
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((record) => record.docName === docName);
}

function recoveredMarkdown(): string[] {
  return vi.mocked(showRecoveredEdit).mock.calls.map(([, edit]) => edit.markdown);
}

function recoveredReasons(): (string | undefined)[] {
  return vi.mocked(showRecoveredEdit).mock.calls.map(([, edit]) => edit.reason);
}

async function storedText(docName: string): Promise<string> {
  const rows = await readCopyRows(localDatabaseName(docName));
  const stored = new Y.Doc();
  try {
    for (const row of rows) Y.applyUpdate(stored, row);
    return stored.getText('source').toString();
  } finally {
    stored.destroy();
  }
}

function teardownOutcome(entry: ActiveEntry): () => 'destroyed' | 'failure-notice' | 'pending' {
  let destroyed = false;
  entry.provider.on('destroy', () => {
    destroyed = true;
  });
  return () => {
    if (vi.mocked(showRecoveryFailure).mock.calls.length > 0) return 'failure-notice';
    return destroyed ? 'destroyed' : 'pending';
  };
}

afterEach(() => {
  __resetSyncPromiseCache();
  vi.mocked(showRecoveryFailure).mockClear();
  vi.mocked(showRecoveredEdit).mockClear();
  for (const pool of pools.splice(0)) pool.dispose();
});

test('a page whose local copy another tab cleared closes with unsent edits without a failure notice', async () => {
  const docName = `page-${randomUUID()}`;
  const page = serverPage('Saved line.\n');
  const thisTab = openTab();
  const otherTab = openTab();
  const mine = await openSyncedPage(thisTab, docName, page);
  await openSyncedPage(otherTab, docName, page);

  await otherTab.closeAndClearPersistence(docName, true);
  expect(await localDatabaseExists(docName)).toBe(false);

  expect(() => mine.provider.document.getText('source').insert(0, 'Unsent line.\n')).not.toThrow();
  mine.provider.unsyncedChanges = 1;
  const outcome = teardownOutcome(mine);
  thisTab.close(docName);

  await expect.poll(outcome).not.toBe('pending');
  expect(outcome()).toBe('destroyed');
  expect(await storedText(docName)).toBe('Unsent line.\nSaved line.\n');
});

test('the navigation save finishes for a page with nothing unsent whose local copy another tab cleared', async () => {
  const docName = `page-${randomUUID()}`;
  const page = serverPage('Saved line.\n');
  const thisTab = openTab();
  const otherTab = openTab();
  await openSyncedPage(thisTab, docName, page);
  await openSyncedPage(otherTab, docName, page);

  await otherTab.closeAndClearPersistence(docName, true);

  await expect(thisTab.prepareForNavigation()).resolves.toBeUndefined();
  expect(await storedText(docName)).toBe('Saved line.\n');
});

test('closing a page with unsent edits after another tab recreated its copy for a new page version keeps them as a recovered edit', async () => {
  const docName = `page-${randomUUID()}`;
  const page = serverPage('Saved line.\n');
  const thisTab = openTab();
  const otherTab = openTab();
  const mine = await openSyncedPage(thisTab, docName, page);
  await openSyncedPage(otherTab, docName, page);
  await otherTab.closeAndClearPersistence(docName, true);
  await recreateCopyAsAnotherTab(docName, serverPage('New version.\n', 'lineage-two'));
  const lineageMismatches = recoveryEvents('ok-doc-lineage-mismatch', docName);

  mine.provider.document.getText('source').insert(0, 'Unsent line.\n');
  mine.provider.unsyncedChanges = 1;
  const outcome = teardownOutcome(mine);
  thisTab.close(docName);

  await expect.poll(outcome).not.toBe('pending');
  expect(outcome()).toBe('destroyed');
  expect(recoveredMarkdown()).toEqual(['Unsent line.\nSaved line.\n']);
  expect(recoveredReasons()).toEqual(['document-changed']);
  expect(lineageMismatches()).toMatchObject([
    { docName, via: 'teardown', staleEpoch: 'lineage-two', liveEpoch: 'lineage-one' },
  ]);
  expect(await storedText(docName)).toBe('New version.\n');
});

test.each([
  { unsent: false, recovered: [], reasons: [] },
  { unsent: true, recovered: ['Unsent line.\nSaved line.\n'], reasons: ['document-changed'] },
])(
  'the navigation save finishes after another tab recreated the copy for a new page version (unsent edits: $unsent)',
  async ({ unsent, recovered, reasons }) => {
    const docName = `page-${randomUUID()}`;
    const page = serverPage('Saved line.\n');
    const thisTab = openTab();
    const otherTab = openTab();
    const mine = await openSyncedPage(thisTab, docName, page);
    await openSyncedPage(otherTab, docName, page);
    await otherTab.closeAndClearPersistence(docName, true);
    await recreateCopyAsAnotherTab(docName, serverPage('New version.\n', 'lineage-two'));
    const lineageMismatches = recoveryEvents('ok-doc-lineage-mismatch', docName);
    if (unsent) {
      mine.provider.document.getText('source').insert(0, 'Unsent line.\n');
      mine.provider.unsyncedChanges = 1;
    }

    await expect(thisTab.prepareForNavigation()).resolves.toBeUndefined();

    expect(recoveredMarkdown()).toEqual(recovered);
    expect(recoveredReasons()).toEqual(reasons);
    expect(lineageMismatches()).toMatchObject([{ docName, via: 'navigation' }]);
    expect(await storedText(docName)).toBe('New version.\n');
  },
);

test('navigation recovery observes only its page when another page finishes tearing down', async () => {
  const docName = `page-${randomUUID()}`;
  const previousDocName = `previous-${randomUUID()}`;
  const page = serverPage('Saved line.\n');
  const previousTab = openTab();
  const thisTab = openTab();
  const otherTab = openTab();
  const previous = await openSyncedPage(previousTab, previousDocName, page);
  const mine = await openSyncedPage(thisTab, docName, page);
  await expect.poll(() => previous.serverCopyStored).toBe(true);
  await expect.poll(() => mine.serverCopyStored).toBe(true);
  for (const name of [previousDocName, docName]) {
    const other = await openSyncedPage(otherTab, name, page);
    await expect.poll(() => other.serverCopyStored).toBe(true);
    await otherTab.closeAndClearPersistence(name, true);
    await recreateCopyAsAnotherTab(name, serverPage('New version.\n', 'lineage-two'));
  }

  previousTab.dispose();
  const lineageMismatches = recoveryEvents('ok-doc-lineage-mismatch', docName);
  await expect
    .poll(() =>
      vi
        .mocked(console.warn)
        .mock.calls.some(
          ([line]: unknown[]) =>
            typeof line === 'string' &&
            line.includes(`"docName":"${previousDocName}"`) &&
            line.includes('"via":"teardown"'),
        ),
    )
    .toBe(true);

  await expect(thisTab.prepareForNavigation()).resolves.toBeUndefined();

  expect(lineageMismatches()).toMatchObject([{ docName, via: 'navigation' }]);
  expect(await storedText(docName)).toBe('New version.\n');
});

test('a page whose edits the server refused keeps them as one recovery copy, and its stored copy stays the saved page after another tab clears and reopens it', async () => {
  const docName = `page-${randomUUID()}`;
  const page = serverPage('Saved line.\n');
  const thisTab = openTab();
  const otherTab = openTab();
  const mine = await openSyncedPage(thisTab, docName, page);
  await openSyncedPage(otherTab, docName, page);
  mine.provider.emit('synced', { state: true });
  mine.provider.document.getText('source').insert(0, 'Refused line.\n');
  mine.provider.unsyncedChanges = 1;
  mine.provider.emit('authenticationFailed', {
    reason: COLLABORATION_REJECTION.editAccessRequired,
  });

  await reopenedAfter(thisTab, docName, mine);
  const shown = vi
    .mocked(showRecoveredEdit)
    .mock.calls.map(([, edit]) => edit)
    .filter((edit) => edit.docName === docName);
  expect([
    ...new Map(shown.map((edit) => [edit.id, [edit.reason, edit.markdown]])).values(),
  ]).toEqual([['edit-refused', 'Refused line.\nSaved line.\n']]);
  await otherTab.closeAndClearPersistence(docName, true);
  await openSyncedPage(otherTab, docName, page);
  await expect(thisTab.prepareForNavigation()).resolves.toBeUndefined();
  expect(await storedText(docName)).toBe('Saved line.\n');
});

test('a page refused while its copy is still being checked never writes the refused text into the copy', async () => {
  const docName = `page-${randomUUID()}`;
  const page = serverPage('Saved line.\n');
  const { promise: peekGate, resolve: releasePeek } = Promise.withResolvers<void>();
  const refusedTab = new ProviderPool(10, 'ws://127.0.0.1:1/collab', {
    accountId: ACCOUNT,
    storageNamespace: namespace,
    peekStoredLineageEpoch: async (args) => {
      await peekGate;
      return peekStoredLineageEpoch(args);
    },
  });
  pools.push(refusedTab);
  refusedTab.setTabIdentity({ principalId: ACCOUNT, tabSessionId: randomUUID() });
  refusedTab.setExpectedServerInstanceId('server-one');
  const attachFailures = recoveryEvents('ok-client-persistence-attach-failed', docName);
  const mine = activeEntry(refusedTab.open(docName));
  mine.observerCleanup = () => {};
  expect(mine.persistence).toBeNull();
  Y.applyUpdate(mine.provider.document, page, mine.provider);
  mine.provider.unsyncedChanges = 0;
  mine.provider.emit('synced', { state: true });
  await openSyncedPage(openTab(), docName, page);
  mine.provider.emit('synced', { state: true });
  mine.provider.document.getText('source').insert(0, 'Refused line.\n');
  mine.provider.unsyncedChanges = 1;
  mine.provider.emit('authenticationFailed', {
    reason: COLLABORATION_REJECTION.editAccessRequired,
  });
  expect(mine.persistence).toBeNull();

  releasePeek();
  await mine.persistenceAttachTask;
  expect(attachFailures().filter((event) => event.phase === 'peek')).toEqual([]);
  await reopenedAfter(refusedTab, docName, mine);
  expect(recoveredMarkdown()).toContain('Refused line.\nSaved line.\n');
  await expect(refusedTab.prepareForNavigation()).resolves.toBeUndefined();
  expect(await storedText(docName)).not.toContain('Refused line.');
});

async function recoveredUnsentLine(): Promise<boolean> {
  const edits = await readRecoveredEdits({
    namespace,
    accountId: ACCOUNT,
    storageScope: cloudBrainScope(ACCOUNT),
  });
  return edits.some((edit) => edit.markdown.split('\n').includes('Unsent.'));
}

function pageLines(entry: ActiveEntry): string[] {
  return entry.provider.document.getText('source').toString().split('\n').filter(Boolean).sort();
}

function receiveNewVersion(entry: ActiveEntry) {
  entry.observerCleanup = () => {};
  Y.applyUpdate(entry.provider.document, serverPage('New.\n', 'lineage-two'), entry.provider);
  entry.provider.unsyncedChanges = 0;
  entry.provider.emit('synced', { state: true });
}

async function reopenedAfter(pool: ProviderPool, docName: string, previous: ActiveEntry) {
  await expect.poll(() => pool.entries.get(docName)?.provider).not.toBe(previous.provider);
  return activeEntry(pool.entries.get(docName) ?? null);
}

async function closeWithUnsentLine(pool: ProviderPool, docName: string, entry: ActiveEntry) {
  entry.provider.document.getText('source').insert(0, 'Unsent.\n');
  entry.provider.unsyncedChanges = 1;
  const outcome = teardownOutcome(entry);
  pool.close(docName);
  await expect.poll(outcome).not.toBe('pending');
  expect(await storedText(docName)).toBe('Unsent.\nOld.\n');
}

test("a tab that reopens a page on its new version keeps a stale tab's write out of the page and recovers it", async () => {
  const docName = `page-${randomUUID()}`;
  const page = serverPage('Old.\n');
  const peeks: Promise<string | null>[] = [];
  const thisTab = openTab();
  const otherTab = openTab(peeks);
  const mine = await openSyncedPage(thisTab, docName, page);
  const theirs = await openSyncedPage(otherTab, docName, page);
  const lineageMismatches = recoveryEvents('ok-doc-lineage-mismatch', docName);

  theirs.provider.emit('authenticationFailed', { reason: 'doc-lineage-mismatch' });
  const reopened = await reopenedAfter(otherTab, docName, theirs);
  await expect.poll(() => peeks.length).toBe(1);
  await expect(peeks[0]).resolves.toBeNull();
  await expect.poll(() => reopened.persistence).not.toBeNull();
  await expect(reopened.persistence?.whenSynced).resolves.toBe('loaded');
  expect(reopened.hasSynced).toBe(false);
  await closeWithUnsentLine(thisTab, docName, mine);
  receiveNewVersion(reopened);

  await expect.poll(recoveredUnsentLine).toBe(true);
  const clean = await reopenedAfter(otherTab, docName, reopened);
  receiveNewVersion(clean);
  await expect.poll(() => clean.serverCopyStored).toBe(true);
  expect(pageLines(clean)).toEqual(['New.']);
  expect(await storedText(docName)).toBe('New.\n');
  expect(lineageMismatches()).toContainEqual(
    expect.objectContaining({
      via: 'backfill',
      staleEpoch: 'lineage-one',
      liveEpoch: 'lineage-two',
    }),
  );
});

test("a tab that opens a page from its recorded version keeps a stale tab's later write out of the page and recovers it", async () => {
  const docName = `page-${randomUUID()}`;
  const page = serverPage('Old.\n');
  const staleTab = openTab();
  const movedTab = openTab();
  const stale = await openSyncedPage(staleTab, docName, page);
  const moved = await openSyncedPage(movedTab, docName, page);
  moved.provider.emit('authenticationFailed', { reason: 'doc-lineage-mismatch' });
  const onNewVersion = await reopenedAfter(movedTab, docName, moved);
  receiveNewVersion(onNewVersion);
  await expect.poll(() => onNewVersion.serverCopyStored).toBe(true);
  await movedTab.closeAndClearPersistence(docName, true);
  const lineageMismatches = recoveryEvents('ok-doc-lineage-mismatch', docName);

  const laterTab = openTab();
  const later = activeEntry(laterTab.open(docName));
  expect(later.persistence).not.toBeNull();
  await expect(later.persistence?.whenSynced).resolves.toBe('loaded');
  await closeWithUnsentLine(staleTab, docName, stale);
  receiveNewVersion(later);

  await expect.poll(recoveredUnsentLine).toBe(true);
  const clean = await reopenedAfter(laterTab, docName, later);
  receiveNewVersion(clean);
  await expect.poll(() => clean.serverCopyStored).toBe(true);
  expect(pageLines(clean)).toEqual(['New.']);
  expect(await storedText(docName)).toBe('New.\n');
  expect(lineageMismatches()).toContainEqual(
    expect.objectContaining({
      via: 'backfill',
      staleEpoch: 'lineage-one',
      liveEpoch: 'lineage-two',
    }),
  );
});
