import { randomUUID } from 'node:crypto';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { toast, toastId } from '@/lib/toast';
import { listedDocumentEditorKind } from '../components/document-editor-kind';
import { brainCapabilities, setBrowserBrainId } from '../lib/brain-capabilities';
import { createClientPersistence, UNKNOWN_BRANCH_SENTINEL } from './client-persistence';
import { markdownOfFragment } from './fragment-markdown';
import {
  __resetPageListCacheForTests,
  invalidatePageListCache,
  setPageListCache,
} from './page-list-cache';
import { ProviderPool } from './provider-pool.test-helper';
import {
  type RecoveredEditToastProps,
  shownRecoveredEditToast,
} from './recovered-edit-toast.test-helper';
import { type RecoveredEdit, readRecoveredEdits } from './recovered-edits';
import { cloudBrainScope } from './stored-names.test-helper';

const CLOUD_BRAIN_PATH = '/projects/8e2f4a61-93c7-4d0b-b5a2-7c1e9f3d6b48/';

vi.mock('../lib/brain-capabilities', async (original) => {
  const actual = await original<typeof import('../lib/brain-capabilities')>();
  return {
    ...actual,
    brainCapabilities: (windowLike?: Parameters<typeof actual.brainCapabilities>[0]) =>
      actual.brainCapabilities(windowLike ?? { location: { pathname: CLOUD_BRAIN_PATH } }),
  };
});
vi.mock('@/lib/toast', { spy: true });
vi.mock('./recovered-edits-save', async (original) => ({
  ...(await original<typeof import('./recovered-edits-save')>()),
  recoveryDocumentCreation: vi.fn(() => ({ editorOpenByteLimit: null })),
  saveRecoveredEditAsDocument: vi.fn(),
}));
vi.mock('../lib/documents-events', () => ({ emitDocumentsChanged: vi.fn() }));
const storedRead = vi.hoisted(() => ({
  held: null as Promise<void> | null,
  onRead: () => {},
  release: () => {},
  pending: null as Promise<unknown> | null,
}));
vi.mock('./recovered-edits', async (original) => {
  const actual = await original<typeof import('./recovered-edits')>();
  return {
    ...actual,
    readStoredDocument: async (...args: Parameters<typeof actual.readStoredDocument>) => {
      storedRead.onRead();
      if (storedRead.held !== null) await storedRead.held;
      return actual.readStoredDocument(...args);
    },
  };
});
vi.mock('../lib/doc-hash', () => ({
  hashFromDocPath: (path: string) => `#/${path}`,
  navigateToHash: vi.fn(),
}));

const scope = {
  namespace: '8e2f4a61-93c7-4d0b-b5a2-7c1e9f3d6b48',
  accountId: 'member-a',
  storageScope: cloudBrainScope('member-a', '8e2f4a61-93c7-4d0b-b5a2-7c1e9f3d6b48'),
};
const pools: ProviderPool[] = [];

afterEach(async () => {
  storedRead.held = null;
  storedRead.onRead = () => {};
  storedRead.release();
  storedRead.release = () => {};
  const pending = storedRead.pending;
  storedRead.pending = null;
  await pending?.catch(() => {});
  vi.mocked(toast.show).mockReset();
  for (const pool of pools.splice(0)) {
    for (const documentPath of pool.entries.keys())
      await pool.closeAndClearPersistence(documentPath).catch(() => {});
    pool.dispose();
  }
  __resetPageListCacheForTests();
  setBrowserBrainId(null);
  vi.restoreAllMocks();
  toast.clearAll();
  vi.clearAllMocks();
});

type ToastProps = RecoveredEditToastProps;

interface Download {
  fileName: string;
  type: string;
  text: string;
}

function makePool(serverInstanceId: string | null) {
  const pool = new ProviderPool(3, 'ws://localhost:1/collab', {
    storageNamespace: scope.namespace,
    accountId: scope.accountId,
    storageScope: scope.storageScope,
  });
  pools.push(pool);
  pool.setExpectedServerInstanceId(serverInstanceId);
  return pool;
}

function setListing(textDocuments: readonly string[]) {
  setPageListCache({
    pages: new Set(textDocuments),
    pageExtensions: new Map(textDocuments.map((documentPath) => [documentPath, ''])),
    filePaths: new Set(),
    assetPaths: new Set(),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
  });
}

