import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BrainTransaction as ProjectTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import {
  applyLocalBrainMigrations as applyLocalProjectMigrations,
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { AssetId, PathFold, RelPath, Sha256Hex, StatHints } from './asset-model.ts';
import { CustodyStore, type Settlement } from './custody-store.ts';

let directory: string;
let db: NodeProjectDb;
let rejectedTable: string | undefined;
const key = { workspaceId: 'project', docId: 'doc' };
const settlement: Settlement = {
  key,
  seq: 1,
  replicaUpdate: new Uint8Array([1, 2]),
  baseBytes: new TextEncoder().encode('# exact\r\n'),
  pendingOps: [{ opId: 'op', payload: new Uint8Array([3]) }],
  mapping: { relPath: 'doc.md' },
};

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-custody-transaction-'));
  rejectedTable = undefined;
  db = openNodeSqliteDb(join(directory, 'project.sqlite'), {
    interceptor: (sql) => {
      if (rejectedTable && sql.startsWith(`INSERT INTO ${rejectedTable}`)) {
        throw new Error('injected custody failure');
      }
    },
  });
  await applyLocalProjectMigrations(db);
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', ['project', 'Project']);
  });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

function createDoc(tx: ProjectTransaction): void {
  tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
    'doc',
    'project',
    'doc',
    'epoch',
  ]);
}

test('canonical registry and custody commit on one connection and survive reopen', async () => {
  await db.transaction((tx) => {
    createDoc(tx);
    CustodyStore.fromTransaction(tx).commit(settlement);
  });
  db.close();
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  expect((await db.query('SELECT doc_id FROM docs')).rows).toEqual([{ doc_id: 'doc' }]);
  await db.transaction((tx) => {
    const custody = CustodyStore.fromTransaction(tx);
    expect(Array.from(custody.readBase(key)?.baseBytes ?? [])).toEqual(
      Array.from(settlement.baseBytes),
    );
    expect(custody.readReplica(key)?.seq).toBe(1);
    expect(
      custody.readPendingOps(key).map((op) => ({ opId: op.opId, payload: Array.from(op.payload) })),
    ).toEqual([{ opId: 'op', payload: [3] }]);
    expect(custody.readMapping(key)?.relPath).toBe('doc.md');
  });
});

test.each(['replica', 'pending_op', 'doc_mapping', 'base_content'])(
  'failure writing %s rolls back the canonical mutation and every custody phase',
  async (table) => {
    rejectedTable = table;
    await expect(
      db.transaction((tx) => {
        createDoc(tx);
        CustodyStore.fromTransaction(tx).commit(settlement);
      }),
    ).rejects.toThrow('injected custody failure');
    rejectedTable = undefined;
    db.close();
    db = openNodeSqliteDb(join(directory, 'project.sqlite'));
    for (const name of [
      'docs',
      'replica',
      'pending_op',
      'echo_marker',
      'doc_mapping',
      'base_content',
    ]) {
      expect((await db.query(`SELECT * FROM ${name}`)).rows).toEqual([]);
    }
  },
);

test('custody cannot commit independently of a later outer transaction failure', async () => {
  await expect(
    db.transaction((tx) => {
      createDoc(tx);
      CustodyStore.fromTransaction(tx).commit(settlement);
      throw new Error('outer failure');
    }),
  ).rejects.toThrow('outer failure');
  expect((await db.query('SELECT * FROM docs')).rows).toEqual([]);
  expect((await db.query('SELECT * FROM base_content')).rows).toEqual([]);
});

test('a borrowed custody store cannot close the brain or outlive its transaction', async () => {
  let borrowed: CustodyStore | undefined;
  await db.transaction((tx) => {
    borrowed = CustodyStore.fromTransaction(tx);
    expect(() => borrowed?.close()).toThrow('borrowed');
  });
  expect(db.closed).toBe(false);
  expect(() => borrowed?.readBase(key)).toThrow('no longer active');
});

