import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { custodyMigrations } from '@inkeep/openknowledge-sqlite-storage/local-projection/custody-migrations.generated';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  fixtureSql,
  userVersion,
  withDatabase,
  writeCustody,
} from './custody-fixtures.test-helper.ts';
import { CustodyStore } from './custody-store.ts';

const { later } = vi.hoisted(() => ({
  later: [
    { tag: '0001_quarantine_note', sql: ['ALTER TABLE quarantine ADD COLUMN note TEXT'] },
    {
      tag: '0002_quarantine_note_index',
      sql: [
        "UPDATE quarantine SET note = 'carried'",
        'CREATE UNIQUE INDEX idx_quarantine_note ON quarantine (note)',
      ],
    },
  ],
}));

vi.mock(
  '@inkeep/openknowledge-sqlite-storage/local-projection/custody-migrations.generated',
  async (importOriginal) => {
    const original = await importOriginal<{ custodyMigrations: readonly unknown[] }>();
    return { custodyMigrations: [...original.custodyMigrations, ...later] };
  },
);

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ok-daemon-custody-later-'));
  path = join(dir, 'custody.db');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const quarantineNotes = () =>
  withDatabase(path, (db) => db.prepare('SELECT doc_id, note FROM quarantine').all());

test('a new folder and a beta folder both take every later migration, one version each', () => {
  expect(custodyMigrations).toHaveLength(3);
  CustodyStore.open(path).close();
  expect(withDatabase(path, userVersion)).toBe(30);
  rmSync(path);
  writeCustody(path, fixtureSql('custody-v26-fresh'));

  CustodyStore.open(path).close();

  expect(withDatabase(path, userVersion)).toBe(30);
  expect(quarantineNotes()).toEqual([
    { doc_id: '00000006-0000-4000-8000-000000000000', note: 'carried' },
  ]);
});

test('a later migration that fails keeps the ones before it, undoes its own work and resumes at the next open', () => {
  writeCustody(path, fixtureSql('custody-v27-upgraded'));
  withDatabase(path, (db) => db.exec("INSERT INTO quarantine VALUES ('ws', 'doc', 'conflict')"));

  expect(() => CustodyStore.open(path)).toThrow(
    'custody migration 30 (0002_quarantine_note_index) failed',
  );

  expect(withDatabase(path, userVersion)).toBe(29);
  expect(quarantineNotes().map((row) => row.note)).toEqual([null, null]);
  withDatabase(path, (db) => db.exec("DELETE FROM quarantine WHERE doc_id = 'doc'"));
  CustodyStore.open(path).close();
  expect(withDatabase(path, userVersion)).toBe(30);
  expect(quarantineNotes().map((row) => row.note)).toEqual(['carried']);
});
