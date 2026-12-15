#!/usr/bin/env node
// UPSTREAM(drizzle-team/drizzle-orm#3350): drizzle-kit quotes the COALESCE as an identifier and binds the sentinel; delete this script and its db:generate chaining when it emits coalesce(...) unmangled.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PACKAGE_ROOT = join(import.meta.dirname, '..');
const MIGRATIONS_DIR = join(PACKAGE_ROOT, 'drizzle');
const SNAPSHOTS_DIR = join(MIGRATIONS_DIR, 'meta');
const SCHEMA_FILE = join(PACKAGE_ROOT, 'src', 'db', 'schema.ts');
const TABLES = ['docs', 'folders'];
const RETIREMENT =
  'If drizzle-kit now emits coalesce(...) unmangled (drizzle-orm issues #3350 and #4766), delete ' +
  'this script and its db:generate chaining rather than teaching it a new shape.';

function readSentinel() {
  const source = readFileSync(SCHEMA_FILE, 'utf8');
  const match = /export const ROOT_PARENT_SENTINEL = '([^']*)'/.exec(source);
  if (!match) {
    throw new Error(
      `Could not read ROOT_PARENT_SENTINEL from ${SCHEMA_FILE}. The DDL this script writes has ` +
        'to bind the same sentinel the schema COALESCEs to, so it reads the declaration rather ' +
        'than duplicating the literal; restore the export or teach this script its new shape.',
    );
  }
  return match[1];
}

const SENTINEL = readSentinel();
const INDEX_SUFFIX = '_workspace_parent_name_live_unique';
const MANGLED_SNAPSHOT_COLUMN = 'coalesce("parent_folder_id", ?)';
const LITERAL_SNAPSHOT_COLUMN = `coalesce("parent_folder_id", '${SENTINEL}')`;

function indexName(table) {
  return `${table}${INDEX_SUFFIX}`;
}

function correctIndex(table) {
  return (
    `CREATE UNIQUE INDEX \`${indexName(table)}\` ` +
    `ON \`${table}\` (\`workspace_id\`, coalesce(\`parent_folder_id\`, '${SENTINEL}'), \`name\`) ` +
    'WHERE `deleted_at` IS NULL;'
  );
}

function sqlFiles() {
  return readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql'));
}

function snapshotFiles() {
  return readdirSync(SNAPSHOTS_DIR).filter((f) => f.endsWith('_snapshot.json'));
}

function snapshotIndexColumns(snapshot, table) {
  return snapshot.tables?.[table]?.indexes?.[indexName(table)]?.columns;
}

let patchedFiles = 0;
for (const file of sqlFiles()) {
  const path = join(MIGRATIONS_DIR, file);
  const original = readFileSync(path, 'utf8');
  let text = original;
  for (const table of TABLES) {
    const statement = new RegExp(
      `CREATE UNIQUE INDEX \`${indexName(table)}\` ON \`${table}\` \\([^;]*?;`,
    );
    const match = statement.exec(text);
    if (!match) continue;
    if (match[0] === correctIndex(table)) continue;
    text = text.replace(statement, correctIndex(table));
  }
  if (text !== original) {
    writeFileSync(path, text);
    patchedFiles += 1;
  }
}

for (const file of sqlFiles()) {
  const text = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
  for (const table of TABLES) {
    if (!text.includes(`\`${indexName(table)}\``)) continue;
    if (text.includes(correctIndex(table))) continue;
    throw new Error(
      `${file} declares ${indexName(table)} in a shape this script does not recognize; ` +
        'drizzle-kit output changed, so reconcile the DDL by hand and update ' +
        `scripts/fix-expression-indexes.mjs. ${RETIREMENT}`,
    );
  }
}

for (const file of snapshotFiles()) {
  const snapshot = JSON.parse(readFileSync(join(SNAPSHOTS_DIR, file), 'utf8'));
  for (const table of TABLES) {
    const columns = snapshotIndexColumns(snapshot, table);
    if (columns === undefined) continue;
    const expression = (Array.isArray(columns) ? columns : []).find((c) =>
      typeof c === 'string' ? c.startsWith('coalesce(') : false,
    );
    if (expression === MANGLED_SNAPSHOT_COLUMN) continue;
    if (expression === LITERAL_SNAPSHOT_COLUMN) {
      throw new Error(
        `meta/${file} describes ${indexName(table)} with the literal sentinel, which is the shape ` +
          'this script writes into the .sql and drizzle-kit has never serialized. Either the ' +
          'snapshot was hand-patched to agree with the DDL — which makes the next ' +
          '`drizzle-kit generate` diff the snapshot against itself and emit a bogus DROP/CREATE ' +
          `INDEX migration — or drizzle-kit stopped mangling the expression. ${RETIREMENT}`,
      );
    }
    throw new Error(
      `meta/${file} describes ${indexName(table)} with columns ${JSON.stringify(columns)}, not ` +
        `the ${JSON.stringify(MANGLED_SNAPSHOT_COLUMN)} drizzle-kit serializes. The snapshot is ` +
        'what keeps `drizzle-kit generate` a no-op against an unchanged schema, so reconcile it ' +
        `by hand and update scripts/fix-expression-indexes.mjs. ${RETIREMENT}`,
    );
  }
}

console.log(
  patchedFiles === 0
    ? 'expression indexes already correct'
    : `patched expression indexes in ${patchedFiles} migration file(s)`,
);