function setDocumentListing(documentPath: string, docExt: '' | '.md') {
  setPageListCache({
    pages: new Set([documentPath]),
    pageExtensions: new Map([[documentPath, docExt]]),
    filePaths: new Set(),
    assetPaths: new Set(),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
  });
}

function openListed(pool: ProviderPool, documentPath: string) {
  setListing([documentPath]);
  expect(listedDocumentEditorKind(documentPath)).toBe('text');
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('Expected active entry');
  entry.observerCleanup = () => {};
  return entry;
}

function settle(entry: ReturnType<typeof openListed>, text: string, epoch: string) {
  entry.provider.document.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, epoch);
  entry.provider.document.getText('source').insert(0, text);
  entry.provider.unsyncedChanges = 0;
  entry.provider.synced = true;
}

function unlist() {
  setListing([]);
}

test('a project scope transition preserves the kind of pending text-document edits', async () => {
  const pool = makePool('server-1');
  const documentPath = `${randomUUID()}/Makefile`;
  const entry = openListed(pool, documentPath);
  settle(entry, SEED.Makefile, 'live-epoch');
  entry.provider.document.getText('source').insert(SEED.Makefile.length, 'unsent edit\n');

  expect(entry.editorKind).toBe('text');

  invalidatePageListCache();
  pool.close(documentPath);

  expect(entry.editorKind).toBe('text');
  expect(await copyHolding(documentPath, `${SEED.Makefile}unsent edit\n`)).toMatchObject({
    editorKind: 'text',
  });
});

test('a fresh listing replaces an editor kind retained through invalidation', () => {
  const pool = makePool('server-1');
  const documentPath = `${randomUUID()}/Makefile`;
  const entry = openListed(pool, documentPath);

  expect(entry.editorKind).toBe('text');

  invalidatePageListCache();
  expect(entry.editorKind).toBe('text');
  setBrowserBrainId(randomUUID());

  setPageListCache({
    pages: new Set([documentPath]),
    pageExtensions: new Map([[documentPath, '.md']]),
    filePaths: new Set(),
    assetPaths: new Set(),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
  });

  expect(entry.editorKind).toBe('markdown');
});

test.each([
  {
    documentPath: `${randomUUID()}/Makefile`,
    initialExt: '' as const,
    initialKind: 'text' as const,
    replacementExt: '.md' as const,
    replacementKind: 'markdown' as const,
  },
  {
    documentPath: `${randomUUID()}/README`,
    initialExt: '.md' as const,
    initialKind: 'markdown' as const,
    replacementExt: '' as const,
    replacementKind: 'text' as const,
  },
])(
  'a same-scope $initialKind lineage stays $initialKind when the listing changes to $replacementKind',
  ({ documentPath, initialExt, initialKind, replacementExt, replacementKind }) => {
    const pool = makePool('server-1');
    setDocumentListing(documentPath, initialExt);
    expect(listedDocumentEditorKind(documentPath)).toBe(initialKind);
    const entry = pool.open(documentPath);
    if (entry?.kind !== 'active') throw new Error('Expected active entry');

    expect(entry.editorKind).toBe(initialKind);
    setDocumentListing(documentPath, replacementExt);

    expect(listedDocumentEditorKind(documentPath)).toBe(replacementKind);
    expect(entry.editorKind).toBe(initialKind);
  },
);

test('a fresh same-scope listing fills an unresolved editor kind', () => {
  const pool = makePool('server-1');
  const documentPath = `${randomUUID()}/Makefile`;
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('Expected active entry');

  expect(entry.editorKind).toBeUndefined();
  setDocumentListing(documentPath, '');

  expect(entry.editorKind).toBe('text');
});

test('a recovery keeps the starting text kind while a fresh listing arrives', async () => {
  const pool = makePool(null);
  const documentPath = `${randomUUID()}/Makefile`;
  const entry = openListed(pool, documentPath);
  settle(entry, SEED.Makefile, 'live-epoch');
  entry.provider.document.getText('source').insert(SEED.Makefile.length, 'unsent edit\n');
  const { promise, resolve: releaseSnapshotWrite } = Promise.withResolvers<void>();
  entry.serverSnapshotWrite = promise;

  const preservation = pool.preservePendingEdits(documentPath, 'merge-unavailable');
  await Promise.resolve();
  setBrowserBrainId(randomUUID());
  setPageListCache({
    pages: new Set([documentPath]),
    pageExtensions: new Map([[documentPath, '.md']]),
    filePaths: new Set(),
    assetPaths: new Set(),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
  });
  expect(entry.editorKind).toBe('markdown');

  releaseSnapshotWrite();
  await preservation;

  expect(await copyHolding(documentPath, `${SEED.Makefile}unsent edit\n`)).toMatchObject({
    editorKind: 'text',
    branch: UNKNOWN_BRANCH_SENTINEL,
    reason: 'merge-unavailable',
  });
});

