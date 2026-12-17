import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PathFold } from './asset-model.ts';
import {
  CustodyIntegrityError,
  CustodyOutdatedError,
  CustodyTooNewError,
  CustodyUnrecognizedError,
  isDamagedCustody,
} from './custody-errors.ts';
import {
  BETA_FIXTURES,
  FIXTURE_WORKSPACE,
  fixtureSql,
  storedBytes,
  storedRows,
  underCurrentNames,
  userVersion,
  withDatabase,
  writeCustody,
  writeCustodyWithRowsOnlyInTheLog,
} from './custody-fixtures.test-helper.ts';
import { schemaDifferences, schemaFacts } from './custody-schema-shape.ts';
import { CustodyStore } from './custody-store.ts';
import type { DaemonLogger } from './logger.ts';

const SILENT: DaemonLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const CURRENT_VERSION = 29;
const RESUME_NFC = 'notes/résumé.md'.normalize('NFC');
const RESUME_NFD = 'notes/résumé.md'.normalize('NFD');

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ok-daemon-custody-open-'));
  path = join(dir, 'custody.db');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function open(): CustodyStore {
  return CustodyStore.open(path, { logger: SILENT });
}

function openAndClose(): void {
  open().close();
}

function refusalOf(attempt: () => void): unknown {
  try {
    attempt();
  } catch (error) {
    return error;
  }
  throw new Error('the database opened');
}

function differencesFromANewDatabase(): readonly string[] {
  const fresh = join(dir, 'fresh.db');
  CustodyStore.open(fresh, { logger: SILENT }).close();
  return schemaDifferences(withDatabase(fresh, schemaFacts), withDatabase(path, schemaFacts));
}

test('a version 28 link follows the stored spelling of its mapped page on upgrade', () => {
  openAndClose();
  withDatabase(path, (db) =>
    db.exec(`
    INSERT INTO doc_mapping (workspace_id, doc_id, rel_path, seq)
    VALUES ('w', 'doc', 'notes/guide.MDX', 1);
    INSERT INTO asset_link (workspace_id, rel_path_fold, rel_path, doc_name, created_at, local_fold, local_path, sha256)
    VALUES ('w', 'a.png', 'a.png', 'notes/guide', 1, 'a.png', 'a.png', 'sha');
    PRAGMA user_version = 28;
  `),
  );

  openAndClose();
  openAndClose();

  expect(withDatabase(path, (db) => db.prepare('SELECT doc_name FROM asset_link').all())).toEqual([
    { doc_name: 'notes/guide.MDX' },
  ]);
});

test('version 28 repairs follow page IDs and keep uncertain work out of automatic edits', () => {
  openAndClose();
  withDatabase(path, (db) => {
    db.exec(`INSERT INTO doc_mapping (workspace_id, doc_id, rel_path, seq)
      VALUES ('w', 'a', 'one.md', 1), ('w', 'b', 'one.mdx', 1), ('w', 'c', 'two.md', 1),
             ('w', 'd', 'two.md.md', 1), ('w', 'e', 'three.md', 1), ('other', 'b', 'other.md', 1)`);
    const link = db.prepare(`INSERT INTO asset_link
      (workspace_id, rel_path_fold, rel_path, doc_name, page_id, created_at, local_fold, local_path,
       sha256, fix_to, fix_trigger, removing, local_inode, local_size, local_file_modified_at)
      VALUES ('w', 'a.png', 'a.png', ?, ?, ?, 'a.png', 'a.png', ?, 'new.png', 'naming', ?, 1, 2, 3)`);
    const sha = 'a'.repeat(64);
    link.run('one', null, 1, sha, 0);
    link.run('two.md', null, 2, sha, 1);
    link.run('previous', 'b', 3, sha, 0);
    link.run('two', 'd', 4, sha, 1);
    link.run('three.md', null, 5, sha, 0);
    link.run('three', null, 6, sha, 0);
    link.run('missing', null, 7, sha, 0);
    link.run('unknown.md', 'missing-id', 8, sha, 1);
    db.exec('PRAGMA user_version = 28');
  });

  openAndClose();
  const store = open();
  try {
    const { assets } = store;
    const fold = 'a.png' as PathFold;
    expect(assets.pendingLinkFixes('w').map((link) => link.documentPath)).toEqual([
      'one.mdx',
      'three.md',
    ]);
    expect(assets.pendingLinkRemovals('w').map((link) => link.documentPath)).toEqual(['two.md.md']);
    expect(assets.unresolvedLinks('other')).toEqual([]);
    const held = assets.unresolvedLinks('w');
    expect(held).toHaveLength(5);
    expect(held.filter((link) => link.removing)).toHaveLength(2);
    expect(assets.links('w')).toHaveLength(3);
    expect(assets.linksOf('w', fold)).toHaveLength(3);
    expect(assets.linksAt('w', fold)).toHaveLength(3);
    expect(assets.linksInLineage('w')).toHaveLength(3);
    assets.cancelLinkFixes('w', fold);
    assets.forgetLinkHints('w', fold);
    expect(assets.idleLinks('w', 100)).toHaveLength(2);
  } finally {
    store.close();
  }

  expect(
    withDatabase(path, (db) =>
      db
        .prepare(`SELECT doc_name, fix_to, removing, local_inode FROM asset_link
      WHERE doc_name GLOB '//unresolved/*' ORDER BY created_at`)
        .all(),
    ),
  ).toEqual([
    { doc_name: '//unresolved/one', fix_to: 'new.png', removing: 0, local_inode: 1 },
    { doc_name: '//unresolved/two.md', fix_to: 'new.png', removing: 1, local_inode: 1 },
    { doc_name: '//unresolved/three', fix_to: 'new.png', removing: 0, local_inode: 1 },
    { doc_name: '//unresolved/missing', fix_to: 'new.png', removing: 0, local_inode: 1 },
    { doc_name: '//unresolved/unknown.md', fix_to: 'new.png', removing: 1, local_inode: 1 },
  ]);
});

