import { SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core/constants/cc1';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { createPublicApiClient, publicApiCallNotSent } from '@inkeep/openknowledge-core/public-api';
import { getSchema } from '@tiptap/core';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { createClientPersistence, UNKNOWN_BRANCH_SENTINEL } from '@/editor/client-persistence';
import { sharedExtensions } from '@/editor/extensions/shared';
import {
  announceDraftChange,
  beginPendingDraftMove,
  notePendingDraftCopied,
  recordsPendingDraftMoves,
} from '@/editor/pending-draft-moves';
import { ProviderPool } from '@/editor/provider-pool.test-helper';
import { readStoredDocument } from '@/editor/recovered-edits';
import { cloudBrainScope } from '@/editor/stored-names.test-helper';
import { __resetSyncPromiseCache, syncPromise } from '@/editor/sync-promise';
import { assetItem, documentItem } from '@/test-utils/file-items.test-helper';
import { installClients } from './data/clients/installed-clients';
import { createWebClients } from './data/clients/web-clients';
import {
  markPendingBrainFailed,
  markPendingBrainReady,
  notePendingWriting,
  noteWritingCarryFailed,
  readPendingBrains,
  recordAcceptedBrain,
  resetPendingBrainsForTests,
} from './pending-brain-record';
import { holdsUnacknowledgedWriting } from './pending-brain-record-state';
import {
  discardPendingWriting,
  downloadPendingWriting,
  listPendingWriting,
  moveFailedWritingInto,
  moveFailedWritingToBrain,
  PendingWritingHandOffError,
  PendingWritingMarkFailedError,
  PendingWritingTargetOccupiedError,
  PendingWritingTargetUnrecordedError,
  pendingWritingDownload,
  pendingWritingFiles,
} from './pending-brain-recovery';

const emptyCopies = vi.hoisted(() => new Set<string>());
const undecodableCopies = vi.hoisted(() => new Set<string>());

function storedCopyAnswer<T>(documentPath: string, read: () => Promise<T>): Promise<T | null> {
  if (undecodableCopies.has(documentPath))
    return Promise.reject(new Error('The stored copy could not be decoded'));
  return emptyCopies.has(documentPath) ? Promise.resolve(null) : read();
}

vi.mock('@/editor/account-bound-copy-io', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/editor/account-bound-copy-io')>();
  return {
    ...original,
    withAccountBoundCopy: (...args: Parameters<typeof original.withAccountBoundCopy>) =>
      storedCopyAnswer(args[0].documentPath, () => original.withAccountBoundCopy(...args)),
    readAccountBoundState: (copy: Parameters<typeof original.readAccountBoundState>[0]) =>
      storedCopyAnswer(copy.documentPath, () => original.readAccountBoundState(copy)),
  };
});

vi.mock('@/editor/recovered-edits-notice', () => ({
  showRecoveredEdit: vi.fn(),
  showRecoveryFailure: vi.fn(),
}));

vi.mock('@/lib/cloud-connection-copy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-connection-copy')>()),
  isCloudBrain: () => true,
}));

const ACCOUNT = 'account-a';
const FAILED_BRAIN = '6a1f3c2e-8d4b-4f7a-9e5c-1b2d3e4f5a61';
const NEW_BRAIN = '7b2e4d3f-9e5c-4a8b-8f6d-2c3e4f5a6b72';
const OTHER_BRAIN = '8c3f5e4a-af6d-4b9c-9a7e-3d4f5a6b7c83';
const ACCOUNT_SERVER = encodeURIComponent(location.origin);
const LAUNCH = '# Launch\n\n- one\n- two\n\nA **bold** word.\n';
const pools: ProviderPool[] = [];

function contentOf(markdown: string, source = ''): Y.Doc {
  const doc = new Y.Doc();
  if (markdown.length > 0) {
    const json = new MarkdownManager({ extensions: sharedExtensions }).parse(markdown);
    prosemirrorJSONToYXmlFragment(getSchema(sharedExtensions), json, doc.getXmlFragment('default'));
  }
  if (source.length > 0) doc.getText('source').insert(0, source);
  return doc;
}

async function storeCopy(
  {
    accountId = ACCOUNT,
    brain = FAILED_BRAIN,
    documentPath = 'untitled.md',
    branch = UNKNOWN_BRANCH_SENTINEL,
  } = {},
  doc: Y.Doc = contentOf(LAUNCH),
): Promise<Uint8Array> {
  const persistence = createClientPersistence({
    accountId,
    storageScope: cloudBrainScope(accountId, brain, location.origin),
    branch,
    serverInstanceId: '',
    documentPath,
    doc,
  });
  await persistence.whenSynced;
  await persistence.flushFullState();
  await persistence.destroy();
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return state;
}

async function storedVector(brain: string, documentPath: string): Promise<Uint8Array | null> {
  const stored = await readStoredDocument({
    accountId: ACCOUNT,
    storageScope: cloudBrainScope(ACCOUNT, brain, location.origin),
    branch: UNKNOWN_BRANCH_SENTINEL,
    serverInstanceId: '',
    documentPath,
  });
  if (stored === null) return null;
  const vector = Y.encodeStateVector(stored.document);
  stored.document.destroy();
  return vector;
}