test('local custody retains unresolved and resolved conflicts without the cloud retention cap', async () => {
  await db.transaction((tx) => {
    const custody = CustodyStore.fromTransaction(tx);
    for (let index = 0; index < 25; index++) {
      custody.recordConflict(
        key,
        { reason: 'external-edit', base: 'base', ours: `disk-${index}`, theirs: 'canonical' },
        index,
      );
    }
    expect(custody.readConflicts(key)).toHaveLength(25);
    custody.clearConflicts(key);
    expect(custody.readConflicts(key)).toHaveLength(0);
    expect(custody.docIdsWithConflicts(key.workspaceId)).toEqual([]);
    expect(custody.readConflicts(key, true)).toHaveLength(25);
    custody.commitDeletion(key, { relPath: 'doc.md', contentHash: 'hash' }, 26);
    expect(custody.readConflicts(key, true)).toHaveLength(25);
  });
});

test('clearing conflicts by reason prefix resolves only the matching rows', async () => {
  await db.transaction((tx) => {
    const custody = CustodyStore.fromTransaction(tx);
    for (const reason of ['refused:link', 'external-edit', 'refused:folder', 'refuse'])
      custody.recordConflict(key, { reason, base: 'base', ours: reason, theirs: 'canonical' });
    custody.clearConflicts(key, 'refused:');
    expect(custody.readConflicts(key).map((row) => row.reason)).toEqual([
      'external-edit',
      'refuse',
    ]);
    expect(custody.readConflicts(key, true)).toHaveLength(4);
  });
});

test('local tombstone consumption and age-based pruning retain recovery records', async () => {
  await db.transaction((tx) => {
    const custody = CustodyStore.fromTransaction(tx);
    custody.recordTombstone(key, { relPath: 'doc.md', contentHash: 'hash' }, 1);
    const tombstone = custody.findTombstoneByHash(key.workspaceId, 'hash');
    if (!tombstone) throw new Error('missing tombstone');
    custody.consumeTombstone(tombstone.id);
    custody.pruneTombstones(key.workspaceId, 1000);
    expect(custody.findTombstoneByHash(key.workspaceId, 'hash')).toBeNull();
    expect(custody.latestTombstoneAt(key, 'doc.md')).toBeNull();
    expect(tx.query('SELECT * FROM tombstone').rows).toHaveLength(1);
    expect(() => custody.purgeDoc(key)).toThrow('explicit verified deletion');
  });
});

test('a drain mark and the custody forget of its file commit together or not at all, across a reopen', () => {
  const path = join(directory, 'custody.db');
  const asset = '0b6f2d8e-3c1a-4d5e-9f70-1a2b3c4d5e6f' as AssetId;
  const shot = 'shots/shot.png' as RelPath;
  const fold = shot as string as PathFold;
  const hints: StatHints = { ino: '7', size: 42, mtimeMs: 1_700 };
  const drainAndForget = (store: CustodyStore) =>
    store.assets.atomically(() => {
      store.assets.markDrain('project', { relPath: shot, hints, markedMs: 50 });
      store.assets.forget('project', asset);
    });
  let store = CustodyStore.open(path);
  store.assets.claim('project', {
    assetId: asset,
    relPath: shot,
    sha256: 'a'.repeat(64) as Sha256Hex,
    byteLength: 42,
  });
  const raw = new DatabaseSync(path);
  raw.exec(`CREATE TRIGGER refuse_forget BEFORE DELETE ON asset_custody
    BEGIN SELECT RAISE(ABORT, 'injected custody failure'); END`);

  expect(() => drainAndForget(store)).toThrow('injected custody failure');
  store.close();
  store = CustodyStore.open(path);
  expect(store.assets.drainMarkAt('project', fold)).toBeNull();
  expect(store.assets.byAssetId('project', asset)?.relPath).toBe(shot);

  raw.exec('DROP TRIGGER refuse_forget');
  raw.close();
  drainAndForget(store);
  store.close();
  store = CustodyStore.open(path);
  expect(store.assets.drainMarkAt('project', fold)).toEqual({
    relPath: shot,
    relPathFold: fold,
    hints,
    markedMs: 50,
  });
  expect(store.assets.byAssetId('project', asset)).toBeNull();
  store.close();
});