describe('a new folder', () => {
  test.each([
    ['no file', () => {}],
    ['an empty file', () => writeFileSync(path, '')],
  ])('with %s gets the current database, and a second open changes nothing', (_, prepare) => {
    prepare();

    openAndClose();

    expect(withDatabase(path, userVersion)).toBe(CURRENT_VERSION);
    expect(withDatabase(path, (db) => db.prepare('PRAGMA journal_mode').get())).toEqual({
      journal_mode: 'wal',
    });
    const created = storedBytes(path);
    openAndClose();
    expect(storedBytes(path)).toEqual(created);
  });

  test('answers the inode and content-hash lookups from an index, not a scan', () => {
    const store = open();
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
    store.findMappingsByInode('ws-1', '7');
    store.findMappingsByContentHash('ws-1', 'x');
    const lookups = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    store.close();

    const plans = withDatabase(path, (db) =>
      lookups.map((sql) =>
        db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all('ws-1', 'x')
          .map((row) => String(row.detail))
          .join(' | '),
      ),
    );
    expect(plans).toEqual([
      expect.stringContaining('USING INDEX idx_doc_mapping_inode (workspace_id=? AND inode=?)'),
      expect.stringContaining(
        'USING INDEX idx_doc_mapping_content_hash (workspace_id=? AND content_hash=?)',
      ),
    ]);
  });

  test('re-derives a mapping fold left empty or stale each time it opens', () => {
    openAndClose();
    withDatabase(path, (db) => {
      const insert = db.prepare(
        'INSERT INTO doc_mapping (workspace_id, doc_id, rel_path, rel_path_fold, seq) VALUES (?, ?, ?, ?, ?)',
      );
      insert.run('ws-1', 'resume', RESUME_NFD, null, 1);
      insert.run('ws-1', 'cafe', 'café.md', 'renamed-away.md', 2);
    });

    const store = open();

    expect(RESUME_NFD).not.toBe(RESUME_NFC);
    expect(store.findMappingByPath('ws-1', RESUME_NFC)?.docId).toBe('resume');
    expect(store.findMappingByPath('ws-1', 'café.md')?.docId).toBe('cafe');
    expect(store.findMappingByPath('ws-1', 'renamed-away.md')).toBeNull();
    store.close();
  });
});

