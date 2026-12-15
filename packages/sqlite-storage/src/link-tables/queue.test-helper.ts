import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { type DocId, setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from '../brain-storage.ts';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import { applyMigrationBundle } from '../db/migration-bundle.ts';
import { migrations } from '../db/migrations.generated.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { UpdateAppender } from '../persistence/append.ts';
import { HeadMirrorProjection } from '../search-projection.ts';
import { LINK_RESOLUTION_QUEUED_SQL, type LinkResolveStep, runLinkResolveQueue } from './queue.ts';

interface QueueFixture {
  clock: number;
  readonly db: NodeBrainDb;
  readonly storage: BrainStorageBundle;
  batchLogs: Array<Record<string, unknown>>;
  warnLogs: Array<Record<string, unknown>>;
}

interface OpenStore {
  readonly db: NodeBrainDb;
  readonly storage: BrainStorageBundle;
}

let store: OpenStore | undefined;

function opened(): OpenStore {
  if (store === undefined) throw new Error('the link queue fixture is not open');
  return store;
}

export const fx: QueueFixture = {
  clock: 0,
  batchLogs: [],
  warnLogs: [],
  get db() {
    return opened().db;
  },
  get storage() {
    return opened().storage;
  },
};

let dir: string;
let file: string;
let brainId: string;
let releaseLease: () => Promise<void>;
let trashLifetimeMs: number | undefined;

export async function open(wrap: (inner: BrainDb) => BrainDb = (inner) => inner): Promise<void> {
  const db = openNodeSqliteDb(file, { now: () => fx.clock });
  await applyMigrationBundle(db, migrations);
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db: wrap(db),
    brainId,
    holderId: randomUUID(),
    persistedSearch: true,
    heartbeatIntervalMs: false,
    headMirrorTrailingMs: 1,
    ...(trashLifetimeMs === undefined ? {} : { trashLifetimeMs }),
  });
  store = { db, storage };
  const lease = await storage.lease.acquire();
  releaseLease = () => lease.release();
}

export async function close(): Promise<void> {
  const { db, storage } = opened();
  await storage.collaborationPersistence.drain?.(5000);
  await releaseLease();
  db.close();
  store = undefined;
}