function vectorOf(state: Uint8Array): Uint8Array {
  return Y.encodeStateVectorFromUpdate(state);
}

function pendingDocumentsName(brain: string, branch = UNKNOWN_BRANCH_SENTINEL): string {
  return `ok@${ACCOUNT_SERVER}/a/${ACCOUNT}/b/${brain}:pending-documents-v1:${encodeURIComponent(branch)}`;
}

function pendingDocuments(brain: string, branch = UNKNOWN_BRANCH_SENTINEL) {
  return JSON.parse(localStorage.getItem(pendingDocumentsName(brain, branch)) ?? 'null') as Record<
    string,
    string
  > | null;
}

function identity(brainId: string, alias: string) {
  return {
    brainId,
    workspaceId: 'w1',
    workspaceAlias: 'acme',
    alias,
    name: 'Launch',
    description: '',
    createdAt: 1_000,
    audience: 'team',
  };
}

function failedRecord(): void {
  recordAcceptedBrain(ACCOUNT, identity(FAILED_BRAIN, 'launch'));
  notePendingWriting(ACCOUNT, FAILED_BRAIN, 2_000);
  markPendingBrainFailed(ACCOUNT, FAILED_BRAIN, 'setup-failed');
}

function newBrainRecord(): void {
  recordAcceptedBrain(ACCOUNT, identity(NEW_BRAIN, 'launch-2'));
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: parseCloudServer(location.origin) ?? expect.unreachable('the server parses'),
      onSignedIn: () => {},
    }),
  );
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.append(meta);
});

afterEach(async () => {
  document.head.querySelector(`meta[name="${LAUNCHER_SHELL_META_NAME}"]`)?.remove();
  vi.restoreAllMocks();
  for (const pool of pools.splice(0)) pool.dispose();
  __resetSyncPromiseCache();
  for (const { name } of await indexedDB.databases())
    if (name !== undefined)
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      });
  localStorage.clear();
  resetPendingBrainsForTests();
  emptyCopies.clear();
  undecodableCopies.clear();
});

describe('the writing a failed setup left on this device', () => {
  test("lists only this account's user pages of that Brain", async () => {
    await storeCopy({ documentPath: 'untitled.md' });
    await storeCopy({ documentPath: 'notes/plan.md' });
    await storeCopy({ documentPath: SYSTEM_DOC_NAME });
    await storeCopy({ accountId: 'account-b' });
    await storeCopy({ brain: OTHER_BRAIN });
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toEqual([
      { documentPath: 'notes/plan.md', branch: UNKNOWN_BRANCH_SENTINEL },
      { documentPath: 'untitled.md', branch: UNKNOWN_BRANCH_SENTINEL },
    ]);
  });

  test("downloads each page as the editor's markdown, one file for one page and headed sections for several", async () => {
    await storeCopy({ documentPath: 'untitled.md' });
    const files = await pendingWritingFiles(ACCOUNT, FAILED_BRAIN);
    expect(files).toEqual([{ documentPath: 'untitled.md', markdown: LAUNCH }]);
    expect(pendingWritingDownload(files)).toEqual({
      documentPath: 'untitled.md',
      markdown: LAUNCH,
    });
    expect(
      pendingWritingDownload([
        { documentPath: 'notes/plan.md', markdown: 'Plan.\n' },
        { documentPath: 'untitled.md', markdown: LAUNCH },
      ]),
    ).toEqual({
      documentPath: 'pages',
      markdown: `# notes/plan.md\n\nPlan.\n\n# untitled.md\n\n${LAUNCH}`,
    });
    expect(pendingWritingDownload([])).toBeNull();
    expect(
      await downloadPendingWriting(ACCOUNT, '9d4a6f5b-b07e-4cad-8b8f-4e5a6b7c8d94', 'Empty'),
    ).toBe(false);
  });

  test('downloads the frontmatter and source-mode text a page holds, not only its visual editor fragment', async () => {
    await storeCopy(
      { documentPath: 'with-frontmatter.md' },
      contentOf('', '---\ntitle: Launch\n---\n'),
    );
    await storeCopy({ documentPath: 'source-only.md' }, contentOf('', 'Typed in source mode.\n'));
    const files = await pendingWritingFiles(ACCOUNT, FAILED_BRAIN);
    expect(files).toEqual([
      { documentPath: 'source-only.md', markdown: 'Typed in source mode.\n' },
      { documentPath: 'with-frontmatter.md', markdown: '---\ntitle: Launch\n---\n' },
    ]);
  });

  test("labels a page's two versions apart from page headings, frontmatter fences and breaks", async () => {
    await storeCopy({ documentPath: 'untitled.md' }, contentOf('Visual text.\n', 'Source text.\n'));
    expect(await pendingWritingFiles(ACCOUNT, FAILED_BRAIN)).toEqual([
      {
        documentPath: 'untitled.md',
        markdown:
          '## untitled.md (version from the source view)\n\nSource text.\n\n## untitled.md (version from the visual editor)\n\nVisual text.\n',
      },
    ]);
  });

  test('downloads a file named after the Brain and the page, wherever the page sits', async () => {
    await storeCopy({ documentPath: 'notes/plan.md' }, contentOf('Plan.\n'));
    const saved: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    expect(await downloadPendingWriting(ACCOUNT, FAILED_BRAIN, 'Q3/Launch')).toBe(true);
    expect(saved).toEqual(['Q3 Launch plan-draft.md']);
  });
});