test('a lineage mismatch followed by a content-equal successful listing refresh restores the text kind', async () => {
  const pool = makePool(null);
  const documentPath = `${randomUUID()}/Makefile`;
  const entry = openListed(pool, documentPath);
  settle(entry, SEED.Makefile, 'retired-epoch');

  entry.provider.permissionDeniedHandler('doc-lineage-mismatch');
  await vi.waitFor(() => {
    expect(pool.peek(documentPath)).not.toBeNull();
    expect(pool.peek(documentPath)).not.toBe(entry);
  });
  const reopened = pool.peek(documentPath);
  if (reopened?.kind !== 'active') throw new Error('Expected the document to reopen');
  reopened.observerCleanup = () => {};
  expect(reopened.editorKind).toBeUndefined();

  setListing([documentPath]);
  expect(reopened.editorKind).toBe('text');

  settle(reopened, SEED.Makefile, 'live-epoch');
  unlist();
  reopened.provider.document.getText('source').insert(SEED.Makefile.length, 'unsent edit\n');
  pool.close(documentPath);

  const copy = await copyHolding(documentPath, `${SEED.Makefile}unsent edit\n`);
  expect(copy.editorKind).toBe('text');
  const downloaded = await downloadThrough(shownToast(copy.id));
  expect(downloaded.fileName).toBe('Makefile-unsaved');
});

async function copyHolding(documentPath: string, markdown: string): Promise<RecoveredEdit> {
  await vi.waitFor(async () =>
    expect(
      (await readRecoveredEdits(scope))
        .filter((copy) => copy.documentPath === documentPath)
        .map((copy) => copy.markdown),
    ).toContain(markdown),
  );
  const copies = (await readRecoveredEdits(scope)).filter(
    (copy) => copy.documentPath === documentPath && copy.markdown === markdown,
  );
  expect(copies).toHaveLength(1);
  const [copy] = copies as [RecoveredEdit];
  return copy;
}

const shownToast = shownRecoveredEditToast;

async function downloadThrough(props: ToastProps): Promise<Download> {
  const anchors: { download: string }[] = [];
  const blobs: Blob[] = [];
  vi.stubGlobal('document', {
    createElement: () => {
      const anchor = { href: '', download: '', click: () => anchors.push(anchor), remove() {} };
      return anchor;
    },
    body: { appendChild() {} },
  });
  const create = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    if (blob instanceof Blob) blobs.push(blob);
    return 'blob:recovery-copy';
  });
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  try {
    props.onDownload();
  } finally {
    vi.unstubAllGlobals();
    create.mockRestore();
    revoke.mockRestore();
  }
  expect(anchors).toHaveLength(1);
  expect(blobs).toHaveLength(1);
  const [anchor] = anchors;
  const [blob] = blobs;
  if (!anchor || !blob) throw new Error('the recovery copy was not downloaded');
  return { fileName: anchor.download, type: blob.type, text: await blob.text() };
}

const SEED = { 'config.json': '{"a":1}\n', Makefile: 'all:\n\techo hi\n' } as const;
const OWN_NAME_DOWNLOAD = { 'config.json': 'config-unsaved.json', Makefile: 'Makefile-unsaved' };

