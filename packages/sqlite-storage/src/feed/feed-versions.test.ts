import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { ensureBrainFeedEnabled, suspendBrainFeedForImport } from './brain-feed.ts';
import {
  type BrainFeedKey,
  type BrainFeedVersionsRequest,
  type BrainFeedVersionsResult,
  compareBrainFeedKeys,
  parseBrainFeedVersionsRequest,
  readBrainFeedVersions,
} from './feed-versions.ts';

const BRAIN = '3f2e1d0c-9b8a-4765-8432-10fedcba9876';

let db: NodeBrainDb;

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  await db.query('INSERT INTO brains(brain_id,name) VALUES(?,?)', [BRAIN, 'Versions']);
});

afterEach(() => {
  db.close();
});

async function enable() {
  await db.transaction((tx) => ensureBrainFeedEnabled(tx));
}

async function folder(id: string, name: string) {
  await db.query('INSERT INTO folders(folder_id,brain_id,name) VALUES(?,?,?)', [id, BRAIN, name]);
}

async function doc(id: string, name: string, parent: string | null = null) {
  await db.query(
    'INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES(?,?,?,?,?)',
    [id, BRAIN, parent, name, 'epoch-1'],
  );
}

const read = (request: BrainFeedVersionsRequest = {}): Promise<BrainFeedVersionsResult> =>
  db.transaction((tx) => readBrainFeedVersions(tx, request), { mode: 'deferred' });

function keys(result: BrainFeedVersionsResult): string[] {
  return result.verdict === 'ok'
    ? result.entities.map((entity) => `${entity.kind}:${entity.id}`)
    : [];
}

describe('reading live entity versions by key window', () => {
  test('a disabled or suspended feed answers unavailable', async () => {
    expect(await read()).toEqual({ verdict: 'unavailable', reason: 'feed-disabled' });
    await db.transaction((tx) => suspendBrainFeedForImport(tx));
    await db.query('UPDATE brain_feed_state SET enabled = 1');
    expect(await read()).toEqual({ verdict: 'unavailable', reason: 'feed-suspended' });
  });

  test('windows walk folders and docs in key order across kinds, and say when more keys follow', async () => {
    await enable();
    await folder('f-b', 'beta');
    await folder('f-a', 'alpha');
    await doc('d-2', 'two', 'f-a');
    await doc('d-1', 'one');

    const first = await read({ limit: 2 });
    expect(keys(first)).toEqual(['doc:d-1', 'doc:d-2']);
    expect(first).toMatchObject({ verdict: 'ok', more: true });

    const second = await read({ after: { kind: 'doc', id: 'd-2' }, limit: 2 });
    expect(keys(second)).toEqual(['folder:f-a', 'folder:f-b']);
    expect(second).toMatchObject({ more: false });

    const exact = await read({ after: { kind: 'asset', id: '' }, limit: 4 });
    expect(keys(exact)).toHaveLength(4);
    expect(exact).toMatchObject({ more: false });
    expect(await read({ limit: 3 })).toMatchObject({ more: true });
  });

  test('each entity carries its live catalog version, its mirror at the current epoch and its feed position', async () => {
    await enable();
    await doc('d-1', 'one');
    await db.query(
      'INSERT INTO doc_md_heads(doc_id,epoch,seq,total_bytes,chunk_count) VALUES(?,?,?,?,?)',
      ['d-1', 'epoch-1', 7, 0, 1],
    );
    const result = await read();
    expect(result.verdict === 'ok' ? result.entities : []).toEqual([
      {
        kind: 'doc',
        id: 'd-1',
        feedPos: expect.any(Number),
        feedDeleted: false,
        live: {
          kind: 'doc',
          name: 'one',
          parentFolderId: null,
          deletedAt: null,
          updatedAt: expect.any(Number),
          currentEpoch: 'epoch-1',
          mirror: { epoch: 'epoch-1', seq: 7 },
        },
      },
    ]);
    await db.query("UPDATE docs SET current_epoch = 'epoch-2' WHERE doc_id = 'd-1'");
    const moved = await read();
    expect(moved.verdict === 'ok' ? moved.entities[0]?.live : undefined).toMatchObject({
      currentEpoch: 'epoch-2',
      mirror: null,
    });
  });

  test('a tombstone appears with no live version, and a live entity without a feed row appears with no position', async () => {
    await enable();
    await folder('f-gone', 'gone');
    await folder('f-kept', 'kept');
    await db.query("DELETE FROM folders WHERE folder_id = 'f-gone'");
    await db.query("DELETE FROM brain_feed WHERE entity_id = 'f-kept'");
    const result = await read();
    expect(result.verdict === 'ok' ? result.entities : []).toEqual([
      { kind: 'folder', id: 'f-gone', feedPos: expect.any(Number), feedDeleted: true, live: null },
      {
        kind: 'folder',
        id: 'f-kept',
        feedPos: null,
        feedDeleted: false,
        live: expect.objectContaining({ kind: 'folder', name: 'kept' }),
      },
    ]);
  });
});

describe('link versions', () => {
  test('a link window follows the folders and carries the link target and target kind', async () => {
    await folder('f1', 'docs');
    await db.query(
      `INSERT INTO symlinks(symlink_id,brain_id,parent_folder_id,name,name_fold,target,target_kind,updated_at)
       VALUES(?,?,?,?,?,?,?,?)`,
      ['l1', BRAIN, null, 'notes', 'notes', 'docs', 'folder', 7],
    );
    await enable();
    const result = await read({ after: { kind: 'folder', id: 'f1' } });
    if (result.verdict !== 'ok') throw new Error('feed unavailable');
    expect(result.entities).toEqual([
      {
        kind: 'symlink',
        id: 'l1',
        feedPos: null,
        feedDeleted: false,
        live: {
          kind: 'symlink',
          name: 'notes',
          parentFolderId: null,
          target: 'docs',
          targetKind: 'folder',
          deletedAt: null,
          updatedAt: 7,
        },
      },
    ]);
  });
});

describe('feed version requests and keys', () => {
  test('a request is bounded, and malformed keys and limits are refused', () => {
    expect(parseBrainFeedVersionsRequest({})).toEqual({
      after: { kind: 'asset', id: '' },
      limit: 256,
    });
    expect(parseBrainFeedVersionsRequest({ limit: 1_000_000 }).limit).toBe(1024);
    expect(() => parseBrainFeedVersionsRequest(null)).toThrow(TypeError);
    expect(() => parseBrainFeedVersionsRequest({ limit: 0 })).toThrow(TypeError);
    expect(() => parseBrainFeedVersionsRequest({ after: { kind: 'page', id: 'x' } })).toThrow(
      TypeError,
    );
  });

  test('keys order by kind, then by code point the way SQLite orders ids', () => {
    const keys: BrainFeedKey[] = [
      { kind: 'folder', id: 'a' },
      { kind: 'doc', id: '\u{1F600}' },
      { kind: 'doc', id: '�' },
      { kind: 'asset', id: 'z' },
      { kind: 'doc', id: 'ab' },
      { kind: 'doc', id: 'a' },
    ];
    const sorted = [...keys].sort(compareBrainFeedKeys);
    expect(sorted.map((key) => `${key.kind}:${key.id}`)).toEqual([
      'asset:z',
      'doc:a',
      'doc:ab',
      'doc:�',
      'doc:\u{1F600}',
      'folder:a',
    ]);
  });
});