describe.each(BETA_FIXTURES)('a folder synced by the beta that wrote $fixture', ({ fixture }) => {
  test.each([
    ['in the database', writeCustody],
    ['only in the write-ahead log', writeCustodyWithRowsOnlyInTheLog],
  ])(
    'keeps every row stored %s under current names and ends with the schema of a new database',
    (_, write) => {
      write(path, fixtureSql(fixture));
      const before = withDatabase(join(dir, 'before.db'), (db) => {
        db.exec(fixtureSql(fixture));
        return storedRows(db);
      });

      openAndClose();

      expect(Object.values(before).every((rows) => rows.length > 0)).toBe(true);
      expect(withDatabase(path, storedRows)).toEqual(underCurrentNames(before));
      expect(withDatabase(path, userVersion)).toBe(CURRENT_VERSION);
      expect(differencesFromANewDatabase()).toEqual([]);
      const upgraded = storedBytes(path);
      openAndClose();
      expect(storedBytes(path)).toEqual(upgraded);
    },
  );

  test('still owes Cloud the work it had not finished', () => {
    writeCustody(path, fixtureSql(fixture));
    const page = {
      workspaceId: FIXTURE_WORKSPACE,
      docId: '00000001-0000-4000-8000-000000000000',
    };

    const store = open();

    expect(store.readMapping(page)).toMatchObject({
      relPath: 'notes/Plan.md',
      inode: '9007199254740993',
      mtimeMs: 1_790_000_150_000.625,
    });
    expect(store.readPendingOps(page).map(({ opId, payload }) => [opId, [...payload]])).toEqual([
      ['op-a', [0, 1, 2, 253, 254, 255]],
      ['op-b', [39, 0, 39, 13, 10]],
    ]);
    expect(store.assets.uploadAt(FIXTURE_WORKSPACE, 'video/clip.mov' as PathFold)).toMatchObject({
      hints: { ino: '5003', size: 20_971_520, mtimeMs: 1_790_000_150_002.25 },
      createdMs: 1_790_000_213_169,
      owner: 'principal-1',
      server: { uploadId: 'upload-1', partCount: 3 },
    });
    expect(store.safetyFor(FIXTURE_WORKSPACE).holds()).toEqual([
      { kind: 'binding-disabled', detail: '{"cause":"person"}', sinceMs: 1_790_000_226_338 },
      {
        kind: 'bulk-review-required',
        detail: '{"review":"review-1"}',
        sinceMs: 1_790_000_227_351,
      },
    ]);
    const journal = store.folderSyncJournalFor(FIXTURE_WORKSPACE);
    expect(journal.readBinding()?.identity).toEqual({
      bindingId: '11111111-1111-4111-8111-111111111111',
      incarnationId: '22222222-2222-4222-8222-222222222222',
    });
    expect(journal.unacknowledged()).toEqual([
      expect.objectContaining({ state: 'open', createdMs: 1_790_000_103_027 }),
    ]);
    expect(journal.unacknowledged()[0]?.operations.map(({ remote }) => remote)).toEqual([
      'applied',
      'sent',
      'unsent',
    ]);
    store.close();
  });

  test.each([
    ['its first change', /^ALTER TABLE/],
    ['the last column rename', /TO recorded_at$/],
    ['recording the new version', /^PRAGMA user_version/],
    ['committing', /^COMMIT$/],
  ])(
    'is left as it was when the upgrade fails at %s, and upgrades at the next open',
    (_, failing) => {
      writeCustody(path, fixtureSql(fixture));
      const stored = () =>
        withDatabase(path, (db) => ({
          rows: storedRows(db),
          schema: [...schemaFacts(db)],
          version: userVersion(db),
        }));
      const before = stored();
      const exec = DatabaseSync.prototype.exec;
      const full = new Error('database or disk is full');
      const failed = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
        this: DatabaseSync,
        sql,
      ) {
        if (this.location() !== null && failing.test(sql)) throw full;
        exec.call(this, sql);
      });

      expect(refusalOf(openAndClose)).toMatchObject({
        name: 'CustodyMigrationError',
        version: 28,
        cause: full,
      });

      failed.mockRestore();
      expect(stored()).toEqual(before);
      openAndClose();
      expect(withDatabase(path, storedRows)).toEqual(underCurrentNames(before.rows));
    },
  );
});

