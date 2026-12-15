import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { BASE_LEDGER, baseMigrationSet, runMigrations } from '../src/db/migration-bundle.ts';
import { openNodeSqliteDb } from '../src/db/open.ts';

export function migrationOrderProblems(entries) {
  return entries.flatMap((entry, index) => {
    const before = entries[index - 1];
    return before !== undefined && entry.when <= before.when
      ? [`${entry.tag} was created at ${entry.when}, not after ${before.tag} at ${before.when}`]
      : [];
  });
}

export function shippedProblems(shipped, current) {
  return Object.entries(shipped).flatMap(([role, pinned]) => {
    const migrations = current[role] ?? [];
    const changed = pinned.flatMap((entry, position) => {
      const now = migrations[position];
      if (now === undefined)
        return [`${role} ${entry.tag} shipped but is no longer in its journal`];
      if (now.tag !== entry.tag)
        return [`${role} position ${position} holds ${now.tag}, but ${entry.tag} shipped there`];
      if (now.hash !== entry.hash) return [`${role} ${entry.tag} was edited after it shipped`];
      if (now.when !== entry.when) return [`${role} ${entry.tag} was re-dated after it shipped`];
      return [];
    });
    const newest = pinned.reduce((latest, entry) => (entry.when > latest.when ? entry : latest), {
      when: Number.NEGATIVE_INFINITY,
    });
    const stale = migrations
      .slice(pinned.length)
      .filter((entry) => entry.when <= newest.when)
      .map(
        (entry) =>
          `${role} ${entry.tag} was created at ${entry.when}, not after shipped ${newest.tag} at ${newest.when}`,
      );
    return [...changed, ...stale];
  });
}

export function appendShipped(shipped, current) {
  const next = { ...shipped };
  for (const [role, migrations] of Object.entries(current)) {
    const pinned = next[role] ?? [];
    next[role] = [
      ...pinned,
      ...migrations.slice(pinned.length).map(({ tag, hash, when }) => ({ tag, hash, when })),
    ];
  }
  return next;
}

function tokenize(sql) {
  const tokens = [];
  let at = 0;
  while (at < sql.length) {
    const char = sql[at];
    if (/\s/.test(char)) {
      at += 1;
    } else if (sql.startsWith('--', at)) {
      const end = sql.indexOf('\n', at);
      at = end === -1 ? sql.length : end + 1;
    } else if (sql.startsWith('/*', at)) {
      const end = sql.indexOf('*/', at + 2);
      at = end === -1 ? sql.length : end + 2;
    } else if (char === "'" || char === '"' || char === '`' || char === '[') {
      const close = char === '[' ? ']' : char;
      let end = at + 1;
      while (end < sql.length) {
        if (sql[end] === close && close !== ']' && sql[end + 1] === close) end += 2;
        else if (sql[end] === close) break;
        else end += 1;
      }
      tokens.push({
        kind: char === "'" ? 'string' : 'name',
        value: sql.slice(at + 1, end).toLowerCase(),
        start: at,
        end: end + 1,
      });
      at = end + 1;
    } else if (/[A-Za-z_]/.test(char)) {
      let end = at;
      while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end])) end += 1;
      tokens.push({ kind: 'word', value: sql.slice(at, end).toLowerCase(), start: at, end });
      at = end;
    } else {
      tokens.push({ kind: 'punct', value: char, start: at, end: at + 1 });
      at += 1;
    }
  }
  return tokens;
}

function topLevelStatements(sql) {
  const statements = [];
  let current = [];
  let trigger = false;
  let body = false;
  let cases = 0;
  const finish = () => {
    if (current.length > 0) statements.push(current);
    current = [];
    trigger = false;
    body = false;
    cases = 0;
  };
  for (const token of tokenize(sql)) {
    if (token.value === ';' && token.kind === 'punct' && !body) {
      finish();
      continue;
    }
    current.push(token);
    if (token.kind !== 'word') continue;
    if (token.value === 'trigger' && current.length <= 3 && current[0].value === 'create')
      trigger = true;
    else if (token.value === 'case') cases += 1;
    else if (token.value === 'end' && cases > 0) cases -= 1;
    else if (token.value === 'begin' && trigger && !body) body = true;
    else if (token.value === 'end' && body) {
      body = false;
      trigger = false;
    }
  }
  finish();
  return statements.map((tokens) => ({
    tokens,
    text: sql.slice(tokens[0].start, tokens.at(-1).end),
  }));
}