const producers = {
  'its tab closes with no local cache': async (
    leaf: keyof typeof SEED,
  ): Promise<{ documentPath: string; markdown: string }> => {
    const pool = makePool(null);
    const documentPath = `${randomUUID()}/${leaf}`;
    const entry = openListed(pool, documentPath);
    settle(entry, SEED[leaf], 'live-epoch');
    unlist();
    entry.provider.document.getText('source').insert(SEED[leaf].length, 'unsent edit\n');
    expect(entry.persistence).toBeNull();
    pool.close(documentPath);
    return { documentPath, markdown: `${SEED[leaf]}unsent edit\n` };
  },
  'removed with a newer stored copy': async (leaf: keyof typeof SEED) => {
    const pool = makePool('server-one');
    const documentPath = `${randomUUID()}/${leaf}`;
    const entry = openListed(pool, documentPath);
    settle(entry, SEED[leaf], 'live-epoch');
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    await entry.persistence?.whenSynced;
    const otherTab = new Y.Doc();
    Y.applyUpdate(otherTab, Y.encodeStateAsUpdate(entry.provider.document));
    const stored = createClientPersistence({
      ...scope,
      branch: entry.persistenceBranch,
      serverInstanceId: 'server-one',
      documentPath,
      doc: otherTab,
    });
    await stored.whenSynced;
    otherTab.getText('source').insert(SEED[leaf].length, 'other tab edit\n');
    expect(otherTab.getMap('lifecycle').get(LINEAGE_EPOCH_KEY)).toBe(
      entry.provider.document.getMap('lifecycle').get(LINEAGE_EPOCH_KEY),
    );
    await stored.flushFullState();
    await stored.destroy();
    otherTab.destroy();
    unlist();
    await pool.closeAndClearPersistence(documentPath, false, 'document-deleted');
    return { documentPath, markdown: `${SEED[leaf]}other tab edit\n` };
  },
  'removed with buffered edits': async (leaf: keyof typeof SEED) => {
    const pool = makePool('server-one');
    const documentPath = `${randomUUID()}/${leaf}`;
    const entry = openListed(pool, documentPath);
    settle(entry, SEED[leaf], 'live-epoch');
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    await entry.persistence?.whenSynced;
    const pending = new Y.Doc();
    Y.applyUpdate(pending, Y.encodeStateAsUpdate(entry.provider.document));
    pending.getText('source').insert(SEED[leaf].length, 'buffered edit\n');
    const fullState = Y.encodeStateAsUpdate(pending);
    pending.destroy();
    pool.__test_seedBufferedUpdate(documentPath, fullState, { fullState });
    unlist();
    await pool.closeAndClearPersistence(documentPath, false, 'document-deleted');
    return { documentPath, markdown: `${SEED[leaf]}buffered edit\n` };
  },
};

const textRows = Object.keys(producers).flatMap((path) =>
  (['config.json', 'Makefile'] as const).map((leaf) => ({
    path: path as keyof typeof producers,
    leaf,
  })),
);

test.each(textRows)(
  'a cloud text document recovery copy keeps its own name and kind when $path ($leaf)',
  async ({ path, leaf }) => {
    expect(brainCapabilities().textDocuments).toBe('catalog');
    const { documentPath, markdown } = await producers[path](leaf);
    expect(listedDocumentEditorKind(documentPath)).toBe(leaf === 'Makefile' ? 'markdown' : 'text');

    const copy = await copyHolding(documentPath, markdown);
    const props = shownToast(copy.id);
    expect(props.saveLabel).toBe('Save as new document');
    const downloaded = await downloadThrough(props);
    expect(downloaded.fileName).toBe(OWN_NAME_DOWNLOAD[leaf]);
    expect(downloaded.type).not.toMatch(/markdown/);
    expect(downloaded.text).toBe(markdown);
    expect(props.onSave).toBeTypeOf('function');
  },
);

test('a cloud recovery copy of another lineage stored on this device takes no kind from the open document', async () => {
  expect(brainCapabilities().textDocuments).toBe('catalog');
  const documentPath = `${randomUUID()}/Makefile`;
  const storedDoc = new Y.Doc();
  storedDoc.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'retired-epoch');
  storedDoc.getText('source').insert(0, 'all:\n\techo retired lineage\n');
  const stored = createClientPersistence({
    ...scope,
    branch: UNKNOWN_BRANCH_SENTINEL,
    serverInstanceId: 'server-one',
    documentPath,
    doc: storedDoc,
  });
  await stored.whenSynced;
  await stored.flushFullState();
  await stored.destroy();
  storedDoc.destroy();

  const pool = makePool('server-one');
  const entry = openListed(pool, documentPath);
  unlist();
  settle(entry, SEED.Makefile, 'live-epoch');
  await vi.waitFor(() => expect(pool.peek(documentPath)).not.toBe(entry));
  expect(listedDocumentEditorKind(documentPath)).toBe('markdown');

  const copy = await copyHolding(documentPath, 'all:\n\techo retired lineage\n');
  expect(copy.reason).toBe('document-changed');
  const props = shownToast(copy.id);
  const downloaded = await downloadThrough(props);
  expect(downloaded.fileName).toBe('Makefile-unsaved.md');
  expect(downloaded.type).toMatch(/markdown/);
  expect(downloaded.text).toBe('all:\n\techo retired lineage\n');
  expect(props.onSave).toBeTypeOf('function');
});