export function useQueueFixture(options: { readonly trashLifetimeMs?: number } = {}): void {
  beforeEach(async ({ onTestFinished }) => {
    trashLifetimeMs = options.trashLifetimeMs;
    fx.clock = 1_800_000_000_000;
    fx.batchLogs = [];
    fx.warnLogs = [];
    const quiet = () => {};
    const runtimeLoggers = setRuntimeLoggerFactory((name) => ({
      error: quiet,
      debug: quiet,
      warn: (data, message) => {
        if (name === 'sqlite-storage:link-resolve-queue')
          fx.warnLogs.push({ message, ...(data as Record<string, unknown>) });
      },
      info: (data, message) => {
        if (name === 'sqlite-storage:link-resolve-queue')
          fx.batchLogs.push({ message, ...(data as Record<string, unknown>) });
      },
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(runtimeLoggers);
    });
    dir = mkdtempSync(join(tmpdir(), 'link-queue-'));
    file = join(dir, 'project.sqlite');
    brainId = randomUUID();
    await open();
  });

  afterEach(async () => {
    await close();
    rmSync(dir, { recursive: true, force: true });
  });
}

export async function seedHub(): Promise<void> {
  for (let index = 0; index < 300; index++)
    await createPage(
      storedDocumentPath(`refs/r-${String(index).padStart(3, '0')}.md`),
      `# Ref\n\n[[hub]]\n`,
    );
  await mirrorAll();
  await createPage(storedDocumentPath('hub.md'), '# Hub\n');
}

export const attribution = { actor: 'agent-links', session: 'link-queue-test', summary: undefined };

export const HOLD_FROM = 1_000_000;

export async function createPage(name: DocumentPath, text: string): Promise<DocId> {
  const source = new Y.Doc();
  source.getText('source').insert(0, text);
  const created = await fx.storage.docRegistry.createSeeded(
    name,
    attribution,
    Y.encodeStateAsUpdate(source),
  );
  source.destroy();
  if (!created.ok) throw new Error(`creating ${name} failed: ${JSON.stringify(created)}`);
  return created.id;
}

export async function editPage(docId: DocId, text: string): Promise<void> {
  const appender = new UpdateAppender({
    db: fx.db,
    fence: { assertFenceTokenSync: () => undefined },
  });
  try {
    const source = new Y.Doc();
    source.getText('source').insert(0, text);
    const epoch = (
      await fx.db.query<{ current_epoch: string }>(
        'SELECT current_epoch FROM docs WHERE doc_id = ?',
        [docId],
      )
    ).rows[0]?.current_epoch;
    if (epoch === undefined) throw new Error(`no epoch for ${docId}`);
    await appender.append(
      {
        epoch,
        bytes: Y.encodeStateAsUpdate(source),
        metadata: {
          actor: 'agent-links',
          session: 'link-queue-test',
          onBehalfOf: 'principal',
          workspace: brainId,
          doc: docId,
          timestamp: fx.clock,
          summary: 'Edit file',
        },
      },
      'fail-fast',
    );
    source.destroy();
  } finally {
    appender.destroy();
  }
}

export async function uploadFile(path: string): Promise<void> {
  const slash = path.lastIndexOf('/');
  const filename = path.slice(slash + 1);
  const created = await fx.storage.docRegistry.createAsset({
    folder: slash === -1 ? '' : path.slice(0, slash),
    filename,
    ext: filename.includes('.') ? filename.slice(filename.lastIndexOf('.')) : '',
    sha256: 'ab'.repeat(32),
    byteLength: 1,
    contentType: 'text/plain',
    uploadedBy: 'link-queue',
    uploadedVia: 'link-queue',
    now: new Date(fx.clock),
  });
  if (!created.ok) throw new Error(`uploading ${path} failed: ${created.reason}`);
}

export async function mirror(): Promise<void> {
  fx.clock += 60_000;
  await new HeadMirrorProjection(fx.db).alarm();
}

export async function rows<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
  return (await fx.db.query<T>(sql, params)).rows;
}

export async function holdInlineDrain(): Promise<void> {
  await fx.db.transaction((tx) => {
    for (let index = 0; index <= 250; index++)
      tx.query('INSERT INTO link_resolve_queue (source_id, enqueued_at) VALUES (?, 0)', [
        HOLD_FROM + index,
      ]);
  });
}

export async function queued(): Promise<string[]> {
  return (
    await rows<{ name: string }>(
      'SELECT d.name FROM link_resolve_queue q JOIN lg_doc d ON d.id = q.source_id ORDER BY d.name',
    )
  ).map((row) => row.name);
}

export async function drain(): Promise<LinkResolveStep[]> {
  const steps: LinkResolveStep[] = [];
  for (let pass = 0; pass < 100; pass++) {
    const result = await runLinkResolveQueue(fx.db, { budgetMs: Number.POSITIVE_INFINITY });
    steps.push(...result.steps);
    if (result.settled) return steps;
  }
  throw new Error('the queue did not drain');
}

export async function edges(
  source: string,
): Promise<Array<{ target: string; resolved: string | null }>> {
  return rows(
    `SELECT e.target, t.name AS resolved FROM lg_edge e
       JOIN lg_doc s ON s.id = e.source_id LEFT JOIN lg_doc t ON t.id = e.target_id
      WHERE s.name = ? ORDER BY e.target`,
    [source],
  );
}

export async function seed(): Promise<void> {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(
    storedDocumentPath('notes/guide.md'),
    [
      '# Guide',
      '',
      'See [[notes/target]] and [[ghost]].',
      '',
      'The [build file](../tools/Makefile), [its copy](../tools/Makefile%20copy) and the [[area]] hub.',
      '',
    ].join('\n'),
  );
  await createPage(storedDocumentPath('other/linker.md'), '# Linker\n\nBasename [[target]].\n');
  await createPage(storedDocumentPath('other/plain.md'), '# Plain\n');
  await mirror();
}

