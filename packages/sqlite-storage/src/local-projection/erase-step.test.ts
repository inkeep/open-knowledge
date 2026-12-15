import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { BrainTransaction } from '../db/contract.ts';
import { removedPageEntryName } from '../doclog/cleanup.ts';
import { runCleanupPass } from '../doclog/cleanup-pass.ts';
import {
  type ErasedSubject,
  erasedPage,
  leftoversNaming,
  SUBJECT_COLUMNS,
  tablesWithColumn,
} from '../doclog/erase-leftovers.test-helper.ts';
import { createSealDoc, openSealFixture, type SealFixture } from '../doclog/seal.test-helper.ts';
import { eraseLocalAssetTraces, eraseLocalPageTraces } from './erase-step.ts';

const T0 = 1_800_000_000_000;
const attribution = { actor: 'tester', session: 'erase-step', summary: undefined };
const ERASER_TABLES = new Set([
  'docs',
  'doc_updates',
  'doc_update_chunks',
  'doc_keyframes',
  'doc_keyframe_chunks',
  'doc_md_chunks',
  'doc_md_heads',
  'search_jobs',
  'doc_archive_objects',
  'doc_seal_attempts',
  'doc_prune_attempts',
  'doc_log_state',
  'lg_mirror_wait',
  'lg_backfill_retry',
  'catalog_events',
  'comment_threads',
  'doc_cleanup',
  'skill_baselines',
  'lg_doc',
  'search_name_deletions',
  'asset_versions',
  'assets',
  'uploads',
]);

let dir: string;
let now = T0;
let fixture: SealFixture;
let raw: Database.Database;
let serial = 0;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'erase-step-'));
  now = T0;
  fixture = await openSealFixture({
    file: join(dir, 'brain.sqlite'),
    now: () => now,
    deletedDocCleanup: true,
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
  });
  raw = new Database(join(dir, 'brain.sqlite'));
  raw.pragma('foreign_keys = OFF');
  raw.pragma('ignore_check_constraints = ON');
});

afterEach(() => {
  raw.close();
  fixture.close();
  rmSync(dir, { recursive: true, force: true });
});

function plant(table: string, values: Readonly<Record<string, unknown>>): void {
  const columns = raw
    .prepare(`SELECT name, type, "notnull" AS required, dflt_value, pk FROM pragma_table_info(?)`)
    .all(table) as {
    name: string;
    type: string;
    required: number;
    dflt_value: string | null;
    pk: number;
  }[];
  const row: Record<string, unknown> = { ...values };
  for (const column of columns) {
    if (column.name in row) continue;
    const rowid =
      column.pk === 1 &&
      column.type.toUpperCase() === 'INTEGER' &&
      !columns.some((other) => other.pk > 1);
    if (rowid || (column.required === 0 && column.pk === 0) || column.dflt_value !== null) continue;
    serial += 1;
    const type = column.type.toUpperCase();
    row[column.name] = type.includes('INT')
      ? serial
      : type.includes('BLOB')
        ? Buffer.from([serial % 256])
        : `planted-${serial}`;
  }
  const names = Object.keys(row);
  raw
    .prepare(
      `INSERT INTO "${table}" (${names.map((name) => `"${name}"`).join(', ')}) VALUES (${names
        .map(() => '?')
        .join(', ')})`,
    )
    .run(...names.map((name) => row[name]));
}

async function plantLocalStores(subject: ErasedSubject): Promise<void> {
  const columns = SUBJECT_COLUMNS[subject.kind];
  for (const table of await tablesWithColumn(fixture.db, columns.idColumn))
    if (!ERASER_TABLES.has(table) && table !== 'local_byte_journal')
      plant(table, { [columns.idColumn]: subject.id });
  for (const [table, column] of columns.named) plant(table, { [column]: subject.id });
  plant('brain_feed', { kind: columns.feedKind, entity_id: subject.id });
}

function eraseUntilIdle(onPageErased: (tx: BrainTransaction, docId: string) => void) {
  return (async () => {
    for (let round = 0; round < 20; round++) {
      const pass = await runCleanupPass({
        db: fixture.db,
        archive: fixture.archive,
        files: { deleteStoredFile: async () => ({ ok: true }) },
        brainId: fixture.brainId,
        leaseKey: fixture.brainId,
        now: () => now,
        eraseGate: {
          page: { settledSql: '1', onErased: onPageErased },
          asset: { settledSql: '1', onErased: eraseLocalAssetTraces },
        },
      });
      if (pass.run.outcome === 'idle') return;
    }
    throw new Error('the erase never went idle');
  })();
}