test('a recovery that a page close overtakes still keeps the page text it started with', async () => {
  const pool = makePool(null);
  const documentPath = `${randomUUID()}/Makefile`;
  const entry = openListed(pool, documentPath);
  settle(entry, SEED.Makefile, 'live-epoch');
  entry.provider.document.getText('source').insert(SEED.Makefile.length, 'unsent edit\n');
  const { promise: reachedHashCheck, resolve: markReached } = Promise.withResolvers<void>();
  const { promise: serverHash, resolve: releaseHash } = Promise.withResolvers<string>();
  Object.defineProperty(entry, 'serverContentHash', {
    configurable: true,
    get: () => {
      markReached();
      return serverHash;
    },
  });
  storedRead.release = () => releaseHash('another-server-hash');

  const preservation = pool.preservePendingEdits(documentPath, 'document-deleted');
  storedRead.pending = preservation;
  await reachedHashCheck;
  const closed = new Promise((resolve) => entry.provider.on('destroy', resolve));
  pool.close(documentPath);
  await closed;
  releaseHash('another-server-hash');
  await preservation;

  const copies = (await readRecoveredEdits(scope)).filter(
    (copy) => copy.documentPath === documentPath && copy.reason === 'document-deleted',
  );
  expect(copies.map((copy) => copy.markdown)).toEqual([`${SEED.Makefile}unsent edit\n`]);
});

const REPLACEMENT_ROW = 'replacement row\n';

function receiveReplacementContent(entry: ReturnType<typeof openListed>) {
  const pageDoc = entry.provider.document;
  const server = new Y.Doc();
  Y.applyUpdate(server, Y.encodeStateAsUpdate(pageDoc));
  server.getText('source').insert(0, REPLACEMENT_ROW);
  Y.applyUpdate(
    pageDoc,
    Y.encodeStateAsUpdate(server, Y.encodeStateVector(pageDoc)),
    entry.provider,
  );
  server.destroy();
}

test('a replaced-lineage recovery that a page close overtakes keeps the edits made after the lineage was captured', async () => {
  const pool = makePool('server-1');
  const documentPath = `${randomUUID()}/Makefile`;
  const entry = openListed(pool, documentPath);
  settle(entry, SEED.Makefile, 'live-epoch');
  await entry.persistenceAttachTask;
  expect(entry.persistence).not.toBeNull();
  const pageDoc = entry.provider.document;
  pageDoc.getText('source').insert(SEED.Makefile.length, 'first edit\n');
  const unsentState = Y.encodeStateAsUpdate(pageDoc);
  receiveReplacementContent(entry);
  pageDoc.getText('source').insert(pageDoc.getText('source').length, 'later edit\n');
  expect(pageDoc.getText('source').toString()).toBe(
    `${REPLACEMENT_ROW}${SEED.Makefile}first edit\nlater edit\n`,
  );
  const { promise: reachedStoredRead, resolve: markReached } = Promise.withResolvers<void>();
  const { promise: held, resolve: releaseStoredRead } = Promise.withResolvers<void>();
  storedRead.onRead = markReached;
  storedRead.held = held;
  storedRead.release = releaseStoredRead;

  const preservation = pool.preservePendingEdits(documentPath, 'document-changed', {
    unsentState,
    selection: { baseline: null, unsentDeletions: 'unknown' },
  });
  storedRead.pending = preservation;
  await reachedStoredRead;
  const closed = new Promise((resolve) => entry.provider.on('destroy', resolve));
  pool.close(documentPath);
  await closed;
  releaseStoredRead();
  await preservation;

  const copies = (await readRecoveredEdits(scope)).filter(
    (copy) => copy.documentPath === documentPath && copy.reason === 'document-changed',
  );
  expect(copies.map((copy) => copy.markdown)).toEqual([`${SEED.Makefile}first edit\nlater edit\n`]);
});