describe('creating the Brain again with the writing', () => {
  test('carries each page into the new Brain as the same document, hands the writing over, and leaves nothing behind', async () => {
    failedRecord();
    newBrainRecord();
    const original = await storeCopy({ documentPath: 'untitled.md' });
    await storeCopy({ documentPath: 'notes/plan.md' }, contentOf('Plan.\n'));
    expect(holdsUnacknowledgedWriting(readPendingBrains(ACCOUNT))).toBe(false);

    expect(await moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN)).toEqual([
      'notes/plan.md',
      'untitled.md',
    ]);

    expect(await storedVector(NEW_BRAIN, 'untitled.md')).toEqual(vectorOf(original));
    expect(pendingDocuments(NEW_BRAIN)).toEqual({
      'notes/plan.md': expect.stringMatching(/^0\.[0-9a-f-]{36}$/),
      'untitled.md': expect.stringMatching(/^0\.[0-9a-f-]{36}$/),
    });
    expect(readPendingBrains(ACCOUNT)).toEqual([
      {
        ...identity(NEW_BRAIN, 'launch-2'),
        operationId: NEW_BRAIN,
        phase: 'accepted',
        wroteAt: 2_000,
      },
    ]);
    expect(holdsUnacknowledgedWriting(readPendingBrains(ACCOUNT))).toBe(true);
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toEqual([]);
    expect(pendingDocuments(FAILED_BRAIN)).toBeNull();
  });

  test("the new Brain's provider pool opens a carried page from this device and counts every carried page as waiting to sync", async () => {
    failedRecord();
    newBrainRecord();
    await storeCopy({ documentPath: 'untitled.md' });
    await storeCopy({ documentPath: 'notes/plan.md' }, contentOf('Plan.\n'));
    await moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN);

    const pool = new ProviderPool(10, 'ws://127.0.0.1:1/collab', {
      storageScope: cloudBrainScope(ACCOUNT, NEW_BRAIN, location.origin),
      accountId: ACCOUNT,
      storageNamespace: NEW_BRAIN,
      backgroundSync: true,
      isPendingBrain: (brain) => brain === NEW_BRAIN,
    });
    pools.push(pool);
    pool.setTabIdentity({ principalId: ACCOUNT, tabSessionId: crypto.randomUUID() });
    pool.session.withdrawIdentity();
    const entry = pool.open('untitled.md');
    if (entry?.kind !== 'active') throw new Error('expected an active pool entry');
    await syncPromise('untitled.md', entry.provider);
    expect(entry.provider.document.getXmlFragment('default').toDOM().textContent).toContain(
      'Launch',
    );
    expect(pool.documentPathsWithPendingEdits()).toEqual(['notes/plan.md', 'untitled.md']);
  });

  test('carries each branch into its own pending sync record', async () => {
    failedRecord();
    newBrainRecord();
    await storeCopy({ documentPath: 'untitled.md' });
    await storeCopy({ documentPath: 'untitled.md', branch: 'main' }, contentOf('On main.\n'));
    expect(await moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN)).toEqual([
      'untitled.md',
    ]);
    expect(Object.keys(pendingDocuments(NEW_BRAIN) ?? {})).toEqual(['untitled.md']);
    expect(Object.keys(pendingDocuments(NEW_BRAIN, 'main') ?? {})).toEqual(['untitled.md']);
  });

  test('merges the carried pages into a sync record the new Brain already holds', async () => {
    failedRecord();
    newBrainRecord();
    await storeCopy({ documentPath: 'untitled.md' });
    localStorage.setItem(
      pendingDocumentsName(NEW_BRAIN),
      JSON.stringify({ 'typed-here': '1.queued' }),
    );
    await moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN);
    expect(pendingDocuments(NEW_BRAIN)).toEqual({
      'typed-here': '1.queued',
      'untitled.md': expect.stringMatching(/^0\./),
    });
  });

  test('refuses a target that is already ready, where the pool would not open the carried copies', async () => {
    failedRecord();
    newBrainRecord();
    markPendingBrainReady(ACCOUNT, NEW_BRAIN);
    await storeCopy({ documentPath: 'untitled.md' });
    await expect(moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN)).rejects.toThrow(
      PendingWritingTargetUnrecordedError,
    );
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toHaveLength(1);
  });

  test('keeps the writing where it was when the new record does not take the hand-off', async () => {
    failedRecord();
    newBrainRecord();
    await storeCopy({ documentPath: 'untitled.md' });
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key.endsWith(':pending-brains-v1')) throw new DOMException('full', 'QuotaExceededError');
      setItem.call(this, key, value);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN)).rejects.toThrow(
      PendingWritingHandOffError,
    );
    vi.mocked(Storage.prototype.setItem).mockRestore();
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toHaveLength(1);
    expect(
      readPendingBrains(ACCOUNT).find(({ brainId }) => brainId === FAILED_BRAIN),
    ).toMatchObject({ phase: 'failed', wroteAt: 2_000 });
    expect(await listPendingWriting(ACCOUNT, NEW_BRAIN)).toEqual([]);
    expect(pendingDocuments(NEW_BRAIN)).toBeNull();
  });

  test('counts a target that already holds the carried writing, edited further or not, as moved', async () => {
    failedRecord();
    newBrainRecord();
    const original = await storeCopy({ documentPath: 'untitled.md' });
    const edited = applied(original);
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('Typed after the carry.')]);
    edited.getXmlFragment('default').push([paragraph]);
    await storeCopy({ brain: NEW_BRAIN, documentPath: 'untitled.md' }, edited);
    expect(await moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN)).toEqual([
      'untitled.md',
    ]);
    expect((await pendingWritingFiles(ACCOUNT, NEW_BRAIN))[0]?.markdown).toContain(
      'Typed after the carry.',
    );
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toEqual([]);
  });

  test('refuses a target with no pending record to take the writing, and moves nothing', async () => {
    failedRecord();
    await storeCopy({ documentPath: 'untitled.md' });
    await expect(moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN)).rejects.toThrow(
      PendingWritingTargetUnrecordedError,
    );
    expect(await listPendingWriting(ACCOUNT, NEW_BRAIN)).toEqual([]);
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toHaveLength(1);
    expect(readPendingBrains(ACCOUNT)).toHaveLength(1);
  });

  test('refuses only a page the new Brain holds with different writing, and changes nothing', async () => {
    failedRecord();
    newBrainRecord();
    await storeCopy({ documentPath: 'untitled.md' });
    await storeCopy(
      { brain: NEW_BRAIN, documentPath: 'untitled.md' },
      contentOf('Typed separately.\n'),
    );
    await storeCopy({ brain: NEW_BRAIN, documentPath: 'notes/other.md' }, contentOf('Other.\n'));
    await expect(moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN)).rejects.toThrow(
      new PendingWritingTargetOccupiedError(NEW_BRAIN, ['untitled.md']),
    );
    expect(await pendingWritingFiles(ACCOUNT, FAILED_BRAIN)).toEqual([
      { documentPath: 'untitled.md', markdown: LAUNCH },
    ]);
    expect(await pendingWritingFiles(ACCOUNT, NEW_BRAIN)).toEqual([
      { documentPath: 'notes/other.md', markdown: 'Other.\n' },
      { documentPath: 'untitled.md', markdown: 'Typed separately.\n' },
    ]);
    expect(readPendingBrains(ACCOUNT).map(({ brainId }) => brainId)).toEqual([
      FAILED_BRAIN,
      NEW_BRAIN,
    ]);
  });

  test('a move that stopped after copying some pages finishes when tried again', async () => {
    failedRecord();
    newBrainRecord();
    const original = await storeCopy({ documentPath: 'untitled.md' });
    await storeCopy({ documentPath: 'notes/plan.md' }, contentOf('Plan.\n'));
    await storeCopy({ brain: NEW_BRAIN, documentPath: 'untitled.md' }, applied(original));
    expect(await moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN)).toEqual([
      'notes/plan.md',
      'untitled.md',
    ]);
    expect(await storedVector(NEW_BRAIN, 'untitled.md')).toEqual(vectorOf(original));
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toEqual([]);
  });

  test('a move whose sync mark could not be saved keeps the writing where it was, and finishes when tried again', async () => {
    failedRecord();
    newBrainRecord();
    await storeCopy({ documentPath: 'untitled.md' });
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key.includes(':pending-documents-v1:'))
        throw new DOMException('full', 'QuotaExceededError');
      setItem.call(this, key, value);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN)).rejects.toThrow(
      PendingWritingMarkFailedError,
    );
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toHaveLength(1);
    expect(
      readPendingBrains(ACCOUNT).find(({ brainId }) => brainId === FAILED_BRAIN),
    ).toBeDefined();
    expect(await listPendingWriting(ACCOUNT, NEW_BRAIN)).toEqual([]);
    vi.mocked(Storage.prototype.setItem).mockRestore();
    expect(await moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN)).toEqual([
      'untitled.md',
    ]);
    expect(pendingDocuments(NEW_BRAIN)).toEqual({ 'untitled.md': expect.stringMatching(/^0\./) });
  });

  test('reports a clean-up that failed after the hand-off apart from a failed move, and finishes the clean-up when tried again', async () => {
    failedRecord();
    newBrainRecord();
    await storeCopy({ documentPath: 'untitled.md' });
    vi.spyOn(indexedDB, 'deleteDatabase').mockImplementationOnce(() => {
      const request = { error: new DOMException('blocked', 'UnknownError') } as {
        error: DOMException;
        onerror?: () => void;
      };
      queueMicrotask(() => request.onerror?.());
      return request as unknown as IDBOpenDBRequest;
    });
    await expect(moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN)).rejects.toMatchObject({
      name: 'PendingWritingSourceNotClearedError',
      documentPaths: ['untitled.md'],
    });
    expect(holdsUnacknowledgedWriting(readPendingBrains(ACCOUNT))).toBe(true);
    expect(await listPendingWriting(ACCOUNT, NEW_BRAIN)).toHaveLength(1);
    expect(await moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN)).toEqual([
      'untitled.md',
    ]);
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toEqual([]);
    expect(readPendingBrains(ACCOUNT).map(({ brainId }) => brainId)).toEqual([NEW_BRAIN]);
  });
});

