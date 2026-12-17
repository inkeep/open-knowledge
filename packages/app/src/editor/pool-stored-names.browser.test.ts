import type { LoneFileDigest, ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { createClientPersistence, listAccountBoundCopies } from './client-persistence';
import { pendingDocumentsRecords } from './pending-document-sync';
import {
  announceDraftChange,
  beginPendingDraftMove,
  draftsInPendingMoves,
  withPendingDrafts,
} from './pending-draft-moves';
import { ProviderPool } from './provider-pool.test-helper';
import {
  RecoveryPreservationError,
  readRecoveredEdits,
  saveRecoveredEdit,
} from './recovered-edits';
import { readReplayOutboxEntry, writeReplayOutboxEntry } from './replay-outbox';
import { cloudBrainScope, localBrainScope } from './stored-names.test-helper';

const CLOUD =
  'ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_1a2b/b/3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const LOCAL = 'ok@local/11111111-2222-4333-8444-555555555555';
const FILE = 'ok@file/0123456789abcdef';
const SECOND_BRAIN = '0e8c9a52-6b1d-4f6e-9c3a-2d7b5e4f1a90';

const cloudBrain = cloudBrainScope('usr_1a2b');
const localBrain = localBrainScope();
const loneFile: ScopedStorageScope = {
  per: 'lone-file',
  digest: '0123456789abcdef' as LoneFileDigest,
};

const pools: ProviderPool[] = [];

afterEach(async () => {
  for (const pool of pools.splice(0)) pool.dispose();
  window.localStorage.clear();
  for (const { name } of await indexedDB.databases())
    if (name !== undefined)
      await new Promise<void>((resolve) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => resolve();
      });
});

async function databaseNames(): Promise<string[]> {
  return (await indexedDB.databases()).flatMap(({ name }) => (name === undefined ? [] : [name]));
}

interface CopyAt {
  readonly storageScope: ScopedStorageScope;
  readonly accountId?: string;
  readonly serverInstanceId?: string;
}

async function keepCopy(at: CopyAt, text: string): Promise<void> {
  const doc = new Y.Doc();
  const copy = createClientPersistence({
    ...at,
    serverInstanceId: at.serverInstanceId ?? '',
    branch: 'main',
    documentPath: 'notes/plan',
    doc,
  });
  await copy.whenSynced;
  doc.getText('source').insert(0, text);
  await copy.flushFullState();
  await copy.destroy();
  doc.destroy();
}

async function copyText(at: CopyAt): Promise<string> {
  const doc = new Y.Doc();
  const copy = createClientPersistence({
    ...at,
    serverInstanceId: at.serverInstanceId ?? '',
    branch: 'main',
    documentPath: 'notes/plan',
    doc,
  });
  try {
    await copy.whenSynced;
    return doc.getText('source').toString();
  } finally {
    await copy.destroy();
    doc.destroy();
  }
}

async function claimOf(pool: ProviderPool, documentPath: string): Promise<Record<string, unknown>> {
  const entry = pool.open(documentPath);
  if (entry === null) throw new Error('expected the page to open');
  return JSON.parse(String(await entry.provider.getToken())) as Record<string, unknown>;
}

function openPool(storageScope: ScopedStorageScope | undefined, accountId?: string) {
  const pool = new ProviderPool(3, 'ws://127.0.0.1:1/collab', {
    storageScope,
    ...(accountId === undefined ? {} : { accountId, storageNamespace: 'brain' }),
  });
  pools.push(pool);
  return pool;
}

