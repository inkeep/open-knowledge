import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { seedLogDocuments } from './doc-log-state-scenario.test-helper.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';

const dirs: string[] = [];
const handles: NodeBrainDb[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDb(): NodeBrainDb {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-archive-receipts-')));
  dirs.push(dir);
  const db = openNodeSqliteDb(join(dir, 'project.sqlite'));
  handles.push(db);
  return db;
}

test('a receipt that is neither a row range nor a single payload fragment is refused', async () => {
  const db = freshDb();
  await applyLocalBrainMigrations(db);
  await seedLogDocuments(db);
  const insert = (values: string) =>
    db.query(
      `INSERT INTO doc_archive_objects (doc_id, epoch, object_key, archive_timeline, attempt_planned_at, kind,
         from_seq, through_seq, payload_type, fragment_index, fragment_offset, payload_total, stored_bytes,
         uncompressed_bytes, sha256, content_sha256) VALUES ${values}`,
    );

  await insert(
    "('doc-b', 'epoch-b1', 'k1', 't', 1, 'rows', 1, 3, NULL, NULL, NULL, NULL, 10, 20, 's', 'c')",
  );
  await insert(
    "('doc-b', 'epoch-b1', 'k2', 't', 1, 'fragment', 3, 3, 'keyframe', 0, 0, 40, 10, 20, 's', 'c')",
  );

  await expect(
    insert(
      "('doc-b', 'epoch-b1', 'k3', 't', 1, 'fragment', 3, 4, 'row', 0, 0, 40, 10, 20, 's', 'c')",
    ),
  ).rejects.toThrow(/CHECK/);
  await expect(
    insert(
      "('doc-b', 'epoch-b1', 'k4', 't', 1, 'fragment', 3, 3, 'row', 1, 30, 40, 10, 20, 's', 'c')",
    ),
  ).rejects.toThrow(/CHECK/);
  await expect(
    insert(
      "('doc-b', 'epoch-b1', 'k5', 't', 1, 'rows', 1, 3, 'row', NULL, NULL, NULL, 10, 20, 's', 'c')",
    ),
  ).rejects.toThrow(/CHECK/);
});

test.each([
  ['payload type', "'k6', 't', 1, 'fragment', 3, 3, NULL, 0, 0, 40"],
  ['fragment index', "'k7', 't', 1, 'fragment', 3, 3, 'keyframe', NULL, 0, 40"],
  ['fragment offset', "'k8', 't', 1, 'fragment', 3, 3, 'keyframe', 0, NULL, 40"],
  ['payload total', "'k9', 't', 1, 'fragment', 3, 3, 'keyframe', 0, 0, NULL"],
])('a fragment receipt without its %s is refused', async (_field, fragmentValues) => {
  const db = freshDb();
  await applyLocalBrainMigrations(db);
  await seedLogDocuments(db);

  await expect(
    db.query(
      `INSERT INTO doc_archive_objects (doc_id, epoch, object_key, archive_timeline, attempt_planned_at, kind,
         from_seq, through_seq, payload_type, fragment_index, fragment_offset, payload_total, stored_bytes,
         uncompressed_bytes, sha256, content_sha256) VALUES ('doc-b', 'epoch-b1', ${fragmentValues}, 10, 20, 's', 'c')`,
    ),
  ).rejects.toThrow(/CHECK/);
  expect((await db.query('SELECT COUNT(*) AS n FROM doc_archive_objects')).rows).toEqual([
    { n: 0 },
  ]);
});