test('a recovery retry after its page closes and reopens keeps only the closed page edits', async () => {
  const pool = makePool(null);
  const documentPath = `${randomUUID()}/Makefile`;
  const entry = openListed(pool, documentPath);
  settle(entry, SEED.Makefile, 'live-epoch');
  const pageDoc = entry.provider.document;
  pageDoc.getText('source').insert(SEED.Makefile.length, 'unsent edit\n');
  const { promise: reachedHashCheck, resolve: markReached } = Promise.withResolvers<void>();
  const { promise: serverHash, resolve: releaseHash } = Promise.withResolvers<string>();
  Object.defineProperty(entry, 'serverContentHash', {
    configurable: true,
    get: () => {
      markReached();
      return serverHash;
    },
  });
  storedRead.release = () => releaseHash('another-server-hash');

  const preservation = pool.preservePendingEdits(documentPath, 'document-deleted');
  storedRead.pending = preservation;
  await reachedHashCheck;
  pageDoc.getText('source').insert(pageDoc.getText('source').length, 'late edit\n');
  const closed = new Promise((resolve) => entry.provider.on('destroy', resolve));
  pool.close(documentPath);
  await closed;
  const reopened = openListed(pool, documentPath);
  settle(reopened, SEED.Makefile, 'live-epoch');
  reopened.provider.document.getText('source').insert(SEED.Makefile.length, 'reopened edit\n');
  releaseHash('another-server-hash');
  await preservation;

  const copies = (await readRecoveredEdits(scope)).filter(
    (copy) => copy.documentPath === documentPath && copy.reason === 'document-deleted',
  );
  expect(copies.map((copy) => copy.markdown)).toEqual([`${SEED.Makefile}unsent edit\nlate edit\n`]);
});

test('a recovery keeps an edit typed after its first copy is saved when the page then closes', async () => {
  const pool = makePool(null);
  const documentPath = `${randomUUID()}/Makefile`;
  const entry = openListed(pool, documentPath);
  settle(entry, SEED.Makefile, 'live-epoch');
  const pageDoc = entry.provider.document;
  pageDoc.getText('source').insert(SEED.Makefile.length, 'unsent edit\n');
  vi.mocked(toast.show).mockImplementationOnce(() => {
    pageDoc.getText('source').insert(pageDoc.getText('source').length, 'late edit\n');
    pool.close(documentPath);
    return toastId('kept-copy');
  });

  await pool.preservePendingEdits(documentPath, 'document-deleted');

  const copies = (await readRecoveredEdits(scope)).filter(
    (copy) => copy.documentPath === documentPath && copy.reason === 'document-deleted',
  );
  expect(copies.map((copy) => copy.markdown)).toContain(`${SEED.Makefile}unsent edit\nlate edit\n`);
});

test('a replaced-lineage recovery keeps the replaced edits when the page closes before the stored copy is read', async () => {
  const pool = makePool('server-1');
  const documentPath = `${randomUUID()}/Makefile`;
  const entry = openListed(pool, documentPath);
  settle(entry, SEED.Makefile, 'live-epoch');
  await entry.persistenceAttachTask;
  expect(entry.persistence).not.toBeNull();
  const pageDoc = entry.provider.document;
  pageDoc.getText('source').insert(SEED.Makefile.length, 'first edit\n');
  const unsentState = Y.encodeStateAsUpdate(pageDoc);
  receiveReplacementContent(entry);
  pageDoc.getText('source').insert(pageDoc.getText('source').length, 'later edit\n');
  expect(pageDoc.getText('source').toString()).toBe(
    `${REPLACEMENT_ROW}${SEED.Makefile}first edit\nlater edit\n`,
  );
  const { promise: snapshotWrite, resolve: finishSnapshotWrite } = Promise.withResolvers<void>();
  entry.serverSnapshotWrite = snapshotWrite;
  storedRead.release = finishSnapshotWrite;

  const preservation = pool.preservePendingEdits(documentPath, 'document-changed', {
    unsentState,
    selection: { baseline: null, unsentDeletions: 'unknown' },
  });
  storedRead.pending = preservation;
  const closed = new Promise((resolve) => entry.provider.on('destroy', resolve));
  pool.close(documentPath);
  await closed;
  finishSnapshotWrite();
  await preservation;

  const copies = (await readRecoveredEdits(scope)).filter(
    (copy) => copy.documentPath === documentPath && copy.reason === 'document-changed',
  );
  expect(copies.map((copy) => copy.markdown)).toEqual([`${SEED.Makefile}first edit\nlater edit\n`]);
});

