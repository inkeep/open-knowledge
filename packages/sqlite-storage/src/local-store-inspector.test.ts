import { createHash } from 'node:crypto';
import {
  type BigIntStats,
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { applyLocalBrainMigrations } from './db/migrate.ts';
import { migrations } from './db/migrations.generated.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './db/open.ts';
import { preSquashLedger } from './db/pre-squash-ledger.ts';
import { recordBrainOpen } from './identity/brain-opens.ts';
import { type InspectLocalStoreOptions, inspectLocalStore } from './local-store-inspector.ts';

const dirs: string[] = [];
const handles: NodeBrainDb[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const db of handles.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const BRAIN_ID = '11111111-1111-4111-8111-111111111111';

async function importedStore(
  options: { readonly now?: () => number } = {},
): Promise<{ db: NodeBrainDb; file: string }> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-inspect-')));
  dirs.push(dir);
  const file = join(dir, 'project.sqlite');
  const db = openNodeSqliteDb(file, options.now === undefined ? {} : { now: options.now });
  handles.push(db);
  await applyLocalBrainMigrations(db);
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [
      '11111111-1111-4111-8111-111111111111',
      'Local project',
    ]);
    tx.query(
      `INSERT INTO local_projection_bindings (binding_id, brain_id, generation, binding_epoch, state, root_path)
       VALUES (?, ?, ?, 1, 'active', ?)`,
      [
        '11111111-1111-4111-8111-111111111111',
        '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222',
        '/Users/me/notes',
      ],
    );
    tx.query(
      `INSERT INTO local_import_manifests (binding_id, root_device, root_inode, namespace_version, inventory_round)
       VALUES (?, '16777233', '4242', 1, 'round')`,
      ['11111111-1111-4111-8111-111111111111'],
    );
  });
  return { db, file };
}

const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

function closeWriter(db: NodeBrainDb): void {
  db.close();
  handles.splice(handles.indexOf(db), 1);
}

async function renameAndClose(file: string, name: string): Promise<void> {
  const db = openNodeSqliteDb(file);
  try {
    await db.transaction((tx) => {
      tx.query('UPDATE brains SET name = ? WHERE brain_id = ?', [name, BRAIN_ID]);
    });
  } finally {
    db.close();
  }
}

const AN_HOUR_MS = 60 * 60 * 1000;

const indexWrittenAt = (file: string): bigint => statSync(`${file}-shm`, { bigint: true }).mtimeNs;

function backdateIndexAnHour(file: string): bigint {
  const index = `${file}-shm`;
  const anHourEarlier = new Date(statSync(index).mtimeMs - AN_HOUR_MS);
  utimesSync(index, anHourEarlier, anHourEarlier);
  return indexWrittenAt(file);
}

async function closedStoreAnHourAfterItsFirstInspection(
  options: InspectLocalStoreOptions = {},
): Promise<string> {
  const { db, file } = await importedStore();
  closeWriter(db);
  inspectLocalStore(file, options);
  expect(statSync(`${file}-wal`).size).toBe(0);
  backdateIndexAnHour(file);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + AN_HOUR_MS);
  return file;
}

const INDEX_HEADER_COPIES_BYTES = 96;

const indexHeaders = (file: string): Buffer =>
  readFileSync(`${file}-shm`).subarray(0, INDEX_HEADER_COPIES_BYTES);

function putIndexHeaders(file: string, headers: Buffer): void {
  const fd = openSync(`${file}-shm`, 'r+');
  try {
    writeSync(fd, headers, 0, headers.length, 0);
  } finally {
    closeSync(fd);
  }
}