describe('carrying writing a copy of which cannot be read', () => {
  test('moves nothing into a Brain still being set up, and keeps every copy', async () => {
    failedRecord();
    newBrainRecord();
    await storeCopy({ documentPath: 'alpha.md' });
    await storeCopy({ documentPath: 'beta.md' });
    undecodableCopies.add('beta.md');

    await expect(moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN)).rejects.toMatchObject({
      name: 'PendingWritingUnreadableError',
      documentPaths: ['beta.md'],
    });
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toHaveLength(2);
    expect(await listPendingWriting(ACCOUNT, NEW_BRAIN)).toEqual([]);
  });
});

describe('the writing of a rename cut off by a crash', () => {
  const scope = {
    accountId: ACCOUNT,
    storageScope: cloudBrainScope(ACCOUNT, FAILED_BRAIN, location.origin),
  };
  const move = {
    branch: UNKNOWN_BRANCH_SENTINEL,
    fromDocumentPath: 'untitled.md',
    toDocumentPath: 'ideas.md',
  };

  test('lists the page once, under the name the finished move gave it', async () => {
    await storeCopy({ documentPath: 'untitled.md' });
    beginPendingDraftMove(scope, move);
    await storeCopy({ documentPath: 'ideas.md' });
    notePendingDraftCopied(scope, move);

    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toEqual([
      { documentPath: 'ideas.md', branch: UNKNOWN_BRANCH_SENTINEL },
    ]);
  });

  test('discarding the writing also drops its draft move and change records', async () => {
    failedRecord();
    await storeCopy({ documentPath: 'untitled.md' });
    beginPendingDraftMove(scope, move);
    announceDraftChange(scope, { fromDocumentPath: 'untitled.md', toDocumentPath: 'ideas.md' });

    await discardPendingWriting(ACCOUNT, FAILED_BRAIN);

    expect(recordsPendingDraftMoves(scope)).toBe(false);
    expect(
      localStorage.getItem(
        `ok@${ACCOUNT_SERVER}/a/${ACCOUNT}/b/${FAILED_BRAIN}:pending-draft-change-v1`,
      ),
    ).toBeNull();
  });
});