describe('a document copy', () => {
  test('of a Cloud brain is kept under its brain and account, and read back only there', async () => {
    await keepCopy({ storageScope: cloudBrain, accountId: 'usr_1a2b' }, 'Plan for the launch.');

    expect(await databaseNames()).toContain(`${CLOUD}:ydoc-v1:main:notes%2Fplan`);
    expect(await copyText({ storageScope: cloudBrain, accountId: 'usr_1a2b' })).toBe(
      'Plan for the launch.',
    );
    expect(
      await copyText({
        storageScope: cloudBrainScope('usr_1a2b', SECOND_BRAIN),
        accountId: 'usr_1a2b',
      }),
    ).toBe('');
  });

  test('of one account is not read by an account whose id it begins with', async () => {
    await keepCopy({ storageScope: cloudBrainScope('usr_12'), accountId: 'usr_12' }, 'Theirs.');

    expect(await copyText({ storageScope: cloudBrainScope('usr_1'), accountId: 'usr_1' })).toBe('');
    expect(await copyText({ storageScope: cloudBrainScope('usr_12'), accountId: 'usr_12' })).toBe(
      'Theirs.',
    );
  });

  test('of a local brain or a lone file keeps the server instance it was written under', async () => {
    await keepCopy({ storageScope: localBrain, serverInstanceId: 'inst-1' }, 'Local plan.');
    await keepCopy({ storageScope: loneFile, serverInstanceId: 'inst-1' }, 'File plan.');

    const names = await databaseNames();
    expect(names).toContain(`${LOCAL}:ydoc-v1:main:inst-1:notes%2Fplan`);
    expect(names).toContain(`${FILE}:ydoc-v1:main:inst-1:notes%2Fplan`);
    expect(await copyText({ storageScope: localBrain, serverInstanceId: 'inst-1' })).toBe(
      'Local plan.',
    );
    expect(await copyText({ storageScope: loneFile, serverInstanceId: 'inst-1' })).toBe(
      'File plan.',
    );
    expect(
      await copyText({ storageScope: localBrainScope(SECOND_BRAIN), serverInstanceId: 'inst-1' }),
    ).toBe('');
  });

  test("a scan for a brain's copies lists only that brain's copies of that account", async () => {
    await keepCopy({ storageScope: cloudBrainScope('usr_1'), accountId: 'usr_1' }, 'Mine.');
    await keepCopy({ storageScope: cloudBrainScope('usr_12'), accountId: 'usr_12' }, 'Theirs.');
    await keepCopy(
      { storageScope: cloudBrainScope('usr_1', SECOND_BRAIN), accountId: 'usr_1' },
      'Other brain.',
    );

    expect(await listAccountBoundCopies(cloudBrainScope('usr_1'), 'usr_1')).toEqual([
      {
        storageScope: cloudBrainScope('usr_1'),
        accountId: 'usr_1',
        branch: 'main',
        documentPath: 'notes/plan',
      },
    ]);
  });
});

describe('the replay outbox', () => {
  test("keeps a document's unsent edits under its brain, and no other brain or account reads them", async () => {
    const entry = { delta: new Uint8Array([1]), fullState: new Uint8Array([2, 3]) };
    expect(
      await writeReplayOutboxEntry(
        { storageScope: cloudBrain, branch: 'main', documentPath: 'notes/plan' },
        entry,
      ),
    ).toBe(true);
    await writeReplayOutboxEntry(
      { storageScope: cloudBrainScope('usr_12'), branch: 'main', documentPath: 'notes/plan' },
      entry,
    );
    await writeReplayOutboxEntry(
      { storageScope: localBrain, branch: 'main', documentPath: 'notes/plan' },
      entry,
    );

    const names = await databaseNames();
    expect(names).toContain(`${CLOUD}:replay-outbox-v1:main:notes%2Fplan`);
    expect(names).toContain(`${LOCAL}:replay-outbox-v1:main:notes%2Fplan`);
    const read = await readReplayOutboxEntry({
      storageScope: cloudBrain,
      branch: 'main',
      documentPath: 'notes/plan',
    });
    expect(Array.from(read?.fullState ?? [])).toEqual([2, 3]);
    expect(
      await readReplayOutboxEntry({
        storageScope: cloudBrainScope('usr_1a2b', SECOND_BRAIN),
        branch: 'main',
        documentPath: 'notes/plan',
      }),
    ).toBeNull();
    expect(
      await readReplayOutboxEntry({
        storageScope: cloudBrainScope('usr_1'),
        branch: 'main',
        documentPath: 'notes/plan',
      }),
    ).toBeNull();
  });
});

describe('recovered edits', () => {
  test('are kept in one database per brain, and no other brain or account reads them', async () => {
    const edit = {
      documentPath: 'notes/plan',
      branch: 'main',
      markdown: 'Unsent.',
      editorKind: undefined,
    };
    await saveRecoveredEdit({ namespace: null, storageScope: cloudBrain }, edit);
    await saveRecoveredEdit({ namespace: null, storageScope: cloudBrainScope('usr_12') }, edit);
    await saveRecoveredEdit({ namespace: null, storageScope: localBrain }, edit);

    const names = await databaseNames();
    expect(names).toContain(`${CLOUD}:recovered-edits-v2`);
    expect(names).toContain(`${LOCAL}:recovered-edits-v2`);
    expect(
      (await readRecoveredEdits({ namespace: null, storageScope: cloudBrain })).map(
        ({ markdown }) => markdown,
      ),
    ).toEqual(['Unsent.']);
    expect(
      await readRecoveredEdits({
        namespace: null,
        storageScope: cloudBrainScope('usr_1a2b', SECOND_BRAIN),
      }),
    ).toEqual([]);
    expect(
      await readRecoveredEdits({ namespace: null, storageScope: cloudBrainScope('usr_1') }),
    ).toEqual([]);
  });
});