function openRichTextPageWithSourceEdit(pool: ProviderPool) {
  const documentPath = `${randomUUID()}/notes`;
  setDocumentListing(documentPath, '.md');
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('Expected active entry');
  entry.observerCleanup = () => {};
  const pageDoc = entry.provider.document;
  const text = new Y.XmlText();
  const paragraph = new Y.XmlElement('paragraph');
  pageDoc.transact(() => {
    pageDoc.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'live-epoch');
    pageDoc.getText('source').insert(0, 'Alpha Beta\n');
    paragraph.insert(0, [text]);
    pageDoc.getXmlFragment('default').insert(0, [paragraph]);
    text.insert(0, 'Alpha Beta');
  });
  entry.provider.unsyncedChanges = 0;
  entry.provider.synced = true;
  pageDoc.getText('source').insert(0, 'Source add. ');
  return { documentPath, entry, pageDoc, text };
}

async function recoveryWithRichTextDeletionDuringHeldCheck(closeDuringHold: boolean) {
  const pool = makePool(null);
  const { documentPath, entry, pageDoc, text } = openRichTextPageWithSourceEdit(pool);
  const { promise: reachedHashCheck, resolve: markReached } = Promise.withResolvers<void>();
  const { promise: serverHash, resolve: releaseHash } = Promise.withResolvers<string>();
  Object.defineProperty(entry, 'serverContentHash', {
    configurable: true,
    get: () => {
      markReached();
      return serverHash;
    },
  });
  storedRead.release = () => releaseHash('another-server-hash');

  const preservation = pool.preservePendingEdits(documentPath, 'document-deleted');
  storedRead.pending = preservation;
  await reachedHashCheck;
  text.delete('Alpha'.length, ' Beta'.length);
  expect(markdownOfFragment(pageDoc.getXmlFragment('default')).trim()).toBe('Alpha');
  if (closeDuringHold) {
    const closed = new Promise((resolve) => entry.provider.on('destroy', resolve));
    pool.close(documentPath);
    await closed;
  }
  releaseHash('another-server-hash');
  await preservation;

  return (await readRecoveredEdits(scope))
    .filter((copy) => copy.documentPath === documentPath && copy.reason === 'document-deleted')
    .map((copy) => copy.markdown);
}

test('a recovery retry after its page closes keeps a rich-text deletion made while the recovery waited', async () => {
  const copies = await recoveryWithRichTextDeletionDuringHeldCheck(true);

  expect(copies).toContain('Source add. Alpha Beta\n');
  expect(copies.map((markdown) => markdown.trim())).toContain('Alpha');
});

test('a recovery on a page that stays open keeps a rich-text deletion made while the recovery waited', async () => {
  const copies = await recoveryWithRichTextDeletionDuringHeldCheck(false);

  expect(copies).toContain('Source add. Alpha Beta\n');
  expect(copies.map((markdown) => markdown.trim())).toContain('Alpha');
});

test('a recovery retry keeps a rich-text deletion made while its first copy was being saved before the page closed', async () => {
  const pool = makePool(null);
  const { documentPath, entry, pageDoc, text } = openRichTextPageWithSourceEdit(pool);
  vi.mocked(toast.show).mockImplementationOnce(() => {
    text.delete('Alpha'.length, ' Beta'.length);
    pool.close(documentPath);
    return toastId('kept-copy');
  });

  await pool.preservePendingEdits(documentPath, 'document-deleted');

  expect(pool.peek(documentPath)).not.toBe(entry);
  expect(markdownOfFragment(pageDoc.getXmlFragment('default')).trim()).toBe('Alpha');
  const copies = (await readRecoveredEdits(scope))
    .filter((copy) => copy.documentPath === documentPath && copy.reason === 'document-deleted')
    .map((copy) => copy.markdown);
  expect(copies).toContain('Source add. Alpha Beta\n');
  expect(copies.map((markdown) => markdown.trim())).toContain('Alpha');
});