describe('discarding the writing', () => {
  test("leaves none of that Brain's writing or record behind, and keeps every other copy", async () => {
    failedRecord();
    await storeCopy({ documentPath: 'untitled.md' });
    await storeCopy({ documentPath: 'notes/plan.md' });
    await storeCopy({ brain: OTHER_BRAIN });
    localStorage.setItem(
      pendingDocumentsName(FAILED_BRAIN),
      JSON.stringify({ 'untitled.md': '1.x' }),
    );
    await discardPendingWriting(ACCOUNT, FAILED_BRAIN);
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toEqual([]);
    expect(pendingDocuments(FAILED_BRAIN)).toBeNull();
    expect(readPendingBrains(ACCOUNT)).toEqual([]);
    expect(await listPendingWriting(ACCOUNT, OTHER_BRAIN)).toEqual([
      { documentPath: 'untitled.md', branch: UNKNOWN_BRANCH_SENTINEL },
    ]);
  });

  test('clears every sync record of that Brain, even for a branch whose copies an earlier attempt already cleared', async () => {
    failedRecord();
    await storeCopy({ documentPath: 'untitled.md' });
    localStorage.setItem(
      pendingDocumentsName(FAILED_BRAIN, 'main'),
      JSON.stringify({ 'untitled.md': '1.x' }),
    );
    await discardPendingWriting(ACCOUNT, FAILED_BRAIN);
    expect(pendingDocuments(FAILED_BRAIN, 'main')).toBeNull();
    expect(pendingDocuments(FAILED_BRAIN)).toBeNull();
  });

  test('reports a sync record it could not clear as a failed clean-up', async () => {
    failedRecord();
    await storeCopy({ documentPath: 'untitled.md' });
    localStorage.setItem(
      pendingDocumentsName(FAILED_BRAIN, 'main'),
      JSON.stringify({ 'untitled.md': '1.x' }),
    );
    const removeItem = Storage.prototype.removeItem;
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
      this: Storage,
      key: string,
    ) {
      if (key.includes(':pending-documents-v1:')) throw new DOMException('denied', 'SecurityError');
      removeItem.call(this, key);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(discardPendingWriting(ACCOUNT, FAILED_BRAIN)).rejects.toThrow(
      'could not be cleared',
    );
    expect(readPendingBrains(ACCOUNT)).toHaveLength(1);
  });
});

function applied(state: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return doc;
}

const CARRIED_TO = {
  brainId: NEW_BRAIN,
  workspaceAlias: 'acme',
  alias: 'launch-2',
  name: 'Launch',
};

interface Imported {
  readonly path: string;
  readonly body: string;
}