describe("the pool's records of a brain", () => {
  test("keep each document's lineage epoch under the brain, for the next pool of that brain only", async () => {
    const writer = openPool(localBrain);
    writer.setExpectedServerInstanceId('inst-1');
    const entry = writer.open('notes/plan');
    if (entry?.kind !== 'active') throw new Error('expected an active page');
    entry.observerCleanup = () => {};
    entry.provider.document.getMap('lifecycle').set('epoch', 'epoch-one');
    entry.provider.emit('synced', { state: true });

    expect(
      JSON.parse(window.localStorage.getItem(`${LOCAL}:doc-lineage-epochs-v1`) ?? 'null'),
    ).toMatchObject({ epochs: { 'notes/plan': 'epoch-one' } });
    const reader = openPool(localBrain);
    reader.setExpectedServerInstanceId('inst-1');
    expect((await claimOf(reader, 'notes/plan')).expectedDocLineageEpoch).toBe('epoch-one');
    const stranger = openPool(localBrainScope(SECOND_BRAIN));
    stranger.setExpectedServerInstanceId('inst-1');
    expect((await claimOf(stranger, 'notes/plan')).expectedDocLineageEpoch).toBe(undefined);
  });

  test('list the documents waiting to sync under the Cloud brain', () => {
    const pool = new ProviderPool(3, 'ws://127.0.0.1:1/collab', {
      storageScope: cloudBrain,
      accountId: 'usr_1a2b',
      storageNamespace: 'brain',
      backgroundSync: true,
    });
    pools.push(pool);
    const entry = pool.open('notes/plan');
    if (entry?.kind !== 'active') throw new Error('expected an active page');
    entry.provider.document.getText('source').insert(0, 'Typed offline.');

    expect(
      Object.keys(
        JSON.parse(window.localStorage.getItem(`${CLOUD}:pending-documents-v1:_unknown_`) ?? '{}'),
      ),
    ).toEqual(['notes/plan']);
    expect(pendingDocumentsRecords(cloudBrain)).toHaveLength(1);
    expect(pendingDocumentsRecords(cloudBrainScope('usr_1a2b', SECOND_BRAIN))).toEqual([]);
    expect(pendingDocumentsRecords(cloudBrainScope('usr_1'))).toEqual([]);
  });

  test('keep no copy, outbox or record when they have no storage scope, and keep unsent writing open rather than drop it', async () => {
    const pool = openPool(undefined);
    pool.setExpectedServerInstanceId('inst-1');
    const entry = pool.open('notes/plan');
    if (entry?.kind !== 'active') throw new Error('expected an active page');
    entry.observerCleanup = () => {};
    entry.provider.document.getMap('lifecycle').set('epoch', 'epoch-one');
    entry.provider.emit('synced', { state: true });
    entry.provider.document.getText('source').insert(0, 'Typed here.');

    await expect(pool.closeAndClearPersistence('notes/plan')).rejects.toBeInstanceOf(
      RecoveryPreservationError,
    );
    expect(pool.peek('notes/plan')?.provider.document.getText('source').toString()).toBe(
      'Typed here.',
    );
    expect(entry.persistence).toBeNull();
    expect(window.localStorage.length).toBe(0);
    expect(await databaseNames()).toEqual([]);
  });
});

describe('the drafts of a Brain being set up', () => {
  const drafts = { accountId: 'usr_1a2b', storageScope: cloudBrain };
  const move = { branch: 'main', fromDocumentPath: 'untitled', toDocumentPath: 'ideas' };

  test('record an interrupted move and an announced change under the Cloud brain', () => {
    beginPendingDraftMove(drafts, move);
    announceDraftChange(drafts, { fromDocumentPath: 'untitled', toDocumentPath: 'ideas' });

    expect(
      JSON.parse(window.localStorage.getItem(`${CLOUD}:pending-draft-moves-v1`) ?? '[]'),
    ).toEqual([{ branch: 'main', fromDocName: 'untitled', toDocName: 'ideas', phase: 'started' }]);
    expect(
      JSON.parse(window.localStorage.getItem(`${CLOUD}:pending-draft-change-v1`) ?? 'null'),
    ).toMatchObject({ fromDocName: 'untitled', toDocName: 'ideas' });
    expect([...draftsInPendingMoves(drafts)].sort()).toEqual(['ideas', 'untitled']);
    expect(
      draftsInPendingMoves({
        accountId: 'usr_1a2b',
        storageScope: cloudBrainScope('usr_1a2b', SECOND_BRAIN),
      }).size,
    ).toBe(0);
  });

  test('of one account are not read by an account whose id it begins with', () => {
    beginPendingDraftMove({ accountId: 'usr_12', storageScope: cloudBrainScope('usr_12') }, move);

    expect(
      draftsInPendingMoves({ accountId: 'usr_1', storageScope: cloudBrainScope('usr_1') }).size,
    ).toBe(0);
  });

  test("are changed under the Cloud brain's drafts lock", async () => {
    const held = await withPendingDrafts(drafts, async () =>
      ((await navigator.locks.query()).held ?? []).map(({ name }) => name),
    );

    expect(held).toContain(`${CLOUD}:pending-drafts-v1`);
  });
});
