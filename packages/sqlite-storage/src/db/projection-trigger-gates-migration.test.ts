import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

async function migrate(file: string): Promise<void> {
  const db = openNodeSqliteDb(file);
  try {
    await applyLocalBrainMigrations(db);
  } finally {
    db.close();
  }
}

const WRITES = {
  'document create': (db: Database.Database, round: number) =>
    db
      .prepare(
        `INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, current_epoch) VALUES (?, 'p', 'child', ?, 'e')`,
      )
      .run(`created-${round}`, `created-${round}.md`),
  'content append': (db: Database.Database, round: number) =>
    db
      .prepare(
        `INSERT INTO doc_updates (doc_id, epoch, seq, bytes0, total_bytes, chunk_count, session,
           brain_id, actor_timestamp)
         VALUES ('doc', 'e', ?, x'01', 1, 1, 's', 'p', 0)`,
      )
      .run(round),
  'document rename': (db: Database.Database, round: number) =>
    db.prepare("UPDATE docs SET name = ? WHERE doc_id = 'doc'").run(`renamed-${round}.md`),
  'folder rename': (db: Database.Database, round: number) =>
    db.prepare("UPDATE folders SET name = ? WHERE folder_id = 'child'").run(`moved-${round}`),
};

function viewVisitsPerWrite(file: string, round: number): Record<string, number> {
  const db = new Database(file);
  let visits = 0;
  db.function('projection_visit', { deterministic: false, varargs: true }, () => {
    visits += 1;
    return 1;
  });
  try {
    return Object.fromEntries(
      Object.entries(WRITES).map(([write, run]) => {
        visits = 0;
        run(db, round);
        return [write, visits];
      }),
    );
  } finally {
    db.close();
  }
}

function seedBrain(file: string, { bound }: { readonly bound: boolean }): void {
  const db = new Database(file);
  try {
    db.exec(`INSERT INTO brains (brain_id, name) VALUES ('p', 'Project');
      INSERT INTO folders (folder_id, brain_id, parent_folder_id, name) VALUES ('top', 'p', NULL, 'top');
      INSERT INTO folders (folder_id, brain_id, parent_folder_id, name) VALUES ('child', 'p', 'top', 'child');`);
    if (bound) {
      db.exec(`INSERT INTO local_projection_bindings
        (binding_id, brain_id, generation, binding_epoch, state, root_path)
        VALUES ('binding', 'p', 'g', 1, 'active', '/fixture')`);
    }
    db.exec(`INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, current_epoch)
      VALUES ('doc', 'p', 'child', 'doc.md', 'e')`);
  } finally {
    db.close();
  }
}

function instrumentCandidatesView(file: string): void {
  const db = new Database(file);
  try {
    const view = db
      .prepare<[], { sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'local_projection_candidates'",
      )
      .get();
    if (view === undefined) throw new Error('the candidates view is missing');
    const instrumented = view.sql
      .replace(
        'FROM folders WHERE parent_folder_id IS NULL',
        'FROM folders WHERE parent_folder_id IS NULL AND projection_visit(folder_id)',
      )
      .replace(
        'FROM docs d LEFT JOIN folder_paths p ON d.parent_folder_id = p.folder_id',
        'FROM docs d LEFT JOIN folder_paths p ON d.parent_folder_id = p.folder_id WHERE projection_visit(d.doc_id)',
      );
    expect(instrumented.split('projection_visit(').length).toBe(3);
    db.exec('DROP VIEW local_projection_candidates');
    db.exec(instrumented);
  } finally {
    db.close();
  }
}

test('writes to a brain with no local binding skip the candidates view', async () => {
  const file = join(tempDir('ok-trigger-gates-'), 'store.sqlite');
  await migrate(file);
  seedBrain(file, { bound: false });
  instrumentCandidatesView(file);
  expect(viewVisitsPerWrite(file, 1)).toEqual({
    'document create': 0,
    'content append': 0,
    'document rename': 0,
    'folder rename': 0,
  });
});

test('a bound brain records every write path', async () => {
  const file = join(tempDir('ok-trigger-gates-'), 'store.sqlite');
  await migrate(file);
  seedBrain(file, { bound: true });

  instrumentCandidatesView(file);
  expect(Object.values(viewVisitsPerWrite(file, 1)).every((visits) => visits > 0)).toBe(true);
  const db = new Database(file);
  try {
    expect(
      db
        .prepare(
          'SELECT doc_id, seq, rel_path FROM local_projection_obligations ORDER BY operation_id',
        )
        .all(),
    ).toEqual([
      { doc_id: 'doc', seq: 0, rel_path: 'top/child/doc.md' },
      { doc_id: 'created-1', seq: 0, rel_path: 'top/child/created-1.md' },
      { doc_id: 'doc', seq: 1, rel_path: 'top/child/doc.md' },
      { doc_id: 'doc', seq: 1, rel_path: 'top/child/renamed-1.md' },
      { doc_id: 'doc', seq: 1, rel_path: 'top/moved-1/renamed-1.md' },
      { doc_id: 'created-1', seq: 0, rel_path: 'top/moved-1/created-1.md' },
    ]);
  } finally {
    db.close();
  }
});