function closingParen(tokens, open) {
  let depth = 0;
  for (let at = open; at < tokens.length; at++) {
    if (tokens[at].kind !== 'punct') continue;
    if (tokens[at].value === '(') depth += 1;
    else if (tokens[at].value === ')') {
      depth -= 1;
      if (depth === 0) return at;
    }
  }
  return tokens.length;
}

function createProblem(tokens) {
  const kind = tokens.find((token, at) => at > 0 && !['temp', 'temporary'].includes(token.value));
  if (kind?.value !== 'table') return undefined;
  let depth = 0;
  for (const token of tokens) {
    if (token.kind === 'punct' && token.value === '(') depth += 1;
    else if (token.kind === 'punct' && token.value === ')') depth -= 1;
    else if (depth === 0 && token.kind === 'word' && token.value === 'as')
      return 'CREATE TABLE ... AS copies rows';
  }
  return undefined;
}

function insertProblem(tokens) {
  let at = 1;
  if (tokens[at]?.value === 'or') {
    if (tokens[at + 1]?.value !== 'ignore') return 'INSERT OR REPLACE and its kin rewrite rows';
    at += 2;
  }
  if (tokens[at]?.value !== 'into') return 'an INSERT needs INTO';
  at += 1;
  if (tokens[at + 1]?.value === '.') at += 2;
  const table = tokens[at]?.value;
  at += 1;
  if (tokens[at]?.value === '(') {
    const close = closingParen(tokens, at);
    if (tokens.slice(at + 1, close).some((token) => token.value === table))
      return 'an FTS command insert rewrites the index';
    at = close + 1;
  }
  if (tokens[at]?.value !== 'values') return 'only INSERT ... VALUES of one literal row is schema';
  at += 1;
  if (tokens[at]?.value !== '(') return 'only INSERT ... VALUES of one literal row is schema';
  const close = closingParen(tokens, at);
  if (tokens.slice(at, close).some((token) => ['select', 'with'].includes(token.value)))
    return 'an INSERT row may not read other rows';
  if (close + 1 < tokens.length)
    return tokens[close + 1].value === ','
      ? 'an INSERT may add only one row'
      : 'an INSERT may not carry a clause after its row';
  return undefined;
}

function statementProblem(tokens) {
  switch (tokens[0].value) {
    case 'create':
      return createProblem(tokens);
    case 'drop':
    case 'alter':
      return undefined;
    case 'insert':
      return insertProblem(tokens);
    default:
      return `${tokens[0].value.toUpperCase()} is not a schema change`;
  }
}

export function nonSchemaStatements(sql) {
  return topLevelStatements(sql).flatMap(({ tokens, text }) => {
    const reason = statementProblem(tokens);
    return reason === undefined ? [] : [{ statement: text, reason }];
  });
}

export const LOCAL_SEARCH_REPAIRED_BASE_TAGS = new Set();

const LOCAL_SEARCH_ADVICE =
  'add an overlay migration in drizzle-local/search that recreates the triggers and list this tag in LOCAL_SEARCH_REPAIRED_BASE_TAGS; the upgrade check in local-search-migrations.test.ts proves the repair';

function createdObject(tokens) {
  if (tokens[0]?.value !== 'create') return undefined;
  let at = 1;
  const modifiers = new Set(['virtual', 'temp', 'temporary', 'unique']);
  while (modifiers.has(tokens[at]?.value)) at += 1;
  const kind = tokens[at]?.value;
  if (!['table', 'index', 'trigger'].includes(kind)) return undefined;
  at += 1;
  if (
    tokens[at]?.value === 'if' &&
    tokens[at + 1]?.value === 'not' &&
    tokens[at + 2]?.value === 'exists'
  )
    at += 3;
  const name = tokens[at]?.value;
  const on = tokens.findIndex(
    (token, index) => index > at && token.kind === 'word' && token.value === 'on',
  );
  const virtual = tokens.slice(1, at).some((token) => token.value === 'virtual');
  return {
    kind,
    name,
    virtual,
    table: kind === 'table' ? name : (tokens[on + 1]?.value ?? undefined),
  };
}

export function localSearchObjects(overlaySql) {
  const names = new Set();
  const virtualTables = new Set();
  const triggerTables = new Set();
  for (const sql of overlaySql)
    for (const { tokens } of topLevelStatements(sql)) {
      const created = createdObject(tokens);
      if (created === undefined || created.name === undefined) continue;
      names.add(created.name);
      if (created.virtual) virtualTables.add(created.name);
      if (created.kind === 'trigger' && created.table !== undefined)
        triggerTables.add(created.table);
    }
  return { names, virtualTables, triggerTables };
}