describe('a database this build cannot use', () => {
  const REVIEW_INDEX =
    'CREATE UNIQUE INDEX idx_binding_review_current ON binding_review (workspace_id)';

  test.each([
    {
      stored: 'a beta too old to upgrade',
      sql: fixtureSql('custody-v15'),
      refusal: new CustodyOutdatedError(15),
    },
    {
      stored: 'a beta from before version numbers',
      sql: `${fixtureSql('custody-v15')} PRAGMA user_version = 0;`,
      refusal: new CustodyOutdatedError(0),
    },
    {
      stored: 'another program',
      sql: 'CREATE TABLE contacts (name TEXT); PRAGMA user_version = 3;',
      refusal: new CustodyUnrecognizedError(
        3,
        'missing table doc_mapping, replica, base_content, pending_op',
      ),
    },
    {
      stored: 'a beta plus a table it never had',
      sql: `${fixtureSql('custody-v26-fresh')} CREATE TABLE extra (id INTEGER);`,
      refusal: new CustodyUnrecognizedError(
        26,
        'unexpected table extra; unexpected table extra: column id INTEGER',
      ),
    },
    {
      stored: 'a beta minus a table',
      sql: `${fixtureSql('custody-v27-upgraded')} DROP TABLE quarantine;`,
      refusal: expect.objectContaining({
        name: 'CustodyUnrecognizedError',
        message: expect.stringContaining('missing table quarantine;'),
      }),
    },
    {
      stored: 'a beta minus a column',
      sql: `${fixtureSql('custody-v27-upgraded')} ALTER TABLE doc_mapping DROP COLUMN executable;`,
      refusal: new CustodyUnrecognizedError(
        27,
        'missing table doc_mapping: column executable INTEGER NOT NULL DEFAULT 0',
      ),
    },
    {
      stored: 'a beta minus a renamed column',
      sql: `${fixtureSql('custody-v27-upgraded')} ALTER TABLE staging_copy DROP COLUMN recorded_ms;`,
      refusal: expect.objectContaining({
        name: 'CustodyUnrecognizedError',
        message: expect.stringContaining('no such column: "recorded_ms"'),
      }),
    },
    {
      stored: 'a beta with a changed CHECK',
      sql: fixtureSql('custody-v26-fresh').replace(
        'CHECK (operation_count > 0)',
        'CHECK (operation_count > 1)',
      ),
      refusal: new CustodyUnrecognizedError(
        26,
        'missing table folder_sync_batch: CHECK (operation_count > 0); unexpected table folder_sync_batch: CHECK (operation_count > 1)',
      ),
    },
    {
      stored: 'a beta with a changed index',
      sql: `${fixtureSql('custody-v27-upgraded')} DROP INDEX idx_binding_review_current; DELETE FROM binding_review WHERE is_current = 0; ${REVIEW_INDEX};`,
      refusal: expect.objectContaining({
        name: 'CustodyUnrecognizedError',
        message: expect.stringContaining('missing table binding_review: unique index'),
      }),
    },
  ])('written by $stored is refused with its bytes unchanged', ({ sql, refusal }) => {
    for (const write of [writeCustody, writeCustodyWithRowsOnlyInTheLog]) {
      const refused = join(dir, `${write.name}.db`);
      const attempt = () => CustodyStore.open(refused, { logger: SILENT }).close();
      write(refused, sql);
      const before = storedBytes(refused);

      expect(refusalOf(attempt)).toEqual(refusal);
      expect(refusalOf(attempt)).toEqual(refusal);

      expect(storedBytes(refused)).toEqual(before);
    }
  });

  test('a database written by a newer build is refused with its bytes unchanged', () => {
    for (const write of [writeCustody, writeCustodyWithRowsOnlyInTheLog]) {
      const newer = join(dir, `${write.name}.db`);
      write(newer, `${fixtureSql('custody-v27-upgraded')} PRAGMA user_version = 30;`);
      const before = storedBytes(newer);

      expect(refusalOf(() => CustodyStore.open(newer, { logger: SILENT }))).toEqual(
        new CustodyTooNewError(30, CURRENT_VERSION),
      );

      expect(storedBytes(newer)).toEqual(before);
    }
  });

  test('a file that is not a database is refused as damaged with its bytes unchanged', () => {
    writeFileSync(path, 'not a database '.repeat(512));
    const before = storedBytes(path);

    expect(isDamagedCustody(refusalOf(openAndClose))).toBe(true);

    expect(storedBytes(path)).toEqual(before);
  });

  test('a beta whose pages no longer hold together is refused as damaged with its bytes unchanged', () => {
    writeCustody(path, fixtureSql('custody-v27-upgraded'));
    const { page, size } = withDatabase(path, (db) => ({
      page: Number(
        db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'pending_op'").get()?.rootpage,
      ),
      size: Number(db.prepare('PRAGMA page_size').get()?.page_size),
    }));
    const file = openSync(path, 'r+');
    writeSync(file, Buffer.alloc(size, 0x5a), 0, size, (page - 1) * size);
    closeSync(file);
    const before = storedBytes(path);

    const refusal = refusalOf(openAndClose);

    expect(refusal).toBeInstanceOf(CustodyIntegrityError);
    expect(isDamagedCustody(refusal)).toBe(true);
    expect(storedBytes(path)).toEqual(before);
  });

  test('a beta another connection is writing to is left as it was and upgrades once that write ends', () => {
    writeCustody(path, fixtureSql('custody-v26-fresh'));
    withDatabase(path, (writer) => {
      writer.exec('BEGIN IMMEDIATE');
      const before = storedRows(writer);

      expect(refusalOf(openAndClose)).toMatchObject({ message: 'database is locked' });

      expect(storedRows(writer)).toEqual(before);
      expect(userVersion(writer)).toBe(26);
      writer.exec('ROLLBACK');
    });

    openAndClose();
    expect(withDatabase(path, userVersion)).toBe(CURRENT_VERSION);
  }, 20_000);
});