function importClient(
  refuse: (path: string, attempt: number) => unknown = () => undefined,
  assigned: Readonly<Record<string, string>> = {},
  current: { path?: string; content?: string } = {},
) {
  const lookups: string[] = [];
  const contentByRoute = new Map<
    string,
    { document: ReturnType<typeof documentItem>; content: string }
  >();
  const imported: Imported[] = [];
  const keys: string[] = [];
  let attempts = 0;
  const api = createPublicApiClient({
    connection: { connectionType: 'browser' },
    origin: 'https://project.example',
    validation: 'full',
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const target = new URL(request.url);
      const found = contentByRoute.get(target.pathname);
      if (request.method === 'GET' && found) {
        lookups.push(found.document.id);
        return Response.json({ ...found, etag: '"current"' });
      }
      if (
        request.method === 'GET' &&
        target.pathname === `/v1/brains/${NEW_BRAIN}/documents/content`
      ) {
        const path = target.searchParams.get('path') ?? expect.unreachable('a lookup needs a path');
        lookups.push(path);
        const content =
          current.content ??
          imported.find((file) => (assigned[file.path] ?? file.path) === path)?.body;
        return Response.json({
          document: documentItem(path, { brainId: NEW_BRAIN }),
          content,
          etag: '"current"',
        });
      }
      if (
        request.method !== 'POST' ||
        new URL(request.url).pathname !== `/v1/brains/${NEW_BRAIN}/files/import`
      )
        throw new Error(`Unexpected request ${request.method} ${request.url}`);
      const {
        path,
        base64,
        idempotencyKey,
      }: { path: string; base64: string; idempotencyKey: string } = await request.json();
      keys.push(idempotencyKey);
      attempts += 1;
      const refusal = await refuse(path, attempts);
      if (refusal instanceof Response) return refusal;
      if (refusal !== undefined) throw refusal;
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const body = new TextDecoder().decode(bytes);
      imported.push({ path, body });
      const document = documentItem(assigned[path] ?? path, {
        brainId: NEW_BRAIN,
        size: bytes.byteLength,
      });
      contentByRoute.set(`/v1/brains/${NEW_BRAIN}/documents/${document.id}/content`, {
        document: { ...document, path: current.path ?? document.path },
        content: current.content ?? body,
      });
      return Response.json(document, { status: 201 });
    },
  });
  return { api, imported, keys, lookups };
}

function writingWaitsForReadyBrain(): void {
  failedRecord();
  noteWritingCarryFailed(ACCOUNT, FAILED_BRAIN, CARRIED_TO);
}