function namesLocalSearchObject(token, objects) {
  if (token.kind !== 'name' && token.kind !== 'word') return false;
  if (objects.names.has(token.value)) return true;
  for (const table of objects.virtualTables) if (token.value.startsWith(`${table}_`)) return true;
  return false;
}

function droppedTable(tokens) {
  if (tokens[0]?.value !== 'drop' || tokens[1]?.value !== 'table') return undefined;
  let at = 2;
  if (tokens[at]?.value === 'if' && tokens[at + 1]?.value === 'exists') at += 2;
  if (tokens[at + 1]?.value === '.') at += 2;
  return tokens[at]?.value;
}

function alteredBeyondAddColumn(tokens) {
  if (tokens[0]?.value !== 'alter' || tokens[1]?.value !== 'table') return undefined;
  let at = 2;
  if (tokens[at + 1]?.value === '.') at += 2;
  const table = tokens[at]?.value;
  const action = tokens[at + 1]?.value;
  if (action === 'add') return undefined;
  if (action === 'rename' && (tokens[at + 2]?.value === 'column' || tokens[at + 3]?.value === 'to'))
    return undefined;
  return table;
}

export function localSearchConflicts(entries, overlaySql) {
  const objects = localSearchObjects(overlaySql);
  return entries.flatMap(({ tag, sql }) =>
    topLevelStatements(sql.join('\n')).flatMap(({ tokens }) => {
      const dropped = droppedTable(tokens);
      const rebuilt = dropped ?? alteredBeyondAddColumn(tokens);
      if (
        rebuilt !== undefined &&
        objects.triggerTables.has(rebuilt) &&
        !LOCAL_SEARCH_REPAIRED_BASE_TAGS.has(tag)
      )
        return [
          `${tag} ${dropped === undefined ? 'alters' : 'drops'} ${rebuilt}, which carries local search triggers that a rebuild drops; ${LOCAL_SEARCH_ADVICE}`,
        ];
      const named = tokens.find((token) => namesLocalSearchObject(token, objects));
      return named === undefined
        ? []
        : [
            `${tag} names ${named.value}, a local search object; put search schema in drizzle-local/search instead`,
          ];
    }),
  );
}

const PROJECT_BUNDLE = {
  folder: 'drizzle',
  output: 'src/db/migrations.generated.ts',
  render: (migrations) =>
    `import type { BrainMigration } from './migration-bundle.ts';\n\nexport const migrations: readonly BrainMigration[] = ${JSON.stringify(
      migrations.map(({ sql, hash, folderMillis }) => ({ sql, hash, folderMillis })),
      null,
      2,
    )};\n`,
};

const LOCAL_SEARCH_LEDGER = '__local_search_migrations';

export const LOCAL_SEARCH_RENAMED_BASE_STATEMENTS = [
  {
    tag: '0000_local_search',
    statement: 'UPDATE projects SET search_initialized=0;',
    applied: 'UPDATE brains SET search_initialized=0;',
  },
];

export function renamedBaseStatements(entries, migrations, renames) {
  const rewritten = migrations.map((migration) => ({ ...migration, sql: [...migration.sql] }));
  for (const { tag, statement, applied } of renames) {
    const index = entries.findIndex((entry) => entry.tag === tag);
    const migration = rewritten[index];
    const matches = migration?.sql.flatMap((sql, position) =>
      sql.trim() === statement ? [position] : [],
    );
    if (migration === undefined || matches.length !== 1)
      throw new Error(
        `${tag} has no single statement ${statement} to apply as ${applied}; remove it from LOCAL_SEARCH_RENAMED_BASE_STATEMENTS or restore the migration`,
      );
    const [position] = matches;
    migration.sql[position] = migration.sql[position].replace(statement, applied);
  }
  return rewritten;
}

const LOCAL_SEARCH_BUNDLE = {
  folder: 'drizzle-local/search',
  renames: LOCAL_SEARCH_RENAMED_BASE_STATEMENTS,
  output: 'src/db/local-search-migrations.generated.ts',
  render: (migrations) =>
    `import type { MigrationSet } from './migration-bundle.ts';\n\nexport const localSearchMigrations: MigrationSet = ${JSON.stringify(
      {
        ledger: LOCAL_SEARCH_LEDGER,
        migrations: migrations.map(({ sql, hash, folderMillis }) => ({ sql, hash, folderMillis })),
      },
      null,
      2,
    )};\n`,
};