test('handing a stored file to the document lane forgets its custody and adopts the document together or not at all, across a reopen', () => {
  const path = join(directory, 'custody.db');
  const asset = '5d2c8a1e-7b3f-4e9a-8c6d-2f1e0a9b8c7d' as AssetId;
  const app = 'src/app.ts' as RelPath;
  const adopted = { workspaceId: 'project', docId: 'src/app.ts' };
  const handOff = (store: CustodyStore) =>
    store.adoptStoredFile(
      asset,
      {
        key: adopted,
        seq: 1,
        replicaUpdate: new Uint8Array([1]),
        baseBytes: new TextEncoder().encode('export const a = 1;\r\n'),
        mapping: { relPath: app },
      },
      { reason: 'block-conflict', base: '', ours: 'local\n', theirs: 'cloud\n' },
    );
  let store = CustodyStore.open(path);
  store.assets.claim('project', {
    assetId: asset,
    relPath: app,
    sha256: 'b'.repeat(64) as Sha256Hex,
    byteLength: 21,
  });
  const raw = new DatabaseSync(path);
  raw.exec(`CREATE TRIGGER refuse_adoption BEFORE INSERT ON doc_mapping
    BEGIN SELECT RAISE(ABORT, 'injected custody failure'); END`);

  expect(() => handOff(store)).toThrow('injected custody failure');
  store.close();
  store = CustodyStore.open(path);
  expect(store.assets.byAssetId('project', asset)?.relPath).toBe(app);
  expect(store.readMapping(adopted)).toBeNull();
  expect(store.readBase(adopted)).toBeNull();
  expect(store.readConflicts(adopted)).toEqual([]);

  raw.exec('DROP TRIGGER refuse_adoption');
  raw.close();
  handOff(store);
  store.close();
  store = CustodyStore.open(path);
  expect(store.assets.byAssetId('project', asset)).toBeNull();
  expect(store.readMapping(adopted)?.relPath).toBe(app);
  expect(new TextDecoder().decode(store.readBase(adopted)?.baseBytes)).toBe(
    'export const a = 1;\r\n',
  );
  expect(store.readConflicts(adopted).map(({ ours, theirs }) => ({ ours, theirs }))).toEqual([
    { ours: 'local\n', theirs: 'cloud\n' },
  ]);
  store.close();
});

test('a borrowed custody store keeps one link record per path in the brain database', async () => {
  const link = {
    relPath: '.claude/skills',
    target: '../.agents/skills',
    diskTarget: '../.agents/skills',
    diskForm: 'symlink',
    diskType: 'dir',
    fileId: '9007199254740993',
    seq: 1,
  } as const;
  await db.transaction((tx) => {
    const links = CustodyStore.fromTransaction(tx).symlinks;
    links.record('project', link);
    links.record('project', { ...link, relPath: '.cursor/skills', fileId: null, diskType: null });
    links.record('project', {
      ...link,
      target: '../.agents/other',
      diskTarget: '../.agents/other',
      seq: 2,
    });
    links.record('other', link);
  });
  await db.transaction((tx) => {
    const links = CustodyStore.fromTransaction(tx).symlinks;
    expect(links.list('project')).toEqual([
      { ...link, target: '../.agents/other', diskTarget: '../.agents/other', seq: 2 },
      { ...link, relPath: '.cursor/skills', fileId: null, diskType: null },
    ]);
    links.forget('project', '.claude/skills');
    expect(links.read('project', '.claude/skills')).toBe(null);
    expect(links.read('other', '.claude/skills')).toEqual(link);
  });
});