describe('moving the writing into a Brain that is already ready', () => {
  test('two overlapping imports that were both refused can retry after expiry', async () => {
    writingWaitsForReadyBrain();
    await storeCopy({ documentPath: 'alpha.md' });
    const sent = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<Error>();
    const { api, keys } = importClient((_, attempt) => {
      if (attempt === 1) {
        sent.resolve();
        return delayed.promise;
      }
      if (attempt === 2) return publicApiCallNotSent(new Error('Desktop unavailable'));
    });
    const move = () => moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, api);
    const first = move();
    await sent.promise;
    await expect(move()).rejects.toMatchObject({ name: 'PendingWritingPartlyMovedError' });
    delayed.resolve(publicApiCallNotSent(new Error('Desktop unavailable')));
    await expect(first).rejects.toMatchObject({ name: 'PendingWritingPartlyMovedError' });
    expect(keys).toEqual([expect.any(String), keys[0]]);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    try {
      expect(await move()).toEqual(['alpha.md']);
      expect(keys).toHaveLength(3);
      expect(keys[2]).not.toBe(keys[0]);
    } finally {
      now.mockRestore();
    }
  });

  test.each(['unsent', 'refused'])(
    'an import that was %s can use a new key after a long delay',
    async (reason) => {
      writingWaitsForReadyBrain();
      await storeCopy({ documentPath: 'alpha.md' });
      const { api, keys } = importClient((_, attempt) => {
        if (attempt !== 1) return;
        if (reason === 'unsent') return publicApiCallNotSent(new Error('Desktop unavailable'));
        return Response.json(
          {
            code: 'STORAGE_ERROR',
            message: 'Unavailable',
            data: { committed: false },
          },
          { status: 503 },
        );
      });
      await expect(
        moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, api),
      ).rejects.toMatchObject({ name: 'PendingWritingPartlyMovedError' });
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
      try {
        expect(await moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, api)).toEqual([
          'alpha.md',
        ]);
        expect(keys[1]).not.toBe(keys[0]);
      } finally {
        now.mockRestore();
      }
    },
  );

  test.each(['expired', 'replayed'])(
    'a retry of an import that %s keeps local writing when the destination holds different text',
    async (state) => {
      writingWaitsForReadyBrain();
      await storeCopy({ documentPath: 'alpha.md' });
      const { api, keys, lookups } = importClient(
        (_, attempt) => (attempt === 1 ? new TypeError('Failed to fetch') : undefined),
        { 'alpha.md': 'alpha-1.md' },
        { content: 'Different writing' },
      );
      const move = () => moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, api);
      await expect(move()).rejects.toMatchObject({ name: 'PendingWritingPartlyMovedError' });
      const now = vi.spyOn(Date, 'now');
      try {
        if (state === 'expired') now.mockReturnValue(Date.now() + 600_000);
        await expect(move()).rejects.toMatchObject({
          name: 'PendingWritingPartlyMovedError',
          arrived: [],
          cause: { name: 'PendingWritingTargetOccupiedError' },
        });
        expect(keys).toEqual(
          state === 'expired' ? [expect.any(String)] : [expect.any(String), keys[0]],
        );
        expect(lookups).toEqual([state === 'expired' ? 'alpha.md' : documentItem('alpha-1.md').id]);
        expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toHaveLength(1);
        expect(readPendingBrains(ACCOUNT)).toMatchObject([
          { brainId: FAILED_BRAIN, phase: 'failed' },
        ]);
      } finally {
        now.mockRestore();
      }
    },
  );

  test.each(['alpha-1.md', undefined])(
    'an unfamiliar import assigned %s keeps local writing until a read proves delivery, without a second write',
    async (path) => {
      writingWaitsForReadyBrain();
      await storeCopy({ documentPath: 'alpha.md' });
      const current = { content: 'Other writing' };
      const { api, keys, lookups } = importClient(
        () => Response.json({ kind: 'archive', path }, { status: 201 }),
        {},
        current,
      );
      const move = () => moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, api);
      await expect(move()).rejects.toMatchObject({ name: 'PendingWritingPartlyMovedError' });
      expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toHaveLength(1);

      current.content = LAUNCH;
      const assigned = path ?? 'alpha.md';
      expect(await move()).toEqual([assigned]);
      expect(keys).toHaveLength(1);
      expect(lookups).toEqual([assigned, assigned]);
      expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toEqual([]);
    },
  );

  test('a replayed import follows a numbered document to its current name', async () => {
    writingWaitsForReadyBrain();
    await storeCopy({ documentPath: 'alpha.md' });
    const { api, keys, lookups } = importClient(
      (_, attempt) => (attempt === 1 ? new TypeError('Failed to fetch') : undefined),
      { 'alpha.md': 'alpha-1.md' },
      { path: 'archive/renamed.md' },
    );
    const move = () => moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, api);
    await expect(move()).rejects.toMatchObject({ name: 'PendingWritingPartlyMovedError' });
    expect(await move()).toEqual(['archive/renamed.md']);
    expect(lookups).toEqual([documentItem('alpha-1.md').id]);
    expect(keys).toEqual([expect.any(String), keys[0]]);
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toEqual([]);
    expect(readPendingBrains(ACCOUNT)).toEqual([]);
  });

  test('a replayed asset import keeps the writing if the stored file changed', async () => {
    writingWaitsForReadyBrain();
    await storeCopy({ documentPath: 'alpha.md' });
    const stored = assetItem('alpha-1.md', { brainId: NEW_BRAIN, assetReason: 'over_edit_limit' });
    const requests: string[] = [];
    const api = createPublicApiClient({
      connection: { connectionType: 'browser' },
      origin: 'https://project.example',
      validation: 'full',
      fetch: async (url, init) => {
        const request = new Request(url, init);
        requests.push(new URL(request.url).pathname);
        if (requests.length === 1) throw new TypeError('Failed to fetch');
        if (request.method === 'POST') return Response.json(stored, { status: 201 });
        return Response.json({ ...stored, sha256: '0'.repeat(64) });
      },
    });
    const move = () => moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, api);
    await expect(move()).rejects.toMatchObject({ name: 'PendingWritingPartlyMovedError' });
    await expect(move()).rejects.toMatchObject({
      name: 'PendingWritingPartlyMovedError',
      cause: { name: 'PendingWritingTargetOccupiedError' },
    });
    expect(requests.at(-1)).toBe(`/v1/brains/${NEW_BRAIN}/assets/${stored.id}`);
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toHaveLength(1);
  });

  test('an import rejected part-way keeps the writing and its record, reports what arrived, and a retry sends only the rest', async () => {
    writingWaitsForReadyBrain();
    await storeCopy({ documentPath: 'alpha.md' });
    await storeCopy({ documentPath: 'beta.md' });
    const offline = new TypeError('Failed to fetch');
    const { api, imported, keys } = importClient(
      (path, attempt) => (path === 'beta.md' && attempt === 2 ? offline : undefined),
      { 'alpha.md': 'alpha-1.md' },
    );

    await expect(
      moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, api),
    ).rejects.toMatchObject({ name: 'PendingWritingPartlyMovedError', arrived: ['alpha-1.md'] });
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toHaveLength(2);
    expect(readPendingBrains(ACCOUNT)).toEqual([
      expect.objectContaining({ brainId: FAILED_BRAIN, phase: 'failed' }),
    ]);

    resetPendingBrainsForTests();
    expect(await moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, api)).toEqual([
      'alpha-1.md',
      'beta.md',
    ]);
    expect(imported.map(({ path }) => path)).toEqual(['alpha.md', 'beta.md']);
    expect(keys).toEqual([expect.any(String), expect.any(String), keys[1]]);
    expect(keys[1]).not.toBe(keys[0]);
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toEqual([]);
    expect(readPendingBrains(ACCOUNT)).toEqual([]);
  });

  test('reports the pages it created when only the clean-up fails', async () => {
    writingWaitsForReadyBrain();
    await storeCopy({ documentPath: 'untitled.md' });
    vi.spyOn(indexedDB, 'deleteDatabase').mockImplementationOnce(() => {
      const request = { error: new DOMException('blocked', 'UnknownError') } as {
        error: DOMException;
        onerror?: () => void;
      };
      queueMicrotask(() => request.onerror?.());
      return request as unknown as IDBOpenDBRequest;
    });

    await expect(
      moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, importClient().api),
    ).rejects.toMatchObject({
      name: 'PendingWritingSourceNotClearedError',
      documentPaths: ['untitled.md'],
    });
  });

  test('never clears a copy it could not read, while still moving the pages it could', async () => {
    writingWaitsForReadyBrain();
    await storeCopy({ documentPath: 'alpha.md' });
    await storeCopy({ documentPath: 'beta.md' });
    undecodableCopies.add('beta.md');
    const { api, imported } = importClient();

    await expect(
      moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, api),
    ).rejects.toMatchObject({
      name: 'PendingWritingUnreadableError',
      documentPaths: ['beta.md'],
      arrived: ['alpha.md'],
    });
    expect(imported.map(({ path }) => path)).toEqual(['alpha.md']);
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toHaveLength(2);
  });

  test('sends each copy as its own page, a page with two differing views as both versions under headings, and text outside ASCII intact', async () => {
    writingWaitsForReadyBrain();
    await storeCopy(
      { documentPath: 'untitled.md', branch: 'main' },
      contentOf('Café ☕ 日本\n', 'Café source\n'),
    );
    await storeCopy(
      { documentPath: 'untitled.md', branch: 'feature' },
      contentOf('Feature words.\n'),
    );
    const { api, imported } = importClient();

    await moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, api);

    expect(imported).toEqual(
      expect.arrayContaining([
        {
          path: 'untitled.md',
          body: '## untitled.md (version from the source view)\n\nCafé source\n\n## untitled.md (version from the visual editor)\n\nCafé ☕ 日本\n',
        },
        { path: 'untitled.md', body: 'Feature words.\n' },
      ]),
    );
    expect(imported).toHaveLength(2);
  });
});

