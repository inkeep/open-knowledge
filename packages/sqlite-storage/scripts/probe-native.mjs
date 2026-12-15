import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyLocalBrainMigrations } from '../src/db/migrate.ts';
import { openNodeSqliteDb } from '../src/db/open.ts';

const nativeBinding = process.argv[2];
const directory = mkdtempSync(join(tmpdir(), 'ok-sqlite-runtime-probe-'));
const file = join(directory, 'project.sqlite');
let db;
try {
  db = openNodeSqliteDb(file, { nativeBinding });
  await applyLocalBrainMigrations(db);
  const id = randomUUID();
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [id, 'Runtime probe']);
  db.close();
  db = openNodeSqliteDb(file, { nativeBinding, fileMustExist: true });
  await applyLocalBrainMigrations(db);
  const row = (await db.query('SELECT brain_id FROM brains')).rows[0];
  if (row?.brain_id !== id) throw new Error('SQLite runtime failed its reopen check');
  const version = (await db.query('SELECT sqlite_version() AS version')).rows[0]?.version;
  process.stdout.write(
    `${JSON.stringify({
      runtime: process.versions.electron ? 'electron' : 'node',
      version: process.versions.electron ?? process.versions.node,
      abi: process.versions.modules,
      sqlite: version,
      reopened: true,
    })}\n`,
  );
} finally {
  db?.close();
  rmSync(directory, { recursive: true, force: true });
}
