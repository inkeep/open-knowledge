import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { uploadObjectKey } from '@inkeep/openknowledge-core/uploads';
import Database from 'better-sqlite3';
import type { BrainTransaction } from '../src/db/contract.ts';
import { applyLocalBrainMigrations } from '../src/db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../src/db/open.ts';
import { NEW_ASSET_FILE_FIELDS } from '../src/db/schema.ts';
import { bindable, toPositionalParams } from '../src/db/sql.ts';
import { EFFECTIVE_KEY, eraseDueAssets, releaseUnusedFile } from '../src/doclog/erase-assets.ts';
import { storedKeyClaim } from '../src/doclog/object-deletes.ts';
import { assetStoredLeafOf } from '../src/registry/asset-records.ts';
import { appendAssetVersion } from '../src/registry/catalog/asset-versions.ts';
import {
  type CatalogContext,
  sqlCreateAsset,
  sqlReplaceAssetContent,
} from '../src/registry/catalog/statements.ts';
import type { UploadRecord } from '../src/registry/uploads/upload-records.ts';
import {
  sqlApplyUploadEvent,
  sqlInsertUpload,
  sqlMoveUpload,
  sqlStoredKeyReferenced,
} from '../src/registry/uploads/upload-statements.ts';

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: {
    sqlite3: { type: 'string', default: 'sqlite3' },
    out: { type: 'string' },
    base: { type: 'string', multiple: true },
    'drop-index': { type: 'string', multiple: true },
    finding: { type: 'string' },
    summary: { type: 'string' },
  },
});

const PACKAGE_DIR = resolve(import.meta.dirname, '..');
const ERASE_BATCH_ASSETS = 200;
const WRITE_WARMUP = 20;
const WRITE_SAMPLES = 300;

interface BrainShape {
  readonly name: string;
  readonly assets: number;
  readonly versionsPerAsset: number;
}

const BRAINS: readonly BrainShape[] = [
  { name: 'large', assets: 10_000, versionsPerAsset: 1 },
  { name: 'version-heavy', assets: 1_000, versionsPerAsset: 50 },
];

const WRITE_COST_BRAIN = 'large';

const STORED_KEY_INDEX_TABLES = "('assets', 'asset_versions', 'uploads')";

const DROPPED_AFTER_MIGRATING: readonly string[] = values['drop-index'] ?? [];

type FileContent = ReturnType<typeof content>;

interface SeededAsset {
  readonly assetId: string;
  readonly name: string;
  readonly current: FileContent;
  readonly keys: readonly string[];
}

interface Statement {
  readonly sql: string;
  readonly params: readonly unknown[];
}

interface Target extends Statement {
  readonly index: number;
  readonly keyCount: number;
  readonly plan: readonly string[];
  readonly rows: readonly unknown[];
}

interface Shell {
  readonly path: string;
  readonly version: string;
  readonly init: string;
}

interface MeasuredStatement {
  readonly sql: string;
  readonly keyCount: number;
  readonly plan: readonly string[];
  readonly vmSteps: number;
}

interface LookupRecord {
  readonly lookup:
    | 'discarded-upload reference check'
    | 'erasure in-use lookup'
    | 'delete-step claim';
  readonly entry: string;
  readonly keyCase: string;
  readonly keyCount: number;
  readonly answer: string;
  readonly vmSteps: number;
  readonly statements: readonly MeasuredStatement[];
}

interface BrainRecord {
  readonly brain: string;
  readonly seeded: {
    readonly assets: number;
    readonly versions: number;
    readonly storedObjects: number;
    readonly uploads: number;
  };
  readonly storedKeyIndexes: readonly string[];
  readonly keys: Readonly<Record<string, string>>;
  readonly lookups: readonly LookupRecord[];
}

interface Spread {
  readonly median: number;
  readonly p25: number;
  readonly p75: number;
  readonly min: number;
  readonly max: number;
}

const WRITE_METRICS = {
  statementMs:
    "wall time of the operation's statements inside its transaction, milliseconds, better-sqlite3 driver; commit excluded",
  writeStatementMs:
    "wall time of the operation's INSERT, UPDATE and DELETE statements only, milliseconds; excludes its reads",
  pagesWritten:
    'database pages the commit appends to the WAL, read with PRAGMA wal_checkpoint after a TRUNCATE checkpoint before the operation',
} as const;

type WriteMetric = keyof typeof WRITE_METRICS;

type WriteCost = Readonly<Record<WriteMetric, Spread>>;

type WriteSample = Readonly<Record<WriteMetric, number>>;

type WriteOperation =
  | 'create'
  | 'replace'
  | 'erase'
  | 'upload reserve'
  | 'upload commit'
  | 'upload discard';

interface WriteCostRecord {
  readonly brain: string;
  readonly droppedIndexes: readonly string[];
  readonly warmupSamples: number;
  readonly samples: number;
  readonly order: string;
  readonly metrics: typeof WRITE_METRICS;
  readonly spread: string;
  readonly operations: readonly {
    readonly operation: WriteOperation;
    readonly entry: string;
    readonly withIndexes: WriteCost;
    readonly withoutIndexes: WriteCost;
    readonly medianDifference: WriteSample;
  }[];
}

interface MeasurementRecord {
  readonly commit: string;
  readonly worktreeClean: boolean;
  readonly ranAt: string;
  readonly migrations: readonly string[];
  readonly droppedAfterMigrating?: readonly string[];
  readonly instruments: {
    readonly plans: { readonly driver: string; readonly sqliteVersion: string };
    readonly vmSteps: {
      readonly shell: string;
      readonly sqliteVersion: string;
      readonly counter: string;
    };
  };
  readonly brains: readonly BrainRecord[];
  readonly writeCost?: WriteCostRecord;
}

