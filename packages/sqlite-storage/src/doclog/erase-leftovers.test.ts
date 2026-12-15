import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { BrainQueryable } from '../db/contract.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import {
  DISCLOSED_LEFTOVER_TABLES,
  type ErasedSubject,
  LINK_ID_COLUMNS,
  leftoversNaming,
  SUBJECT_COLUMNS,
  tablesWithColumn,
} from './erase-leftovers.test-helper.ts';

let dir: string;
let raw: Database.Database;
let db: BrainQueryable;
let serial = 0;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'erase-leftovers-'));
  const file = join(dir, 'brain.sqlite');
  const migrated = openNodeSqliteDb(file);
  await applyLocalBrainMigrations(migrated);
  migrated.close();
  raw = new Database(file);
  raw.pragma('foreign_keys = OFF');
  raw.pragma('ignore_check_constraints = ON');
  db = {
    query: async <R>(text: string, params: readonly unknown[] = []) => {
      const rows = raw.prepare(text).all(...params) as R[];
      return { rows, rowCount: rows.length };
    },
  };
});

afterEach(() => {
  raw.close();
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

async function plantEveryStore(subject: ErasedSubject): Promise<string[]> {
  const columns = SUBJECT_COLUMNS[subject.kind];
  const expected = new Set<string>();
  for (const table of await tablesWithColumn(db, columns.idColumn)) {
    plant(table, { [columns.idColumn]: subject.id });
    if (!DISCLOSED_LEFTOVER_TABLES.includes(table)) expected.add(table);
  }
  for (const [table, column] of columns.named) {
    plant(table, { [column]: subject.id });
    expected.add(`${table}.${column}`);
  }
  plant('brain_feed', { kind: columns.feedKind, entity_id: subject.id });
  expected.add(`brain_feed.${columns.feedKind}`);
  if (subject.kind === 'doc') {
    for (const name of subject.names) {
      plant('removed_docs_journal', { brain_id: subject.brainId, doc_name: name });
      expected.add(`removed_docs_journal.doc_name:${name}`);
    }
    for (const id of subject.linkIds)
      for (const [table, column] of LINK_ID_COLUMNS) {
        plant(table, { [column]: id });
        expected.add(`${table}.${column}`);
      }
  }
  return [...expected].sort();
}

const page: ErasedSubject = {
  kind: 'doc',
  id: 'doc-gone',
  brainId: 'brain-1',
  names: ['notes/plan'],
  linkIds: [41],
};

const subjects: readonly ErasedSubject[] = [
  page,
  { kind: 'asset', id: 'asset-gone' },
  { kind: 'folder', id: 'folder-gone' },
];

describe('the erase leftover oracle', () => {
  test.each(subjects.map((subject) => [subject.kind, subject] as const))(
    'reports a planted row in every store that can name an erased %s, one store at a time',
    async (_kind, subject) => {
      const expected = await plantEveryStore(subject);
      const records = subject.kind === 'doc' ? ['notes/plan', 'other'] : [];
      const found = await leftoversNaming(db, subject, {
        removedDocsRecords: async () => records,
      });

      expect(Object.keys(found).sort()).toEqual(
        subject.kind === 'doc' ? [...expected, 'removed-docs.json'].sort() : expected,
      );
    },
  );

  test('covers the page, attachment and folder stores the erase must clear, the disclosed leftovers excepted', async () => {
    const pageStores = await plantEveryStore(page);
    const assetStores = await plantEveryStore({ kind: 'asset', id: 'asset-gone' });
    const folderStores = await plantEveryStore({ kind: 'folder', id: 'folder-gone' });

    expect(pageStores).toEqual(
      expect.arrayContaining([
        'docs',
        'doc_updates',
        'comment_threads',
        'catalog_events',
        'search_documents',
        'local_import_files',
        'local_projection_obligations',
        'recovery_version',
        'conflict_record',
        'tombstone',
        'notice',
        'doc_status',
        'incident_history',
        'quarantine',
        'assets.demoted_from_doc_id',
        'uploads.demoted_from_doc_id',
        'asset_link.page_id',
        'brain_feed.doc',
        'removed_docs_journal.doc_name:notes/plan',
        'lg_doc.id',
        'lg_edge.source_id',
        'lg_edge.target_id',
        'lg_ext.source_id',
        'lg_dep.source_id',
        'lg_tag.source_id',
      ]),
    );
    expect(pageStores).not.toContain('local_displaced_versions');
    expect(pageStores).not.toContain('recent_writes');
    expect(assetStores).toEqual(
      expect.arrayContaining([
        'assets',
        'asset_custody',
        'asset_divergence',
        'asset_versions',
        'brain_feed.asset',
      ]),
    );
    expect(folderStores).toEqual(
      expect.arrayContaining([
        'folders',
        'folders.parent_folder_id',
        'docs.parent_folder_id',
        'assets.parent_folder_id',
        'brain_feed.folder',
      ]),
    );
  });

  test.each(subjects.map((subject) => [subject.kind, subject] as const))(
    'finds nothing for an unrelated %s while another one is planted everywhere',
    async (_kind, subject) => {
      await plantEveryStore(subject);
      const unrelated: ErasedSubject =
        subject.kind === 'doc'
          ? { ...subject, id: 'doc-kept', names: ['notes/kept'], linkIds: [42] }
          : { ...subject, id: `${subject.kind}-kept` };

      expect(
        await leftoversNaming(db, unrelated, { removedDocsRecords: async () => ['notes/plan'] }),
      ).toEqual({});
    },
  );

  test('ignores the disclosed leftovers when they are the only rows naming the page', async () => {
    for (const table of DISCLOSED_LEFTOVER_TABLES) plant(table, { doc_id: page.id });

    expect(await leftoversNaming(db, page)).toEqual({});
  });
});
