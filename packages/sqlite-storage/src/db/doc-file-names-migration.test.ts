import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, test } from 'vitest';
import { SqliteNamespaceRepository } from '../namespace/repository.ts';
import { applyMigrationBundle } from './migration-bundle.ts';
import { migrations } from './migrations.generated.ts';
import { openNodeSqliteDb } from './open.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempFile(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-doc-file-names-migration-')));
  dirs.push(dir);
  return join(dir, 'project.sqlite');
}

async function createBrainDatabase(file: string): Promise<void> {
  const db = openNodeSqliteDb(file);
  try {
    await applyMigrationBundle(db, migrations);
  } finally {
    db.close();
  }
}

function exec(file: string, sql: string): void {
  const db = new Database(file);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

function read(file: string, query: string): unknown[] {
  const db = new Database(file, { readonly: true });
  try {
    return db.prepare(query).all();
  } finally {
    db.close();
  }
}

test('the sibling name index still refuses a second live document with the same file name', async () => {
  const file = tempFile();
  await createBrainDatabase(file);
  exec(
    file,
    `INSERT INTO brains (brain_id, name) VALUES ('b', 'Brain');
    INSERT INTO folders (folder_id, brain_id, name) VALUES ('guides', 'b', 'guides');
    INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, name_fold, current_epoch)
    VALUES ('setup', 'b', 'guides', 'setup.mdx', 'setup.mdx', 'e');`,
  );
  expect(read(file, "SELECT name FROM pragma_table_info('docs') WHERE name = 'extension'")).toEqual(
    [],
  );

  expect(() =>
    exec(
      file,
      `INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, name_fold, current_epoch)
       VALUES ('twin', 'b', 'guides', 'setup.mdx', 'other', 'e')`,
    ),
  ).toThrow(/UNIQUE/);
  expect(() =>
    exec(
      file,
      `INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, name_fold, current_epoch)
       VALUES ('fold-twin', 'b', 'guides', 'other', 'setup.mdx', 'e')`,
    ),
  ).toThrow(/UNIQUE/);
});

test('renaming a document records projection work', async () => {
  const file = tempFile();
  await createBrainDatabase(file);
  exec(
    file,
    `INSERT INTO brains (brain_id, name) VALUES ('b', 'Brain');
     INSERT INTO local_projection_bindings (binding_id, brain_id, generation, binding_epoch, state, root_path)
       VALUES ('binding', 'b', 'g', 1, 'active', '/fixture');
     INSERT INTO docs (doc_id, brain_id, name, name_fold, current_epoch) VALUES ('d', 'b', 'notes.md', 'notes.md', 'e');
     UPDATE docs SET name = 'notes.mdx', name_fold = 'notes.mdx' WHERE doc_id = 'd';`,
  );

  expect(
    read(
      file,
      "SELECT rel_path FROM local_projection_obligations WHERE doc_id = 'd' ORDER BY operation_id",
    ),
  ).toEqual([{ rel_path: 'notes.md' }, { rel_path: 'notes.mdx' }]);
});

test('the folder listing reads each document by its full file name', async () => {
  const file = tempFile();
  await createBrainDatabase(file);
  const seed = new Database(file);
  try {
    seed.prepare('INSERT INTO brains (brain_id, name) VALUES (?, ?)').run('b', 'Brain');
    const insert = seed.prepare(
      `INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, name_fold, current_epoch)
       VALUES (?, 'b', NULL, ?, ?, 'e')`,
    );
    for (const [id, name] of [
      ['notes', 'notes.md'],
      ['setup', 'setup.mdx'],
      ['config', 'config.yaml'],
      ['beta', 'beta.md.md'],
    ] as const)
      insert.run(id, name, name);
  } finally {
    seed.close();
  }

  const db = openNodeSqliteDb(file);
  try {
    const listing = await new SqliteNamespaceRepository(db, 'b').listFiles({
      folder: null,
      recursive: false,
    });
    expect(
      listing.rows
        .flatMap((row) =>
          row.kind === 'document'
            ? [{ path: row.path, docName: row.docName, suffix: row.suffix }]
            : [],
        )
        .sort((left, right) => left.path.localeCompare(right.path)),
    ).toEqual([
      { path: 'beta.md.md', docName: 'beta.md', suffix: '.md' },
      { path: 'config.yaml', docName: 'config.yaml', suffix: '' },
      { path: 'notes.md', docName: 'notes', suffix: '.md' },
      { path: 'setup.mdx', docName: 'setup', suffix: '.mdx' },
    ]);
  } finally {
    db.close();
  }
});