describe('moving writing with nothing left to move, or a copy that cannot be read', () => {
  test('finishes the clean-up and clears the record when nothing is left to move into a ready Brain', async () => {
    writingWaitsForReadyBrain();
    const { api, imported } = importClient();

    expect(await moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, api)).toEqual([]);
    expect(imported).toEqual([]);
    expect(readPendingBrains(ACCOUNT)).toEqual([]);
  });

  test('finishes the clean-up and clears the record when nothing is left to move into a Brain still being set up', async () => {
    failedRecord();
    newBrainRecord();

    expect(await moveFailedWritingToBrain(ACCOUNT, FAILED_BRAIN, NEW_BRAIN)).toEqual([]);
    expect(readPendingBrains(ACCOUNT).map(({ brainId }) => brainId)).toEqual([NEW_BRAIN]);
  });

  test('counts a copy with no stored writing as nothing to move, not as unreadable', async () => {
    writingWaitsForReadyBrain();
    await storeCopy({ documentPath: 'alpha.md' });
    await storeCopy({ documentPath: 'beta.md' });
    emptyCopies.add('beta.md');
    const { api, imported } = importClient();

    expect(await moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, api)).toEqual([
      'alpha.md',
    ]);
    expect(imported.map(({ path }) => path)).toEqual(['alpha.md']);
    expect(readPendingBrains(ACCOUNT)).toEqual([]);
  });

  test('a stop on a later attempt still reports the pages an earlier attempt delivered', async () => {
    writingWaitsForReadyBrain();
    await storeCopy({ documentPath: 'alpha.md' });
    await storeCopy({ documentPath: 'beta.md' });
    const { api } = importClient(
      (path) => (path === 'beta.md' ? new TypeError('offline') : undefined),
      { 'alpha.md': 'alpha-1.md' },
    );
    await expect(
      moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, api),
    ).rejects.toMatchObject({
      arrived: ['alpha-1.md'],
    });

    await expect(
      moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, api),
    ).rejects.toMatchObject({
      name: 'PendingWritingPartlyMovedError',
      arrived: ['alpha-1.md'],
    });
  });

  test('a copy that fails to decode after a page arrived reports that page', async () => {
    writingWaitsForReadyBrain();
    await storeCopy({ documentPath: 'alpha.md' });
    await storeCopy({ documentPath: 'beta.md' });
    undecodableCopies.add('beta.md');

    await expect(
      moveFailedWritingInto(ACCOUNT, FAILED_BRAIN, CARRIED_TO, importClient().api),
    ).rejects.toMatchObject({ name: 'PendingWritingUnreadableError', arrived: ['alpha.md'] });
    expect(await listPendingWriting(ACCOUNT, FAILED_BRAIN)).toHaveLength(2);
  });
});