export function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('an earlier change did not return its tombstone');
  return value;
}

export async function mirrorAll(): Promise<void> {
  const projection = new HeadMirrorProjection(fx.db);
  for (let pass = 0; pass < 500; pass++) {
    await fx.db.query('UPDATE search_jobs SET available_at = 0');
    await projection.alarm();
    if ((await fx.db.query('SELECT doc_id FROM search_jobs LIMIT 1')).rowCount === 0) return;
  }
  throw new Error('the mirror lane did not drain');
}

export async function queueState(): Promise<{ queued: number; pendingKeys: number | null }> {
  const [queue] = await rows<{ queued: number }>(
    'SELECT count(*) AS queued FROM link_resolve_queue',
  );
  const [marker] = await rows<{ keys: number }>(
    "SELECT sum(json_array_length(items)) AS keys FROM link_resolve_pending WHERE kind = 'keys'",
  );
  return { queued: queue?.queued ?? 0, pendingKeys: marker?.keys ?? null };
}

export async function pending(): Promise<boolean> {
  const [row] = await rows<{ refusing: number }>(
    `SELECT ${LINK_RESOLUTION_QUEUED_SQL} AS refusing`,
  );
  return row?.refusing === 1;
}

export async function waiting(): Promise<{ pending: boolean; wait: string | null }> {
  const refusing = await pending();
  return { pending: refusing, wait: refusing ? 'resolve-queue' : null };
}

export async function seedBigFolder(pages: number): Promise<void> {
  for (let index = 0; index < pages; index++)
    await createPage(
      storedDocumentPath(`big/p-${String(index).padStart(3, '0')}.md`),
      `# Page ${index}\n\nNext [[big/p-${String((index + 1) % pages).padStart(3, '0')}]].\n`,
    );
  await createPage(
    storedDocumentPath('outside/watcher.md'),
    '# Watcher\n\nBasename [[p-399]] and path [[big/p-398]].\n',
  );
  await mirrorAll();
}

export function abortingDb(inner: BrainDb): BrainDb {
  return new Proxy(inner, {
    get(target, property, receiver) {
      if (property !== 'transaction') return Reflect.get(target, property, receiver);
      return (fn: Parameters<BrainDb['transaction']>[0], options?: object) =>
        target.transaction((tx) => {
          fn(tx);
          throw new Error('aborted mid-batch');
        }, options);
    },
  });
}

export function failingEdgeWrites(inner: BrainDb, fault: () => Error): BrainDb {
  return failingStatements(inner, /^\s*(INSERT INTO|UPDATE|DELETE FROM) lg_edge\b/, fault);
}

export function failingStatements(inner: BrainDb, statement: RegExp, fault: () => Error): BrainDb {
  const failing = (tx: BrainTransaction): BrainTransaction =>
    new Proxy(tx, {
      get(target, property, receiver) {
        if (property !== 'query') return Reflect.get(target, property, receiver);
        return (text: string, params?: readonly unknown[]) => {
          if (statement.test(text)) throw fault();
          return target.query(text, params);
        };
      },
    });
  return new Proxy(inner, {
    get(target, property, receiver) {
      if (property !== 'transaction') return Reflect.get(target, property, receiver);
      return (fn: Parameters<BrainDb['transaction']>[0], options?: object) =>
        target.transaction((tx) => fn(failing(tx)), options);
    },
  });
}

export function diskFull(): Error {
  return Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
}

export function opaqueRuntimeError(): Error {
  return new Error('internal error; reference = 0123456789abcdef');
}

export function steppedClock(): { advance(ms: number): void } {
  let now = 0;
  const spy = vi.spyOn(performance, 'now').mockImplementation(() => now);
  onTestFinished(() => spy.mockRestore());
  return {
    advance(ms) {
      now += ms;
    },
  };
}