const CUSTODY_BUNDLE = {
  folder: 'drizzle-custody',
  output: 'src/local-projection/custody-migrations.generated.ts',
  render: (migrations, entries) =>
    `export interface CustodyMigration {\n  readonly tag: string;\n  readonly sql: readonly string[];\n}\n\nexport const custodyMigrations: readonly CustodyMigration[] = ${JSON.stringify(
      migrations.map(({ sql }, index) => ({ tag: entries[index].tag, sql })),
      null,
      2,
    )};\n`,
};

const CHECKPOINT = {
  output: 'src/db/migrations-checkpoint.generated.ts',
  render: (statements) =>
    `import type { MigrationCheckpoint } from './migration-bundle.ts';\n\nexport const migrationsCheckpoint: MigrationCheckpoint = ${JSON.stringify(
      { statements },
      null,
      2,
    )};\n`,
};

const LITERAL_DEFAULT =
  /^(?:NULL|TRUE|FALSE|[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|'(?:[^']|'')*'|[xX]'[0-9a-fA-F]*')$/i;

const identifier = (name) => `"${name.replaceAll('"', '""')}"`;

async function rowTables(db) {
  return (
    await db.query(
      `SELECT m.name, l.wr FROM sqlite_master m JOIN pragma_table_list l ON l.schema = 'main' AND l.name = m.name WHERE m.type = 'table' AND l.type IN ('table', 'shadow') ORDER BY m.rowid`,
    )
  ).rows;
}

async function columnsOf(db, table) {
  const columns = (await db.query('SELECT name, dflt_value FROM pragma_table_info($1)', [table]))
    .rows;
  return columns.map(({ name, dflt_value }) => ({
    name,
    stampedAtInsert: dflt_value !== null && !LITERAL_DEFAULT.test(dflt_value),
  }));
}

export async function checkpointStatements(db, ledger) {
  const objects = (
    await db.query(
      `SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND tbl_name <> $1 ORDER BY rowid`,
      [ledger],
    )
  ).rows.map(({ sql }) => sql);
  const inserts = [];
  for (const { name, wr } of await rowTables(db)) {
    const columns = (await columnsOf(db, name)).filter(({ stampedAtInsert }) => !stampedAtInsert);
    const values = columns
      .map((column) => `quote(${identifier(column.name)})`)
      .join(" || ', ' || ");
    const order = wr ? '' : ' ORDER BY rowid';
    const rows = (await db.query(`SELECT ${values} AS row_values FROM ${identifier(name)}${order}`))
      .rows;
    const target = `${identifier(name)} (${columns.map((column) => identifier(column.name)).join(', ')})`;
    for (const { row_values } of rows) inserts.push(`INSERT INTO ${target} VALUES (${row_values})`);
  }
  return [...objects, ...inserts];
}

export async function databaseShape(db) {
  const schema = (
    await db.query('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY rowid')
  ).rows;
  const rows = {};
  for (const { name, wr } of await rowTables(db)) {
    const stamped = (await columnsOf(db, name))
      .filter(({ stampedAtInsert }) => stampedAtInsert)
      .map((column) => column.name);
    const read = wr
      ? `SELECT * FROM ${identifier(name)}`
      : `SELECT rowid AS "(rowid)", * FROM ${identifier(name)} ORDER BY rowid`;
    rows[name] = (await db.query(read)).rows.map((row) => ({
      ...row,
      ...Object.fromEntries(stamped.map((column) => [column, '(stamped at insert)'])),
    }));
  }
  const header = {
    user_version: (await db.query('PRAGMA user_version')).rows[0].user_version,
    application_id: (await db.query('PRAGMA application_id')).rows[0].application_id,
  };
  return { schema, rows, header };
}

export function shapeDifferences(expected, actual) {
  const differences = [];
  const length = Math.max(expected.schema.length, actual.schema.length);
  for (let at = 0; at < length; at++) {
    const want = JSON.stringify(expected.schema[at]);
    const got = JSON.stringify(actual.schema[at]);
    if (want !== got) differences.push(`schema object ${at + 1}: expected ${want}, built ${got}`);
  }
  for (const table of new Set([...Object.keys(expected.rows), ...Object.keys(actual.rows)])) {
    const want = JSON.stringify(expected.rows[table]);
    const got = JSON.stringify(actual.rows[table]);
    if (want !== got) differences.push(`rows of ${table}: expected ${want}, built ${got}`);
  }
  for (const pragma of Object.keys(expected.header)) {
    if (expected.header[pragma] !== actual.header[pragma])
      differences.push(
        `${pragma}: expected ${expected.header[pragma]}, built ${actual.header[pragma]}`,
      );
  }
  return differences;
}