function git(args: readonly string[]): string {
  const result = spawnSync('git', args, { cwd: PACKAGE_DIR, encoding: 'utf8' });
  if (result.error !== undefined || result.status !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${result.error?.message ?? result.stderr}`);
  return result.stdout.trim();
}

function openShell(path: string, init: string): Shell {
  const probe = spawnSync(path, ['-batch', '-bail', '-init', init, ':memory:'], {
    input: '.stats on\nSELECT sqlite_version();\n',
    encoding: 'utf8',
  });
  const unavailable = (why: string) =>
    new Error(
      `VM-step instrument unavailable: the sqlite3 shell "${path}" ${why}. Pass --sqlite3 <path> to a sqlite3 shell whose ".stats on" prints "Virtual Machine Steps". No step counts were measured.`,
    );
  if (probe.error !== undefined) throw unavailable(`could not run (${probe.error.message})`);
  if (probe.status !== 0) throw unavailable(`exited ${probe.status}: ${probe.stderr.trim()}`);
  if (!/^Virtual Machine Steps:\s+\d+$/m.test(probe.stdout))
    throw unavailable('does not print "Virtual Machine Steps" under ".stats on"');
  return { path, version: probe.stdout.split('\n')[0]?.trim() ?? '', init };
}

function sqlLiteral(value: unknown): string {
  const bound = bindable(value);
  if (bound === null) return 'NULL';
  if (typeof bound === 'number' || typeof bound === 'bigint') return String(bound);
  if (typeof bound === 'string') return `'${bound.replaceAll("'", "''")}'`;
  if (bound instanceof Uint8Array) return `X'${Buffer.from(bound).toString('hex')}'`;
  throw new Error(`a recorded parameter of type ${typeof bound} cannot be replayed`);
}

function shellLines(statement: Statement): { readonly bind: string[]; readonly text: string } {
  const positional = toPositionalParams(statement.sql, statement.params);
  const bind = ['DELETE FROM temp.sqlite_parameters;'];
  if (positional.params.length > 0)
    bind.push(
      `INSERT INTO temp.sqlite_parameters(key, value) VALUES ${positional.params
        .map((value, index) => `('?${index + 1}', ${sqlLiteral(value)})`)
        .join(', ')};`,
    );
  return { bind, text: positional.text };
}

function between(output: string, from: string, to: string): string {
  const start = output.indexOf(`${from}\n`);
  const end = output.indexOf(`${to}\n`, start);
  if (start === -1 || end === -1)
    throw new Error(`sqlite3 shell output lacks the ${from}..${to} section:\n${output}`);
  return output.slice(start + from.length + 1, end);
}

function canonicalRows(rows: readonly unknown[]): string[] {
  return rows.map((row) => JSON.stringify(row)).sort();
}

function measureInShell(
  shell: Shell,
  file: string,
  pragmas: readonly string[],
  prefix: readonly Statement[],
  target: Target,
): number {
  const lines = [...pragmas, '.parameter init', 'BEGIN;'];
  for (const statement of prefix) {
    const { bind, text } = shellLines(statement);
    lines.push(...bind, `${text};`);
  }
  const { bind, text } = shellLines(target);
  lines.push(
    ...bind,
    '.print @@plan',
    `EXPLAIN QUERY PLAN ${text};`,
    '.mode json',
    '.print @@rows',
    `${text};`,
    '.print @@steps',
    '.stats on',
    `${text};`,
    '.stats off',
    '.print @@end',
    'ROLLBACK;',
  );
  const result = spawnSync(shell.path, ['-batch', '-bail', '-init', shell.init, file], {
    input: `${lines.join('\n')}\n`,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error !== undefined || result.status !== 0)
    throw new Error(
      `sqlite3 shell replay failed (${result.error?.message ?? `exit ${result.status}`}): ${result.stderr}`,
    );
  const plan = between(result.stdout, '@@plan', '@@rows')
    .split('\n')
    .filter((line) => line !== '' && line !== 'QUERY PLAN')
    .map((line) => line.replace(/^[|` ]*--/, ''));
  if (JSON.stringify(plan) !== JSON.stringify(target.plan))
    throw new Error(
      `the sqlite3 shell planned a measured statement differently from the driver, so its step count would not describe the driver's plan.\nshell:  ${plan.join(' / ')}\ndriver: ${target.plan.join(' / ')}\nsql: ${target.sql}`,
    );
  const rowsText = between(result.stdout, '@@rows', '@@steps').trim();
  const rows: unknown[] = rowsText === '' ? [] : JSON.parse(rowsText);
  if (JSON.stringify(canonicalRows(rows)) !== JSON.stringify(canonicalRows(target.rows)))
    throw new Error(
      `the sqlite3 shell answered a measured statement differently from the driver, so the replay did not reproduce the driver's state.\nshell:  ${rowsText}\ndriver: ${JSON.stringify(target.rows)}\nsql: ${target.sql}`,
    );
  const steps = [
    ...between(result.stdout, '@@steps', '@@end').matchAll(/^Virtual Machine Steps:\s+(\d+)$/gm),
  ];
  if (steps.length !== 1 || steps[0]?.[1] === undefined)
    throw new Error(`expected one "Virtual Machine Steps" line, found ${steps.length}`);
  return Number(steps[0][1]);
}

function isRead(sql: string): boolean {
  return /^\s*(SELECT|WITH)\b/i.test(sql);
}

function keysCarried(params: readonly unknown[], keys: ReadonlySet<string>): number {
  const text = params.filter((param): param is string => typeof param === 'string');
  let carried = 0;
  for (const key of keys) if (text.some((param) => param.includes(key))) carried += 1;
  return carried;
}

const ROLLBACK = new Error('measurement rehearsal rolls back');

async function rehearse(
  db: NodeBrainDb,
  checkedKeys: readonly string[],
  run: (tx: BrainTransaction) => unknown,
): Promise<{
  readonly answer: unknown;
  readonly statements: Statement[];
  readonly targets: Target[];
}> {
  const keys = new Set(checkedKeys);
  const statements: Statement[] = [];
  const targets: Target[] = [];
  const outcome: { answer?: unknown } = {};
  await db
    .transaction((tx) => {
      const recording: BrainTransaction = {
        ...tx,
        query<R>(sql: string, params: readonly unknown[] = []) {
          const keyCount = isRead(sql) ? keysCarried(params, keys) : 0;
          const plan =
            keyCount > 0
              ? tx
                  .query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params)
                  .rows.map((row) => row.detail)
              : [];
          const result = tx.query<R>(sql, params);
          if (keyCount > 0)
            targets.push({
              sql,
              params,
              index: statements.length,
              keyCount,
              plan,
              rows: result.rows,
            });
          statements.push({ sql, params });
          return result;
        },
      };
      outcome.answer = run(recording);
      throw ROLLBACK;
    })
    .catch((error: unknown) => {
      if (error !== ROLLBACK) throw error;
    });
  if (targets.length === 0)
    throw new Error('the rehearsed lookup issued no read that carries the checked keys');
  return { answer: outcome.answer, statements, targets };
}

function content(brain: string, index: number, version: number, explicitKey: boolean) {
  return {
    sha256: createHash('sha256').update(`${brain}/${index}/${version}`).digest('hex'),
    digestKind: 'sha256' as const,
    partSize: null,
    storedKey: explicitKey ? uploadObjectKey(generateResourceId('upload'), 'bin') : '',
    ext: 'bin',
    byteLength: 1024,
    contentType: 'application/octet-stream',
    ...NEW_ASSET_FILE_FIELDS,
  };
}

function appendVersion(
  tx: BrainTransaction,
  assetId: string,
  name: string,
  file: FileContent,
  createdAt: number,
): void {
  appendAssetVersion(tx, {
    assetId,
    ...file,
    name,
    source: 'upload',
    session: 'upload',
    writer: undefined,
    createdAt,
  });
}

function createAsset(
  ctx: CatalogContext,
  tx: BrainTransaction,
  assetId: string,
  name: string,
  file: FileContent,
  timestamp: number,
): void {
  // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- synthetic seed rows carry NEW_ASSET_FILE_FIELDS, so the bit is always false
  sqlCreateAsset(ctx, tx, {
    assetId,
    parentFolderId: null,
    name,
    nameFold: name,
    ...file,
    uploadedBy: 'measure',
    uploadedVia: null,
    timestamp,
  });
  appendVersion(tx, assetId, name, file, timestamp);
}

function replaceAsset(
  ctx: CatalogContext,
  tx: BrainTransaction,
  asset: { readonly assetId: string; readonly name: string; readonly current: FileContent },
  next: FileContent,
  timestamp: number,
): void {
  // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- synthetic seed rows carry NEW_ASSET_FILE_FIELDS, so the bit is always false
  const replaced = sqlReplaceAssetContent(ctx, tx, {
    assetId: asset.assetId,
    expected: { sha256: asset.current.sha256, digestKind: 'sha256', partSize: null },
    ...next,
    uploadedBy: 'measure',
    uploadedVia: null,
    timestamp,
  });
  if (!replaced) throw new Error(`could not replace ${asset.assetId}`);
  appendVersion(tx, asset.assetId, asset.name, next, timestamp);
}

function seedBrain(tx: BrainTransaction, ctx: CatalogContext, shape: BrainShape): SeededAsset[] {
  tx.query('INSERT INTO brains (brain_id, name) VALUES ($1, $2)', [ctx.brainId, shape.name]);
  const historyProbe = Math.floor(shape.assets / 2);
  const seeded: SeededAsset[] = [];
  const at = Date.UTC(2026, 0, 1);
  for (let index = 0; index < shape.assets; index += 1) {
    const assetId = generateResourceId('asset');
    const name = `file-${String(index).padStart(5, '0')}.bin`;
    const versions =
      index === historyProbe ? Math.max(2, shape.versionsPerAsset) : shape.versionsPerAsset;
    let current = content(shape.name, index, 0, index % 2 === 0);
    createAsset(ctx, tx, assetId, name, current, at + index);
    const keys = [assetStoredLeafOf(current)];
    for (let version = 1; version < versions; version += 1) {
      const next = content(shape.name, index, version, true);
      replaceAsset(ctx, tx, { assetId, name, current }, next, at + index + version);
      current = next;
      keys.push(assetStoredLeafOf(current));
    }
    seeded.push({ assetId, name, current, keys });
  }
  return seeded;
}

const COMPLETE_UPLOAD_PER_ASSET_SQL = `INSERT INTO uploads (upload_id, brain_id, asset_id, state, mode,
    declared_size, declared_content_type, declared_ext, name, name_fold, stored_key, part_size, part_count,
    uploaded_by, created_at, last_progress_at, expires_at, hard_expires_at)
  SELECT 'upload-' || a.asset_id, a.brain_id, a.asset_id, 'complete', 'single', a.byte_length,
    a.content_type, a.ext, a.name, a.name_fold, ${EFFECTIVE_KEY('a')}, a.byte_length, 1, a.uploaded_by,
    a.created_at, a.created_at, a.created_at, a.created_at
  FROM assets a WHERE a.brain_id = $1`;

function answerOf(lookup: LookupRecord['lookup'], answer: unknown, inUse: string): string {
  switch (lookup) {
    case 'discarded-upload reference check':
      return answer === true ? 'referenced' : 'unreferenced';
    case 'delete-step claim':
      return String(answer);
    case 'erasure in-use lookup':
      return inUse;
  }
}

function migrationTags(db: NodeBrainDb): Promise<string[]> {
  const journal: { entries: { when: number; tag: string }[] } = JSON.parse(
    readFileSync(join(PACKAGE_DIR, 'drizzle/meta/_journal.json'), 'utf8'),
  );
  const tags = new Map(journal.entries.map((entry) => [entry.when, entry.tag]));
  return db.transaction((tx) =>
    tx
      .query<{ created_at: number }>(
        'SELECT created_at FROM __drizzle_migrations ORDER BY created_at',
      )
      .rows.map((row) => tags.get(Number(row.created_at)) ?? String(row.created_at)),
  );
}

async function measureBrain(
  shell: Shell,
  dir: string,
  shape: BrainShape,
): Promise<{
  readonly record: BrainRecord;
  readonly migrations: string[];
  readonly driverVersion: string;
  readonly file: string;
  readonly brainId: string;
  readonly seeded: readonly SeededAsset[];
}> {
  const file = join(dir, `${shape.name}.sqlite`);
  const db = openNodeSqliteDb(file);
  try {
    await applyLocalBrainMigrations(db);
    await db.transaction((tx) => {
      for (const name of DROPPED_AFTER_MIGRATING) {
        const found = tx.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = $1", [
          name,
        ]).rows.length;
        if (found === 0) throw new Error(`--drop-index ${name}: no such index after migrating`);
        tx.query(`DROP INDEX "${name}"`);
      }
    });
    const brainId = generateResourceId('brain');
    const ctx: CatalogContext = { brainId, now: () => db.now() };
    const seeded = await db.transaction((tx) => seedBrain(tx, ctx, shape));
    const facts = await db.transaction((tx) => ({
      driverVersion: String(tx.query<{ v: string }>('SELECT sqlite_version() AS v').rows[0]?.v),
      pragmas: [
        `PRAGMA foreign_keys = ${Number(tx.query<{ foreign_keys: number }>('PRAGMA foreign_keys').rows[0]?.foreign_keys)};`,
        `PRAGMA recursive_triggers = ${Number(tx.query<{ recursive_triggers: number }>('PRAGMA recursive_triggers').rows[0]?.recursive_triggers)};`,
      ],
      seeded: tx.query<BrainRecord['seeded']>(
        `SELECT (SELECT count(*) FROM assets WHERE brain_id = $1) AS assets,
           (SELECT count(*) FROM asset_versions v JOIN assets a ON a.asset_id = v.asset_id
             WHERE a.brain_id = $1) AS versions,
           (SELECT count(*) FROM stored_objects WHERE brain_id = $1) AS "storedObjects",
           (SELECT count(*) FROM uploads WHERE brain_id = $1) AS uploads`,
        [brainId],
      ).rows[0],
      indexes: tx
        .query<{ sql: string }>(
          `SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name IN ${STORED_KEY_INDEX_TABLES}
             AND sql LIKE '%stored_key%' ORDER BY name`,
        )
        .rows.map((row) => row.sql),
    }));
    if (facts.seeded === undefined) throw new Error('seeded counts were not read');

    const probe = seeded[Math.floor(shape.assets / 2)];
    const holder = seeded.findLast((asset) => asset.current.storedKey !== '');
    if (probe === undefined || holder === undefined) throw new Error('seeding left no probe asset');
    const keys = {
      absent: uploadObjectKey(generateResourceId('upload'), 'bin'),
      historicalVersionOnly: probe.keys[0] ?? '',
      currentAsset: holder.current.storedKey,
    };
    const lookups: LookupRecord[] = [];
    const measure = async (
      lookup: LookupRecord['lookup'],
      entry: string,
      keyCase: string,
      checkedKeys: readonly string[],
      run: (tx: BrainTransaction) => unknown,
    ) => {
      const rehearsal = await rehearse(db, checkedKeys, run);
      const statements = rehearsal.targets.map((target) => ({
        sql: target.sql,
        keyCount: target.keyCount,
        plan: target.plan,
        vmSteps: measureInShell(
          shell,
          file,
          facts.pragmas,
          rehearsal.statements.slice(0, target.index),
          target,
        ),
      }));
      const keyCount = Math.max(...statements.map((statement) => statement.keyCount));
      const inUse = rehearsal.targets.reduce((sum, target) => sum + target.rows.length, 0);
      lookups.push({
        lookup,
        entry,
        keyCase,
        keyCount,
        answer: answerOf(lookup, rehearsal.answer, `${inUse} of ${keyCount} checked keys in use`),
        vmSteps: statements.reduce((sum, statement) => sum + statement.vmSteps, 0),
        statements,
      });
    };

    const now = Date.now();
    for (const [keyCase, key] of [
      ['absent key', keys.absent],
      ['key only a historical version holds', keys.historicalVersionOnly],
      ['key a current asset holds', keys.currentAsset],
    ] as const)
      await measure(
        'discarded-upload reference check',
        'sqlStoredKeyReferenced',
        keyCase,
        [key],
        (tx) => sqlStoredKeyReferenced(tx, brainId, key),
      );
    await measure('erasure in-use lookup', 'releaseUnusedFile', 'absent key', [keys.absent], (tx) =>
      releaseUnusedFile(tx, brainId, { storedKey: keys.absent, byteLength: 0 }, now),
    );
    const due = seeded.slice(0, ERASE_BATCH_ASSETS);
    await measure(
      'erasure in-use lookup',
      'eraseDueAssets',
      `keys of the assets one erase pass takes from ${due.length} due assets`,
      due.flatMap((asset) => asset.keys),
      (tx) => {
        tx.query(
          'UPDATE assets SET deleted_at = 1 WHERE asset_id IN (SELECT value FROM json_each($1))',
          [JSON.stringify(due.map((asset) => asset.assetId))],
        );
        return eraseDueAssets(tx, now, undefined);
      },
    );
    await measure(
      'erasure in-use lookup',
      'releaseUnusedFile',
      `absent key, with one complete upload per asset (${shape.assets} uploads)`,
      [keys.absent],
      (tx) => {
        tx.query(COMPLETE_UPLOAD_PER_ASSET_SQL, [brainId]);
        return releaseUnusedFile(tx, brainId, { storedKey: keys.absent, byteLength: 0 }, now);
      },
    );
    await measure(
      'delete-step claim',
      'storedKeyClaim',
      `absent key, with one complete upload per asset (${shape.assets} uploads)`,
      [keys.absent],
      (tx) => {
        tx.query(COMPLETE_UPLOAD_PER_ASSET_SQL, [brainId]);
        return storedKeyClaim(tx, brainId, keys.absent);
      },
    );
    return {
      record: {
        brain: shape.name,
        seeded: facts.seeded,
        storedKeyIndexes: facts.indexes,
        keys,
        lookups,
      },
      migrations: await migrationTags(db),
      driverVersion: facts.driverVersion,
      file,
      brainId,
      seeded,
    };
  } finally {
    db.close();
  }
}

const WRITE_STATES = ['withIndexes', 'withoutIndexes'] as const;

type WriteState = (typeof WRITE_STATES)[number];

interface WriteTarget {
  readonly db: NodeBrainDb;
  readonly side: Database.Database;
  readonly ctx: CatalogContext;
}

interface WriteInput {
  readonly timestamp: number;
  readonly created: { readonly assetId: string; readonly name: string; readonly file: FileContent };
  readonly replaced: { readonly asset: SeededAsset; readonly next: FileContent };
  readonly erased: SeededAsset;
  readonly uploads: { readonly reserved: UploadRecord; readonly discarded: UploadRecord };
}

interface WriteStep {
  readonly operation: WriteOperation;
  readonly entry: string;
  readonly prepare?: (target: WriteTarget, input: WriteInput) => Promise<unknown>;
  readonly run: (target: WriteTarget, input: WriteInput) => (tx: BrainTransaction) => void;
}

function openUpload(name: string, timestamp: number): UploadRecord {
  const uploadId = generateResourceId('upload');
  return {
    uploadId,
    assetId: generateResourceId('asset'),
    replaceExpectedEtag: null,
    state: 'uploading',
    reason: null,
    endCause: null,
    mode: 'single',
    declaredSize: 1024,
    declaredContentType: 'application/octet-stream',
    declaredExt: 'bin',
    demotedFromDocId: null,
    admittedExt: null,
    admittedContentType: null,
    parentFolderId: null,
    name,
    nameFold: name,
    sha256Claim: null,
    storedKey: uploadObjectKey(uploadId, 'bin'),
    r2UploadId: null,
    partSize: 1024,
    partCount: 1,
    uploadedBy: 'measure',
    uploadedVia: null,
    idempotencyKey: null,
    requestHash: null,
    result: null,
    createdAt: timestamp,
    lastProgressAt: timestamp,
    expiresAt: timestamp + 3_600_000,
    hardExpiresAt: timestamp + 7_200_000,
    endedAt: null,
    abortAfter: null,
    usageBefore: null,
    channel: null,
    requestId: null,
    agentHold: false,
    partSha256Claims: null,
    partToken: null,
    supersededPartTokenHash: null,
  };
}

function insertOpenUpload(tx: BrainTransaction, brainId: string, upload: UploadRecord): void {
  sqlInsertUpload(tx, brainId, upload);
}

function byMetric<T>(value: (metric: WriteMetric) => T): Readonly<Record<WriteMetric, T>> {
  return {
    statementMs: value('statementMs'),
    writeStatementMs: value('writeStatementMs'),
    pagesWritten: value('pagesWritten'),
  };
}

function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function spread(values: readonly number[]): Spread {
  const sorted = values.toSorted((left, right) => left - right);
  const rank = (quantile: number) => {
    const value = sorted[Math.round(quantile * (sorted.length - 1))];
    if (value === undefined) throw new Error('a write-cost spread has no samples');
    return round(value);
  };
  return { median: rank(0.5), p25: rank(0.25), p75: rank(0.75), min: rank(0), max: rank(1) };
}

function walFrames(side: Database.Database, mode: 'TRUNCATE' | 'PASSIVE'): number {
  const [status] = side.pragma(`wal_checkpoint(${mode})`) as {
    busy: number;
    log: number;
  }[];
  if (status?.busy !== 0 || typeof status.log !== 'number')
    throw new Error(`wal_checkpoint(${mode}) did not complete: ${JSON.stringify(status)}`);
  return status.log;
}

async function timedWrite(
  target: WriteTarget,
  run: (tx: BrainTransaction) => void,
): Promise<WriteSample> {
  walFrames(target.side, 'TRUNCATE');
  let statementNs = 0n;
  let writeNs = 0n;
  await target.db.transaction((tx) => {
    const timed: BrainTransaction = {
      ...tx,
      query<R>(sql: string, params: readonly unknown[] = []) {
        if (isRead(sql)) return tx.query<R>(sql, params);
        const start = process.hrtime.bigint();
        const result = tx.query<R>(sql, params);
        writeNs += process.hrtime.bigint() - start;
        return result;
      },
    };
    const start = process.hrtime.bigint();
    run(timed);
    statementNs = process.hrtime.bigint() - start;
  });
  return {
    statementMs: Number(statementNs) / 1e6,
    writeStatementMs: Number(writeNs) / 1e6,
    pagesWritten: walFrames(target.side, 'PASSIVE'),
  };
}

async function measureWriteCost(
  dir: string,
  shape: BrainShape,
  source: {
    readonly file: string;
    readonly brainId: string;
    readonly seeded: readonly SeededAsset[];
  },
): Promise<WriteCostRecord> {
  const files: Readonly<Record<WriteState, string>> = {
    withIndexes: join(dir, `${shape.name}-with-indexes.sqlite`),
    withoutIndexes: join(dir, `${shape.name}-without-indexes.sqlite`),
  };
  const original = new Database(source.file);
  const droppedIndexes = original
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ${STORED_KEY_INDEX_TABLES}
         AND sql LIKE '%stored_key%' ORDER BY name`,
    )
    .pluck()
    .all()
    .map(String);
  for (const file of Object.values(files)) original.exec(`VACUUM INTO ${sqlLiteral(file)}`);
  original.close();
  const stripped = new Database(files.withoutIndexes);
  for (const name of droppedIndexes) stripped.exec(`DROP INDEX "${name}"`);
  stripped.exec('VACUUM');
  stripped.close();

  const open = (file: string): WriteTarget => {
    const db = openNodeSqliteDb(file);
    return { db, side: new Database(file), ctx: { brainId: source.brainId, now: () => db.now() } };
  };
  const targets: Readonly<Record<WriteState, WriteTarget>> = {
    withIndexes: open(files.withIndexes),
    withoutIndexes: open(files.withoutIndexes),
  };
  try {
    const total = WRITE_WARMUP + WRITE_SAMPLES;
    const at = Date.UTC(2026, 1, 1);
    const now = Date.now();
    const seededAt = (index: number) => {
      const asset = source.seeded[index];
      if (asset === undefined)
        throw new Error(`the write-cost samples need ${2 * total} seeded assets`);
      return asset;
    };
    const steps: readonly WriteStep[] = [
      {
        operation: 'create',
        entry: 'sqlCreateAsset, then appendAssetVersion',
        run:
          (target, { created, timestamp }) =>
          (tx) =>
            createAsset(target.ctx, tx, created.assetId, created.name, created.file, timestamp),
      },
      {
        operation: 'replace',
        entry: 'sqlReplaceAssetContent, then appendAssetVersion',
        run:
          (target, { replaced, timestamp }) =>
          (tx) =>
            replaceAsset(target.ctx, tx, replaced.asset, replaced.next, timestamp),
      },
      {
        operation: 'erase',
        entry: 'eraseDueAssets with one due asset',
        prepare: (target, { erased }) =>
          target.db.transaction((tx) =>
            tx.query('UPDATE assets SET deleted_at = 1 WHERE asset_id = $1', [erased.assetId]),
          ),
        run: () => (tx) => {
          const erased = eraseDueAssets(tx, now, undefined);
          if (erased !== 1) throw new Error(`an erase sample erased ${erased} assets, not 1`);
        },
      },
      {
        operation: 'upload reserve',
        entry: "sqlInsertUpload of an 'uploading' row",
        run:
          (target, { uploads }) =>
          (tx) =>
            insertOpenUpload(tx, target.ctx.brainId, uploads.reserved),
      },
      {
        operation: 'upload commit',
        entry: "sqlMoveUpload of that row from 'uploading' to 'complete'",
        run:
          (target, { uploads, timestamp }) =>
          (tx) =>
            sqlMoveUpload(tx, target.ctx.brainId, uploads.reserved, {
              ...uploads.reserved,
              state: 'complete',
              endedAt: timestamp,
              result: '{}',
            }),
      },
      {
        operation: 'upload discard',
        entry: "sqlApplyUploadEvent 'discard' on another 'uploading' row",
        prepare: (target, { uploads }) =>
          target.db.transaction((tx) =>
            insertOpenUpload(tx, target.ctx.brainId, uploads.discarded),
          ),
        run:
          (target, { uploads, timestamp }) =>
          (tx) => {
            const discarded = sqlApplyUploadEvent(
              tx,
              target.ctx.brainId,
              uploads.discarded,
              'discard',
              timestamp,
            );
            if (discarded.kind !== 'moved')
              throw new Error(`an upload discard sample was ${discarded.kind}, not moved`);
          },
      },
    ];
    const runs: {
      readonly step: WriteStep;
      readonly samples: Record<WriteState, WriteSample[]>;
    }[] = steps.map((step) => ({ step, samples: { withIndexes: [], withoutIndexes: [] } }));
    for (let sample = 0; sample < total; sample += 1) {
      const input: WriteInput = {
        timestamp: at + sample,
        created: {
          assetId: generateResourceId('asset'),
          name: `new-${String(sample).padStart(5, '0')}.bin`,
          file: content(`${shape.name}-write`, sample, 0, true),
        },
        replaced: {
          asset: seededAt(sample),
          next: content(`${shape.name}-write`, sample, 1, true),
        },
        erased: seededAt(total + sample),
        uploads: {
          reserved: openUpload(`reserved-${String(sample).padStart(5, '0')}.bin`, at + sample),
          discarded: openUpload(`discarded-${String(sample).padStart(5, '0')}.bin`, at + sample),
        },
      };
      const order = sample % 2 === 0 ? WRITE_STATES : WRITE_STATES.toReversed();
      for (const { step, samples } of runs)
        for (const state of order) {
          const target = targets[state];
          await step.prepare?.(target, input);
          const measured = await timedWrite(target, step.run(target, input));
          if (sample >= WRITE_WARMUP) samples[state].push(measured);
        }
    }
    return {
      brain: shape.name,
      droppedIndexes,
      warmupSamples: WRITE_WARMUP,
      samples: WRITE_SAMPLES,
      order:
        'each sample runs create, replace, erase, upload reserve, upload commit and upload discard on both copies of the seeded brain; the copy that goes first alternates per sample; every operation commits with the driver pragmas (WAL, synchronous FULL)',
      metrics: WRITE_METRICS,
      spread:
        'nearest-rank median, 25th and 75th percentiles, minimum and maximum over the samples',
      operations: runs.map(({ step, samples }) => {
        const cost = (state: WriteState): WriteCost =>
          byMetric((metric) => spread(samples[state].map((one) => one[metric])));
        const withIndexes = cost('withIndexes');
        const withoutIndexes = cost('withoutIndexes');
        return {
          operation: step.operation,
          entry: step.entry,
          withIndexes,
          withoutIndexes,
          medianDifference: byMetric((metric) =>
            round(withIndexes[metric].median - withoutIndexes[metric].median),
          ),
        };
      }),
    };
  } finally {
    for (const target of Object.values(targets)) {
      target.side.close();
      target.db.close();
    }
  }
}

const WRITE_METRIC_ORDER: readonly WriteMetric[] = [
  'statementMs',
  'writeStatementMs',
  'pagesWritten',
];

function signed(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

function describeSpread(value: Spread): string {
  return `median ${value.median} (p25 ${value.p25}, p75 ${value.p75}, min ${value.min}, max ${value.max})`;
}

function describeWriteCost(cost: WriteCostRecord): string[] {
  const lines = [
    `write cost on brain "${cost.brain}": ${cost.samples} samples per operation and state, after ${cost.warmupSamples} warm-up samples`,
    `  with indexes: the seeded brain as migrated; without indexes: a copy with ${cost.droppedIndexes.length === 0 ? 'no stored-key index to drop' : `${cost.droppedIndexes.join(' and ')} dropped`}; both copies vacuumed`,
    `  order: ${cost.order}`,
    `  spread: ${cost.spread}`,
    ...WRITE_METRIC_ORDER.map((metric) => `  ${metric}: ${cost.metrics[metric]}`),
  ];
  for (const operation of cost.operations) {
    lines.push(`  ${operation.operation} via ${operation.entry}`);
    for (const metric of WRITE_METRIC_ORDER) {
      const without = operation.withoutIndexes[metric].median;
      const difference = operation.medianDifference[metric];
      const percent =
        without === 0 ? '' : ` (${signed(Math.round((difference / without) * 1000) / 10)}%)`;
      lines.push(
        `    ${metric}: with indexes ${describeSpread(operation.withIndexes[metric])}`,
        `    ${' '.repeat(metric.length)}  without indexes ${describeSpread(operation.withoutIndexes[metric])}`,
        `    ${' '.repeat(metric.length)}  median difference ${signed(difference)}${percent}`,
      );
    }
  }
  return lines;
}

function describeDropped(record: MeasurementRecord): string {
  const dropped = record.droppedAfterMigrating ?? [];
  return dropped.length === 0 ? 'none' : dropped.join(', ');
}

function describeSeeded(brain: BrainRecord): string {
  const { assets, versions, storedObjects, uploads } = brain.seeded;
  return `${assets} assets, ${versions} asset versions, ${storedObjects} stored objects, ${uploads} uploads`;
}

function describe(record: MeasurementRecord): string {
  const lines = [
    'Stored-key lookup measurement',
    `commit ${record.commit}${record.worktreeClean ? '' : ' (worktree had uncommitted changes)'}`,
    `migrations applied: ${record.migrations.join(', ')}`,
    `indexes dropped after migrating: ${describeDropped(record)}`,
    `plans: better-sqlite3 driver, SQLite ${record.instruments.plans.sqliteVersion}`,
    `VM steps: sqlite3 shell ${record.instruments.vmSteps.shell}, SQLite ${record.instruments.vmSteps.sqliteVersion}, ".stats on" Virtual Machine Steps; each statement replayed in its rehearsed state, with plan and rows checked against the driver`,
  ];
  for (const brain of record.brains) {
    lines.push(
      '',
      `brain "${brain.brain}": ${describeSeeded(brain)}`,
      `  stored-key indexes on assets, asset_versions or uploads: ${brain.storedKeyIndexes.length === 0 ? 'none' : brain.storedKeyIndexes.join('; ')}`,
      `  keys: ${Object.entries(brain.keys)
        .map(([name, key]) => `${name} ${key}`)
        .join(', ')}`,
    );
    for (const lookup of brain.lookups) {
      lines.push(
        `  ${lookup.lookup} via ${lookup.entry}, ${lookup.keyCase} (${lookup.keyCount} ${lookup.keyCount === 1 ? 'key' : 'keys'}): ${lookup.answer}, ${lookup.vmSteps} VM steps`,
      );
      for (const statement of lookup.statements) {
        if (lookup.statements.length > 1)
          lines.push(`    statement, ${statement.vmSteps} VM steps:`);
        for (const detail of statement.plan) lines.push(`    ${detail}`);
      }
    }
  }
  if (record.writeCost !== undefined) lines.push('', ...describeWriteCost(record.writeCost));
  return `${lines.join('\n')}\n`;
}

interface Finding {
  readonly file: string;
  readonly result: readonly string[];
}

function readFinding(path: string): Finding {
  const lines = readFileSync(resolve(path), 'utf8').trimEnd().split('\n');
  const start = lines.findIndex((line) => line.startsWith('Result:'));
  if (start === -1)
    throw new Error(`${path} has no line starting "Result:" to carry into the summary`);
  return { file: path, result: lines.slice(start) };
}

function tableRows(label: string, statements: readonly { readonly plan: readonly string[] }[]) {
  return [
    `    ${label} plan:`,
    ...statements.flatMap((statement, index) =>
      statement.plan
        .filter((row) => /^(SEARCH|SCAN) (?!json_each |CONSTANT ROW)/.test(row))
        .map((row) => `      ${statements.length > 1 ? `[statement ${index + 1}] ` : ''}${row}`),
    ),
  ];
}

interface BaseRecord {
  readonly file: string;
  readonly record: MeasurementRecord;
}

function summarize(
  after: MeasurementRecord,
  bases: readonly BaseRecord[],
  finding: Finding | undefined,
): string {
  const lines = [
    'Stored-key lookup: before and after',
    ...bases.map(
      ({ file, record }) =>
        `before: ${basename(file)}, commit ${record.commit}, migrations ${record.migrations.join(', ')}, indexes dropped after migrating: ${describeDropped(record)}`,
    ),
    bases.length > 1
      ? "each lookup's before figure comes from the first before record above that measured it"
      : '',
    `after: this run, commit ${after.commit}${after.worktreeClean ? '' : ' (worktree had uncommitted changes)'}, migrations ${after.migrations.join(', ')}, indexes dropped after migrating: ${describeDropped(after)}`,
    `VM steps: sqlite3 shell ".stats on" Virtual Machine Steps, SQLite ${bases.map(({ record }) => record.instruments.vmSteps.sqliteVersion).join(' and ')} before and ${after.instruments.vmSteps.sqliteVersion} after`,
    `plans: better-sqlite3 driver, SQLite ${bases.map(({ record }) => record.instruments.plans.sqliteVersion).join(' and ')} before and ${after.instruments.plans.sqliteVersion} after; each plan lists only its EXPLAIN QUERY PLAN rows that SEARCH or SCAN a table`,
  ].filter((line) => line !== '');
  const remaining: string[] = [];
  for (const brain of after.brains) {
    const befores = bases.flatMap(({ file, record }) => {
      const found = record.brains.find((one) => one.brain === brain.brain);
      return found === undefined ? [] : [{ file, brain: found }];
    });
    const first = befores[0]?.brain;
    lines.push(
      '',
      `brain "${brain.brain}": before ${first === undefined ? 'not measured' : describeSeeded(first)}; after ${describeSeeded(brain)}`,
    );
    for (const lookup of brain.lookups) {
      const name = `${lookup.lookup} via ${lookup.entry}, ${lookup.keyCase}`;
      const source = befores.flatMap(({ file, brain: before }) => {
        const prior = before.lookups.find(
          (one) =>
            one.lookup === lookup.lookup &&
            one.entry === lookup.entry &&
            one.keyCase === lookup.keyCase,
        );
        return prior === undefined ? [] : [{ file, prior }];
      })[0];
      lines.push(`  ${name}`);
      if (source === undefined) {
        lines.push(
          `    VM steps: after ${lookup.vmSteps}; no before record has such a lookup`,
          `    answer: after ${lookup.answer}`,
          ...tableRows('after', lookup.statements),
        );
        remaining.push(
          `  brain "${brain.brain}", ${name}: ${lookup.vmSteps} VM steps after, no before figure`,
        );
        continue;
      }
      const { file, prior } = source;
      const fell = lookup.vmSteps < prior.vmSteps;
      lines.push(
        `    VM steps: ${prior.vmSteps} -> ${lookup.vmSteps} (${fell ? 'fell' : 'did not fall'}; before from ${basename(file)})`,
        `    answer: ${prior.answer} -> ${lookup.answer}`,
        ...tableRows('before', prior.statements),
        ...tableRows('after', lookup.statements),
      );
      if (!fell)
        remaining.push(
          `  brain "${brain.brain}", ${name}: ${prior.vmSteps} -> ${lookup.vmSteps} VM steps`,
        );
    }
  }
  lines.push(
    '',
    'Lookups whose VM steps did not fall, or that no before record has:',
    ...(remaining.length === 0 ? ['  none'] : remaining),
  );
  if (finding !== undefined)
    lines.push(`  their plans and cause are recorded in ${basename(finding.file)}`);
  if (after.writeCost !== undefined) lines.push('', ...describeWriteCost(after.writeCost));
  if (finding !== undefined)
    lines.push(
      '',
      `Finding carried from ${basename(finding.file)}:`,
      ...finding.result.map((line) => `  ${line}`),
    );
  return `${lines.join('\n')}\n`;
}

if (values.summary !== undefined && values.base === undefined)
  throw new Error('--summary needs --base <record.json> to compare this run with');
const comparison =
  values.summary === undefined || values.base === undefined
    ? undefined
    : {
        summary: values.summary,
        bases: values.base.map((file) => ({
          file,
          record: JSON.parse(readFileSync(resolve(file), 'utf8')) as MeasurementRecord,
        })),
        finding: values.finding === undefined ? undefined : readFinding(values.finding),
      };

const dir = mkdtempSync(join(tmpdir(), 'stored-key-lookup-'));
try {
  const init = join(dir, 'empty.sqliterc');
  writeFileSync(init, '');
  const shell = openShell(values.sqlite3, init);
  const commit = git(['rev-parse', 'HEAD']);
  const worktreeClean = git(['status', '--porcelain']) === '';
  const measured = [];
  let writeCost: WriteCostRecord | undefined;
  for (const shape of BRAINS) {
    const brain = await measureBrain(shell, dir, shape);
    measured.push(brain);
    if (shape.name === WRITE_COST_BRAIN) writeCost = await measureWriteCost(dir, shape, brain);
  }
  const first = measured[0];
  if (first === undefined) throw new Error('no brain was measured');
  if (writeCost === undefined) throw new Error(`no brain named "${WRITE_COST_BRAIN}" was measured`);
  const record: MeasurementRecord = {
    commit,
    worktreeClean,
    ranAt: new Date().toISOString(),
    migrations: first.migrations,
    droppedAfterMigrating: DROPPED_AFTER_MIGRATING,
    instruments: {
      plans: { driver: 'better-sqlite3', sqliteVersion: first.driverVersion },
      vmSteps: {
        shell: shell.path,
        sqliteVersion: shell.version,
        counter: '.stats on: Virtual Machine Steps',
      },
    },
    brains: measured.map((brain) => brain.record),
    writeCost,
  };
  process.stdout.write(describe(record));
  if (values.out !== undefined)
    writeFileSync(resolve(values.out), `${JSON.stringify(record, null, 2)}\n`);
  if (comparison !== undefined)
    writeFileSync(
      resolve(comparison.summary),
      summarize(record, comparison.bases, comparison.finding),
    );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