async function count(sql: string, params: readonly unknown[]): Promise<number> {
  const rows = await fixture.db.transaction((tx) => tx.query<{ n: number }>(sql, [...params]).rows);
  return Number(rows[0]?.n);
}

async function stepFor(docId: string) {
  return fixture.db.transaction((tx) => eraseLocalPageTraces(tx, docId), { mode: 'immediate' });
}

describe('the local erase step for a page', () => {
  test('with the eraser leaves no row naming the page in any store', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('notes/plan.md'));
    const subject = await erasedPage(fixture.db, doc.docId);
    await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('notes/plan.md'),
      attribution,
    });
    await plantLocalStores(subject);
    now += CLOUD_TRASH_LIFETIME_MS;
    const before = await leftoversNaming(fixture.db, subject);
    expect(before).toMatchObject({ recovery_version: 1 });

    await eraseUntilIdle(eraseLocalPageTraces);

    expect(await leftoversNaming(fixture.db, subject)).toEqual({});
    expect(
      await count('SELECT COUNT(*) AS n FROM local_displaced_versions WHERE doc_id = $1', [
        doc.docId,
      ]),
    ).toBe(0);
  });

  test('without it the eraser leaves the local stores behind', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('notes/plan.md'));
    const subject = await erasedPage(fixture.db, doc.docId);
    await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('notes/plan.md'),
      attribution,
    });
    await plantLocalStores(subject);
    now += CLOUD_TRASH_LIFETIME_MS;

    await eraseUntilIdle(() => undefined);

    expect(Object.keys(await leftoversNaming(fixture.db, subject))).toEqual(
      expect.arrayContaining(['recovery_version', 'doc_mapping', 'local_projection_obligations']),
    );
  });

  test('is idempotent: a second run after the first finds nothing and changes nothing', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('notes/plan.md'));
    const subject = await erasedPage(fixture.db, doc.docId);
    await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('notes/plan.md'),
      attribution,
    });
    await plantLocalStores(subject);

    const first = await stepFor(doc.docId);
    const after = await leftoversNaming(fixture.db, subject);
    const second = await stepFor(doc.docId);

    expect(first).toBeGreaterThan(15);
    expect(second).toBe(0);
    expect(await leftoversNaming(fixture.db, subject)).toEqual(after);
    expect(Object.keys(after).sort()).toEqual(['catalog_events', 'docs', 'search_name_deletions']);
  });

  test('names no removed-docs entry when another page holds the same name', async () => {
    await createSealDoc(fixture, storedDocumentPath('plan.md'));
    const deleted = await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('plan.md'),
      attribution,
    });
    if (!deleted.ok || deleted.tombstone?.scope !== 'doc') throw new Error('delete failed');
    await createSealDoc(fixture, storedDocumentPath('plan.md'));

    const docId = deleted.tombstone.id;
    const name = await fixture.db.transaction((tx) => removedPageEntryName(tx, docId));
    expect(name).toBeUndefined();
  });
});

describe('the local erase step for an attachment', () => {
  test('with the eraser leaves no local row naming the attachment', async () => {
    const created = await fixture.registry.createAsset({
      folder: 'pics',
      filename: 'map.png',
      ext: 'png',
      sha256: 'a1'.repeat(32),
      byteLength: 3,
      contentType: 'image/png',
      uploadedBy: 'tester',
      uploadedVia: attribution.session,
      now: new Date(now),
    });
    if (!created.ok) throw new Error('upload failed');
    const subject: ErasedSubject = { kind: 'asset', id: created.record.assetId };
    await fixture.registry.deleteAssetRecord({ path: 'pics/map.png', attribution });
    await plantLocalStores(subject);
    now += CLOUD_TRASH_LIFETIME_MS;
    const before = await leftoversNaming(fixture.db, subject);
    expect(before).toMatchObject({ asset_custody: 1 });

    await eraseUntilIdle(() => undefined);

    expect(await leftoversNaming(fixture.db, subject)).toEqual({});
  });
});