async function migrated(file, sets, opened) {
  const db = openNodeSqliteDb(file);
  opened.push(db);
  await db.transaction(
    (conn) => {
      for (const set of sets) runMigrations(conn, set);
    },
    { suspendForeignKeys: true },
  );
  return db;
}

async function bundleCheckpoint(base, localSearch, check) {
  const directory = mkdtempSync(join(tmpdir(), 'ok-migrations-checkpoint-'));
  const opened = [];
  try {
    const build = (name, sets) => migrated(join(directory, name), sets, opened);
    const baseSet = baseMigrationSet(base);
    const statements = await checkpointStatements(
      await build('base.sqlite', [baseSet]),
      BASE_LEDGER,
    );
    const replayed = await build('replayed.sqlite', [baseSet, localSearch]);
    const checkpointed = await build('checkpointed.sqlite', [
      { ...baseSet, checkpoint: { statements } },
      localSearch,
    ]);
    const differences = shapeDifferences(
      await databaseShape(replayed),
      await databaseShape(checkpointed),
    );
    if (differences.length > 0) {
      throw new Error(
        `A new local project database built from the generated checkpoint differs from one built by replaying ${PROJECT_BUNDLE.folder} and ${LOCAL_SEARCH_BUNDLE.folder}, so ${CHECKPOINT.output} cannot be written:\n${differences.join('\n')}\nMake checkpointStatements in scripts/bundle-migrations.mjs capture what the migrations leave, then run pnpm db:bundle in packages/sqlite-storage`,
      );
    }
    settle(CHECKPOINT.output, formatted(CHECKPOINT.output, CHECKPOINT.render(statements)), check);
  } finally {
    for (const db of opened) db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

const INDEX_ROLES = [
  {
    role: 'search',
    folder: 'drizzle-index/search',
    output: 'src/db/index-search-migrations.generated.ts',
    exportName: 'indexSearchMigrations',
  },
  {
    role: 'read',
    folder: 'drizzle-index/read',
    output: 'src/db/index-read-migrations.generated.ts',
    exportName: 'indexReadMigrations',
  },
];

const INDEX_CORE = {
  seed: 'INSERT INTO brain_index_target (id) VALUES (1);',
  output: 'src/db/index-core-statements.generated.ts',
};

const SHIPPED = 'drizzle-index/shipped.json';

const packagePath = (relative) => fileURLToPath(new URL(`../${relative}`, import.meta.url));

function readJournal(folder) {
  const migrationsFolder = packagePath(folder);
  const journal = JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, 'utf8'));
  return { journal, migrations: readMigrationFiles({ migrationsFolder }) };
}

function formatted(output, source) {
  return execFileSync(
    'pnpm',
    ['exec', 'biome', 'format', '--stdin-file-path', packagePath(output)],
    {
      input: source,
      encoding: 'utf8',
    },
  );
}

function settle(output, source, check) {
  const path = packagePath(output);
  if (!check) {
    writeFileSync(path, source);
    return;
  }
  if (!existsSync(path) || readFileSync(path, 'utf8') !== source)
    throw new Error(`${output} is stale; run pnpm db:bundle in packages/sqlite-storage`);
}

function baseMigrationEntries(journal, migrations) {
  return journal.entries.map(({ tag }, index) => ({ tag, sql: migrations[index].sql }));
}

export function shippedLocalSearchSql() {
  return readJournal(LOCAL_SEARCH_BUNDLE.folder).migrations.flatMap((migration) => migration.sql);
}

export function shippedBaseConflicts() {
  const { journal, migrations } = readJournal(PROJECT_BUNDLE.folder);
  return localSearchConflicts(baseMigrationEntries(journal, migrations), shippedLocalSearchSql());
}