describe('inspectLocalStore', () => {
  test('reads the brain and its folder binding while a writer holds the store open', async () => {
    const { file } = await importedStore();
    const before = digest(file);
    const inspection = inspectLocalStore(file);
    expect(inspection).toEqual({
      ok: true,
      schema: 'current',
      brains: [
        {
          brainId: '11111111-1111-4111-8111-111111111111',
          name: 'Local project',
          description: '',
          createdAt: expect.any(Number),
        },
      ],
      bindings: [
        {
          bindingId: '11111111-1111-4111-8111-111111111111',
          projectId: '11111111-1111-4111-8111-111111111111',
          generation: '22222222-2222-4222-8222-222222222222',
          state: 'active',
          rootPath: '/Users/me/notes',
        },
      ],
      lastOpens: [],
    });
    expect(digest(file)).toBe(before);
  });

  test('reads when each brain’s record was created', async () => {
    const { db, file } = await importedStore();
    await db.transaction((tx) => {
      tx.query('UPDATE brains SET created_at = ? WHERE brain_id = ?', [
        1_764_000_000_123,
        BRAIN_ID,
      ]);
    });
    closeWriter(db);

    const inspection = inspectLocalStore(file);

    expect(inspection).toMatchObject({
      ok: true,
      brains: [{ brainId: BRAIN_ID, name: 'Local project', createdAt: 1_764_000_000_123 }],
    });
  });

  test('a store migrated past the versions this build knows is reported, not read', async () => {
    const { file } = await importedStore();
    const inspection = inspectLocalStore(file, { migrations: migrations.slice(0, -1) });
    expect(inspection).toMatchObject({ ok: false, reason: 'newer-schema' });
  });

  test('a squashed build can still discover a folder with the exact earlier history', async () => {
    const { db, file } = await importedStore();
    await db.transaction((tx) => {
      tx.query('DELETE FROM __drizzle_migrations');
      for (const [createdAt, hash] of preSquashLedger.slice(0, 99))
        tx.query('INSERT INTO __drizzle_migrations (created_at, hash) VALUES (?, ?)', [
          createdAt,
          hash,
        ]);
    });
    const inspection = inspectLocalStore(file, {
      includeRootIdentity: true,
    });
    expect(inspection).toMatchObject({
      ok: true,
      schema: 'older',
      bindings: [{ projectId: BRAIN_ID, rootIdentity: { device: '16777233', inode: '4242' } }],
    });
  });

  test('a store missing later migrations is still listed as older', async () => {
    const { file } = await importedStore();
    const inspection = inspectLocalStore(file, {
      migrations: [
        ...migrations,
        { sql: [], hash: 'future', folderMillis: Number.MAX_SAFE_INTEGER },
      ],
    });
    expect(inspection).toMatchObject({ ok: true, schema: 'older' });
  });

  test('a store an earlier version wrote before the brain rename is read under its own names, unchanged', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-inspect-')));
    dirs.push(dir);
    const file = join(dir, 'project.sqlite');
    const db = openNodeSqliteDb(file);
    handles.push(db);
    await db.query('CREATE TABLE projects (project_id TEXT, name TEXT, created_at INTEGER)');
    await db.query("INSERT INTO projects VALUES (?, 'Earlier project', 1)", [BRAIN_ID]);
    await db.query(
      'CREATE TABLE local_projection_bindings (binding_id TEXT, project_id TEXT, generation TEXT, state TEXT, root_path TEXT)',
    );
    await db.query(
      "INSERT INTO local_projection_bindings VALUES (?, ?, '22222222-2222-4222-8222-222222222222', 'active', '/Users/me/notes')",
      [BRAIN_ID, BRAIN_ID],
    );
    closeWriter(db);
    const before = digest(file);

    expect(inspectLocalStore(file)).toEqual({
      ok: true,
      schema: 'older',
      brains: [
        {
          brainId: '11111111-1111-4111-8111-111111111111',
          name: 'Earlier project',
          description: '',
          createdAt: expect.any(Number),
        },
      ],
      bindings: [
        {
          bindingId: '11111111-1111-4111-8111-111111111111',
          projectId: '11111111-1111-4111-8111-111111111111',
          generation: '22222222-2222-4222-8222-222222222222',
          state: 'active',
          rootPath: '/Users/me/notes',
        },
      ],
      lastOpens: [],
    });
    expect(digest(file)).toBe(before);
  });

  test('a store from before the table of brain visits is read as older, with no visit and its brain and folder binding as before', async () => {
    const { db, file } = await importedStore();
    await db.query('DROP TABLE brain_opens');
    await db.query(
      'DELETE FROM __drizzle_migrations WHERE created_at = (SELECT MAX(created_at) FROM __drizzle_migrations)',
    );
    closeWriter(db);
    const before = digest(file);

    expect(inspectLocalStore(file)).toEqual({
      ok: true,
      schema: 'older',
      brains: [
        {
          brainId: BRAIN_ID,
          name: 'Local project',
          description: '',
          createdAt: expect.any(Number),
        },
      ],
      bindings: [
        {
          bindingId: BRAIN_ID,
          projectId: BRAIN_ID,
          generation: '22222222-2222-4222-8222-222222222222',
          state: 'active',
          rootPath: '/Users/me/notes',
        },
      ],
      lastOpens: [],
    });
    expect(digest(file)).toBe(before);
  });

  test('a brain visited by several people answers the latest of their visits', async () => {
    let clock = 0;
    const { db, file } = await importedStore({ now: () => clock });
    for (const [principalId, at] of [
      ['person-a', 1_000],
      ['person-b', 3_000],
      ['person-c', 2_000],
    ] as const) {
      clock = at;
      await recordBrainOpen(db, { brainId: BRAIN_ID, principalId });
    }

    expect(inspectLocalStore(file)).toMatchObject({
      ok: true,
      lastOpens: [{ brainId: BRAIN_ID, lastOpenedAt: 3_000 }],
    });
  });

  test.each([
    {
      store: 'a readable store',
      options: {},
      answer: {
        ok: true,
        brains: [{ brainId: BRAIN_ID, name: 'Local project', createdAt: expect.any(Number) }],
      },
    },
    {
      store: 'a store migrated past the versions this build knows',
      options: { migrations: migrations.slice(0, -1) },
      answer: { ok: false, reason: 'newer-schema' },
    },
  ])(
    '$store left unchanged is answered again without rewriting its WAL index',
    async ({ options, answer }) => {
      const file = await closedStoreAnHourAfterItsFirstInspection(options);
      const answered = inspectLocalStore(file, options);
      expect(answered).toMatchObject(answer);
      const written = backdateIndexAnHour(file);

      expect(inspectLocalStore(file, options)).toEqual(answered);
      expect(inspectLocalStore(file, options)).toEqual(answered);
      expect(indexWrittenAt(file)).toBe(written);
    },
  );

  test('an inspection made while a writer stalls past the quiet bound before publishing its commit is not reused once it is published', async () => {
    const { db, file } = await importedStore();
    const beforeCommit = indexHeaders(file);
    await db.transaction((tx) => {
      tx.query('UPDATE brains SET name = ? WHERE brain_id = ?', ['Renamed project', BRAIN_ID]);
    });
    const published = indexHeaders(file);
    expect(published.equals(beforeCommit)).toBe(false);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(statSync(`${file}-wal`).mtime.getTime() + AN_HOUR_MS);

    putIndexHeaders(file, beforeCommit);
    expect(inspectLocalStore(file)).toMatchObject({
      ok: true,
      brains: [{ brainId: BRAIN_ID, name: 'Local project', createdAt: expect.any(Number) }],
    });
    putIndexHeaders(file, published);

    expect(inspectLocalStore(file)).toMatchObject({
      ok: true,
      brains: [{ brainId: BRAIN_ID, name: 'Renamed project', createdAt: expect.any(Number) }],
    });
  });

  test('a held answer is not reused after a connection that keeps the store open commits a change only its WAL holds', async () => {
    const file = await closedStoreAnHourAfterItsFirstInspection();
    const answered = inspectLocalStore(file);
    const written = backdateIndexAnHour(file);
    expect(inspectLocalStore(file)).toEqual(answered);
    expect(indexWrittenAt(file)).toBe(written);
    const mainFile = ({ size, mtimeNs, ctimeNs }: BigIntStats) => ({ size, mtimeNs, ctimeNs });
    const beforeCommit = mainFile(statSync(file, { bigint: true }));
    const writer = new Database(file);
    try {
      writer
        .prepare('UPDATE brains SET name = ? WHERE brain_id = ?')
        .run('Renamed project', BRAIN_ID);
      expect(mainFile(statSync(file, { bigint: true }))).toEqual(beforeCommit);
      expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);
      vi.setSystemTime(Date.now() + AN_HOUR_MS);

      expect(inspectLocalStore(file)).toMatchObject({
        ok: true,
        brains: [{ brainId: BRAIN_ID, name: 'Renamed project', createdAt: expect.any(Number) }],
      });
    } finally {
      writer.close();
    }
  });

  test('an answer read while the WAL, but not the main file, changed inside the quiet bound is read again at the next inspection', async () => {
    const file = await closedStoreAnHourAfterItsFirstInspection();
    const now = new Date();
    utimesSync(`${file}-wal`, now, now);
    const answered = inspectLocalStore(file);
    const written = backdateIndexAnHour(file);

    expect(inspectLocalStore(file)).toEqual(answered);
    expect(indexWrittenAt(file)).not.toBe(written);
  });

  test('a store whose WAL index went missing is answered again without rewriting the index once an inspection rebuilt it', async () => {
    const file = await closedStoreAnHourAfterItsFirstInspection();
    rmSync(`${file}-shm`);
    const answered = inspectLocalStore(file);
    expect(existsSync(`${file}-shm`)).toBe(true);
    const written = backdateIndexAnHour(file);

    expect(inspectLocalStore(file)).toEqual(answered);
    expect(indexWrittenAt(file)).toBe(written);
  });

  test('an inspection reads a change a writer committed and closed after the previous inspection', async () => {
    const file = await closedStoreAnHourAfterItsFirstInspection();
    expect(inspectLocalStore(file)).toMatchObject({
      ok: true,
      brains: [{ brainId: BRAIN_ID, name: 'Local project', createdAt: expect.any(Number) }],
    });

    await renameAndClose(file, 'Renamed project');
    expect(existsSync(`${file}-wal`)).toBe(false);

    expect(inspectLocalStore(file)).toMatchObject({
      ok: true,
      brains: [{ brainId: BRAIN_ID, name: 'Renamed project', createdAt: expect.any(Number) }],
    });
  });

  test('a store removed after an inspection is reported missing', async () => {
    const file = await closedStoreAnHourAfterItsFirstInspection();
    expect(inspectLocalStore(file)).toMatchObject({ ok: true });

    for (const path of [file, `${file}-wal`, `${file}-shm`]) rmSync(path, { force: true });

    expect(inspectLocalStore(file)).toMatchObject({ ok: false, reason: 'missing' });
  });

  test('a missing file is reported without creating it', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-inspect-')));
    dirs.push(dir);
    const file = join(dir, 'project.sqlite');
    expect(inspectLocalStore(file)).toMatchObject({ ok: false, reason: 'missing' });
    expect(() => readFileSync(file)).toThrow();
  });

  test('a file that is not a database is unreadable', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-inspect-')));
    dirs.push(dir);
    const file = join(dir, 'project.sqlite');
    writeFileSync(file, 'not sqlite at all, just some text padding it out');
    expect(inspectLocalStore(file)).toMatchObject({ ok: false, reason: 'unreadable' });
  });

  test.skipIf(process.platform === 'win32')(
    'a store whose path loops through symlinks is unreadable, not thrown',
    () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-inspect-')));
      dirs.push(dir);
      symlinkSync(join(dir, 'b'), join(dir, 'a'));
      symlinkSync(join(dir, 'a'), join(dir, 'b'));
      expect(inspectLocalStore(join(dir, 'a', 'project.sqlite'))).toMatchObject({
        ok: false,
        reason: 'unreadable',
      });
    },
  );

  test('a store another connection holds locked answers busy when asked not to wait', async () => {
    const { db, file } = await importedStore();
    closeWriter(db);
    const holder = new Database(file);
    try {
      holder.pragma('locking_mode = EXCLUSIVE');
      holder.exec('BEGIN EXCLUSIVE');
      holder.exec(
        "INSERT INTO brains (brain_id, name) VALUES ('33333333-3333-4333-8333-333333333333', 'held')",
      );
      expect(inspectLocalStore(file, { whenBusy: 'answer-at-once' })).toMatchObject({
        ok: false,
        reason: 'busy',
      });
    } finally {
      holder.close();
    }
    expect(inspectLocalStore(file, { whenBusy: 'answer-at-once' })).toMatchObject({ ok: true });
  });
});