function bundleLedger(bundle, check) {
  const { journal, migrations } = readJournal(bundle.folder);
  const problems = migrationOrderProblems(journal.entries);
  if (problems.length > 0) {
    throw new Error(
      `A database skips every migration created no later than the newest one it has applied, so each migration must be created after the one before it:\n${problems.join('\n')}\nGive each listed migration, and every one after it, a later "when" in ${bundle.folder}/meta/_journal.json, then run pnpm db:bundle in packages/sqlite-storage`,
    );
  }
  if (bundle === PROJECT_BUNDLE) {
    const conflicts = localSearchConflicts(
      baseMigrationEntries(journal, migrations),
      shippedLocalSearchSql(),
    );
    if (conflicts.length > 0) {
      throw new Error(
        `Local hosts create their search objects from drizzle-local/search after the base chain, and a base migration that names one or rebuilds a table they put triggers on would break them:\n${conflicts.join('\n')}`,
      );
    }
  }
  const applied = bundle.renames
    ? renamedBaseStatements(journal.entries, migrations, bundle.renames)
    : migrations;
  settle(bundle.output, formatted(bundle.output, bundle.render(applied, journal.entries)), check);
  return applied;
}

async function indexCoreStatements() {
  const { generateSQLiteDrizzleJson, generateSQLiteMigration } = await import('drizzle-kit/api');
  const schema = await import('../src/db/index-core-schema.ts');
  const generated = await generateSQLiteMigration(
    await generateSQLiteDrizzleJson({}),
    await generateSQLiteDrizzleJson(schema),
  );
  return [...generated, INDEX_CORE.seed].map((statement) => statement.trim());
}

function readRoleBundle({ role, folder, output, exportName }) {
  const { journal, migrations } = readJournal(folder);
  const entries = journal.entries.map(({ idx, when, tag, breakpoints }, index) => ({
    idx,
    when,
    tag,
    breakpoints,
    hash: migrations[index].hash,
    sql: migrations[index].sql,
  }));
  const problems = entries.flatMap(({ tag, sql }) =>
    sql
      .flatMap(nonSchemaStatements)
      .map(
        ({ statement, reason }) =>
          `${tag}: ${reason}: ${statement.replace(/\s+/g, ' ').slice(0, 120)}`,
      ),
  );
  if (problems.length > 0) {
    throw new Error(
      `ProjectIndex migrations in ${folder} may only change the schema, because every instance applies them at its next request:\n${problems.join('\n')}\nTo rebuild a role's data, raise the role's revision instead, which leaves search unavailable on each instance until it rebuilds (see packages/sqlite-storage/README.md)`,
    );
  }
  const bundle = {
    journal: {
      entries: entries.map(({ idx, when, tag, breakpoints }) => ({ idx, when, tag, breakpoints })),
    },
    migrations: Object.fromEntries(
      entries.map(({ idx, sql }) => [
        `m${String(idx).padStart(4, '0')}`,
        sql.join('--> statement-breakpoint'),
      ]),
    ),
  };
  return {
    role,
    output,
    entries,
    source: `import type { migrate } from 'drizzle-orm/durable-sqlite/migrator';\n\nexport const ${exportName}: Parameters<typeof migrate>[1] = ${JSON.stringify(bundle, null, 2)};\n`,
  };
}

async function bundleIndexes(check) {
  const core = await indexCoreStatements();
  settle(
    INDEX_CORE.output,
    formatted(
      INDEX_CORE.output,
      `export const indexCoreStatements: readonly string[] = ${JSON.stringify(core, null, 2)};\n`,
    ),
    check,
  );
  const bundles = INDEX_ROLES.map(readRoleBundle);
  const current = Object.fromEntries(bundles.map(({ role, entries }) => [role, entries]));
  const shipped = existsSync(packagePath(SHIPPED))
    ? JSON.parse(readFileSync(packagePath(SHIPPED), 'utf8'))
    : {};
  const problems = shippedProblems(shipped, current);
  if (problems.length > 0) {
    throw new Error(
      `ProjectIndex migrations listed in ${SHIPPED} are append-only, and each new one must be created after every shipped one, because Drizzle's migrator never re-applies a migration and skips any created no later than the newest one an instance has applied:\n${problems.join('\n')}\nAdd a new migration instead, created after the shipped ones. Edit ${SHIPPED} by hand only for a migration that no deployed instance has applied`,
    );
  }
  for (const { output, source } of bundles) settle(output, formatted(output, source), check);
  settle(SHIPPED, `${JSON.stringify(appendShipped(shipped, current), null, 2)}\n`, check);
}

if (import.meta.main) {
  const check = process.argv.includes('--check');
  const base = bundleLedger(PROJECT_BUNDLE, check);
  const localSearch = bundleLedger(LOCAL_SEARCH_BUNDLE, check);
  bundleLedger(CUSTODY_BUNDLE, check);
  await bundleCheckpoint(base, { ledger: LOCAL_SEARCH_LEDGER, migrations: localSearch }, check);
  await bundleIndexes(check);
}
