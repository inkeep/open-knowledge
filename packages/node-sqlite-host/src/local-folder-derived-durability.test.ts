import { copyFileSync, existsSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { SESSION_ID_HEADER } from '@inkeep/openknowledge-core/public-api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { getLogger } from '@inkeep/openknowledge-server';
import {
  type BrainTransaction,
  type BrainTransactionOptions,
  DERIVED_WRITE_ENTITIES,
} from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { linkTablesReadiness } from '@inkeep/openknowledge-sqlite-storage/link-tables/readiness';
import type { NodeBrainDb } from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { asCli } from './connection-type.test-helper.ts';
import { type LocalFolderBrain, startLocalFolderBrain } from './local-folder.ts';
import { documentAt, writeDocumentAt } from './write-document.test-helper.ts';

const FULL = 2;
const NORMAL = 1;
const DRAINED = { timeout: 60_000, interval: 50 };
const derivedEntities: ReadonlySet<string> = new Set(DERIVED_WRITE_ENTITIES);
const WRITE_TARGET =
  /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|DELETE\s+FROM|UPDATE(?:\s+OR\s+\w+)?)\s+[`"[]?(\w+)/gi;
const SEARCH_INITIALIZED = /^UPDATE brains SET search_initialized=1 WHERE search_initialized<>1$/;
const DERIVED_TABLES: ReadonlySet<string> = new Set([
  'doc_md_heads',
  'doc_md_chunks',
  'lg_doc',
  'lg_edge',
  'lg_ext',
  'lg_dep',
  'lg_tag',
  'lg_mirror_wait',
  'lg_backfill_retry',
  'link_resolve_queue',
  'search_documents',
  'search_jobs',
  'brains.search_initialized',
]);

interface Commit {
  readonly level: number | undefined;
  readonly derived: boolean;
  readonly entities: ReadonlySet<string>;
  readonly tables: ReadonlySet<string>;
}

function writtenTables(text: string): string[] {
  if (SEARCH_INITIALIZED.test(text.trim())) return ['brains.search_initialized'];
  return [...text.matchAll(WRITE_TARGET)]
    .map((match) => match[1]?.toLowerCase())
    .filter((table): table is string => table !== undefined && table !== 'set');
}

let root: string;
let folder: string;
const open: LocalFolderBrain[] = [];

async function makeFolder(dir: string): Promise<void> {
  await mkdir(join(dir, '.openknowledge'), { recursive: true });
  await mkdir(join(dir, 'notes'), { recursive: true });
  await writeFile(join(dir, '.openknowledge', 'config.yml'), '');
  await writeFile(join(dir, 'notes', 'INDEX.md'), '# Notes\n');
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-derived-durability-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(root, 'folder');
  await makeFolder(folder);
});

afterEach(async () => {
  try {
    for (const brain of open.splice(0).reverse()) await brain.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function seedPages(count: number, dir = folder): Promise<void> {
  for (let i = 0; i < count; i++)
    await writeFile(
      join(dir, 'notes', `page-${i}.md`),
      `# Page ${i}\n\nThe word marker${i} is here. See [[notes/page-${(i + 1) % count}]].\n`,
    );
}

async function startFolder(options: {
  readonly serving: Promise<void>;
  readonly writeAdviceWarmMs?: number;
  readonly contentDir?: string;
}): Promise<LocalFolderBrain> {
  const brain = await startLocalFolderBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    ...options,
  });
  open.push(brain);
  await brain.settleStoreWrites();
  return brain;
}

function recordCommits(db: NodeBrainDb): Commit[] {
  const commits: Commit[] = [];
  const transaction = db.transaction.bind(db);
  db.transaction = ((fn: (tx: BrainTransaction) => unknown, options?: BrainTransactionOptions) =>
    transaction((tx) => {
      const entities = new Set<string>();
      const tables = new Set<string>();
      commits.push({
        level: tx.query<{ synchronous: number }>('PRAGMA synchronous').rows[0]?.synchronous,
        derived: options?.durability === 'derived',
        entities,
        tables,
      });
      return fn({
        query: (text, params) => {
          for (const table of writtenTables(text)) tables.add(table);
          return tx.query(text, params);
        },
        nested: (body) => tx.nested(body),
        wrote(entity) {
          entities.add(entity);
          tx.wrote(entity);
        },
      } as BrainTransaction) as never;
    }, options)) as NodeBrainDb['transaction'];
  return commits;
}

const BRAIN_URL = 'http://127.0.0.1/v1/brains/local';
const WRITE_HEADERS = {
  'content-type': 'application/json',
  [SESSION_ID_HEADER]: 'durability',
};

function writeInit(brain: LocalFolderBrain) {
  return {
    headers: WRITE_HEADERS,
    send: (url: string, init: RequestInit) => brain.fetch(new Request(url, asCli(init))),
  };
}

async function agentWrite(brain: LocalFolderBrain, documentPath: string, content: string) {
  const response = await writeDocumentAt(
    BRAIN_URL,
    `${documentPath}.md`,
    { content, mode: 'replace' },
    writeInit(brain),
  );
  expect(response.status, await response.clone().text()).toBe(200);
}

async function heldAgentWrite(brain: LocalFolderBrain, documentPath: string) {
  const document = await documentAt(BRAIN_URL, `${documentPath}.md`, writeInit(brain));
  if (!document.found)
    throw new Error(`${documentPath} has no document: ${document.refusal.status}`);
  const writeUrl = `${BRAIN_URL}/documents/${encodeURIComponent(document.id)}/content/write`;
  const body = new TransformStream<Uint8Array, Uint8Array>();
  const streamed: RequestInit & { readonly duplex: 'half' } = {
    method: 'POST',
    headers: WRITE_HEADERS,
    body: body.readable,
    duplex: 'half',
  };
  let settled = false;
  const response = brain.fetch(new Request(writeUrl, asCli(streamed))).finally(() => {
    settled = true;
  });
  return {
    settled: () => settled,
    async end() {
      const writer = body.writable.getWriter();
      await writer.write(
        new TextEncoder().encode(
          JSON.stringify({
            content: `# ${documentPath}\n\nHeld in flight.\n`,
            mode: 'replace',
          }),
        ),
      );
      await writer.close();
      const ended = await response;
      expect(ended.status, await ended.clone().text()).toBe(200);
    },
  };
}

async function drained(brain: LocalFolderBrain, stillWritten: readonly DocumentPath[] = []) {
  const { db } = brain.localBrain.project;
  const writtenIds = stillWritten.map((path) =>
    String(brain.localBrain.storage.docRegistry.idForPath(path)),
  );
  await vi.waitFor(async () => {
    expect(await db.transaction((tx) => linkTablesReadiness(tx, db.now()))).toEqual({
      kind: 'ready',
    });
    const { rows } = await db.query<{ doc_id: string }>('SELECT doc_id FROM search_jobs');
    expect(rows.filter((row) => !writtenIds.includes(row.doc_id))).toEqual([]);
  }, DRAINED);
}

interface Read {
  readonly backlinks: unknown;
  readonly search: { readonly paths: readonly string[] };
}

async function readsOf(brain: LocalFolderBrain, count: number): Promise<Read[]> {
  const reads: Read[] = [];
  for (let i = 0; i < count; i++) {
    const backlinks = await brain.fetch(
      new Request(`http://127.0.0.1/v1/brains/local/links/backlinks?path=notes/page-${i}.md`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(backlinks.status, await backlinks.clone().text()).toBe(200);
    const search = await brain.fetch(
      new Request('http://127.0.0.1/v1/brains/local/search', {
        method: 'QUERY',
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        body: JSON.stringify({ query: `marker${i}` }),
      }),
    );
    expect(search.status, await search.clone().text()).toBe(200);
    const found = (await search.json()) as { items: { path: string }[] };
    reads.push({
      backlinks: await backlinks.json(),
      search: { paths: found.items.map((result) => result.path) },
    });
  }
  return reads;
}

test('with the background held, every transaction an agent write runs commits at FULL, its link warm included', async () => {
  await seedPages(8);
  const brain = await startFolder({
    serving: new Promise<void>(() => {}),
    writeAdviceWarmMs: 1_000,
  });
  const commits = recordCommits(brain.localBrain.project.db);

  for (const i of [0, 1, 2])
    await agentWrite(
      brain,
      `notes/page-${i}`,
      `# Page ${i}\n\nWritten while the import mirrors.\n`,
    );

  expect(commits.filter((commit) => commit.entities.has('document-log')).length).toBeGreaterThan(0);
  expect(commits.filter((commit) => commit.entities.has('document-head')).length).toBeGreaterThan(
    0,
  );
  expect(commits.filter((commit) => commit.level !== FULL || commit.derived)).toEqual([]);
}, 60_000);

test('during the drain, user content commits at FULL and a NORMAL commit writes only derived tables', async () => {
  await seedPages(40);
  const serving = Promise.withResolvers<void>();
  const brain = await startFolder({ serving: serving.promise });
  const commits = recordCommits(brain.localBrain.project.db);

  serving.resolve();
  for (const i of [0, 1, 2])
    await agentWrite(brain, `notes/page-${i}`, `# Page ${i}\n\nRewritten during the drain.\n`);
  await drained(brain);

  const content = commits.filter((commit) =>
    [...commit.entities].some((entity) => !derivedEntities.has(entity)),
  );
  expect(content.length).toBeGreaterThan(0);
  expect(content.filter((commit) => commit.level !== FULL)).toEqual([]);
  const relaxed = commits.filter((commit) => commit.level === NORMAL);
  expect(relaxed.length).toBeGreaterThan(0);
  expect(relaxed.filter((commit) => !commit.derived)).toEqual([]);
  const relaxedTables = relaxed.flatMap((commit) => [...commit.tables]);
  expect(relaxedTables).toContain('doc_md_heads');
  expect(relaxedTables.filter((table) => !DERIVED_TABLES.has(table))).toEqual([]);
  expect(
    (await brain.localBrain.project.db.query('SELECT count(*) AS n FROM brain_feed')).rows,
  ).toEqual([{ n: 0 }]);
}, 90_000);

test('a brain whose newest derived commits are missing boots to the same backlinks and search results', async () => {
  const count = 30;
  await seedPages(count);
  const serving = Promise.withResolvers<void>();
  const first = await startFolder({ serving: serving.promise });
  const { db } = first.localBrain.project;
  const snapshot = join(root, 'snapshot');
  await mkdir(snapshot);
  const after = { derived: 0, other: 0 };
  let heads = 0;
  let taken = false;
  const stop = db.onWrites((written) => {
    const onlyDerived = [...written].every((entity) => derivedEntities.has(entity));
    if (taken) {
      after[onlyDerived ? 'derived' : 'other'] += 1;
      return;
    }
    if (!onlyDerived || !written.has('document-head') || ++heads < 3) return;
    for (const suffix of ['', '-wal'])
      if (existsSync(`${db.file}${suffix}`))
        copyFileSync(`${db.file}${suffix}`, join(snapshot, `project.sqlite${suffix}`));
    taken = true;
  });

  serving.resolve();
  await drained(first);
  stop();
  expect(taken).toBe(true);
  expect(after).toEqual({ derived: expect.any(Number), other: 0 });
  expect(after.derived).toBeGreaterThan(0);
  const finished = await readsOf(first, count);

  const probe = join(root, 'probe.sqlite');
  for (const suffix of ['', '-wal'])
    if (existsSync(join(snapshot, `project.sqlite${suffix}`)))
      copyFileSync(join(snapshot, `project.sqlite${suffix}`), `${probe}${suffix}`);
  const probed = new DatabaseSync(probe);
  const mirrored = (probed.prepare('SELECT count(*) AS n FROM doc_md_heads').get() as { n: number })
    .n;
  const queued = (probed.prepare('SELECT count(*) AS n FROM search_jobs').get() as { n: number }).n;
  probed.close();
  expect(mirrored).toBeLessThan(count);
  expect(queued).toBeGreaterThan(0);
  finished.forEach((read, i) => {
    expect(JSON.stringify(read)).toContain(`page-${(i + count - 1) % count}`);
    expect(JSON.stringify(read.search.paths)).toContain(`page-${i}`);
  });

  const databaseFile = db.file;
  await first.close();
  open.splice(open.indexOf(first), 1);
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${databaseFile}${suffix}`, { force: true });
  for (const suffix of ['', '-wal'])
    if (existsSync(join(snapshot, `project.sqlite${suffix}`)))
      copyFileSync(join(snapshot, `project.sqlite${suffix}`), `${databaseFile}${suffix}`);

  const reopened = await startFolder({ serving: Promise.resolve() });
  await drained(reopened);
  expect(await readsOf(reopened, count)).toEqual(finished);
}, 120_000);

const WAITED_FOR_WRITES = 'background work waited for agent writes';

interface WaitedForWrites {
  readonly waits: number;
  readonly waitsEndedByBudget: number;
  readonly yieldedMs: number;
}

interface TimedDrain {
  readonly drainMs: number;
  readonly waited: WaitedForWrites | undefined;
  readonly sweepWaitedMs: number;
  readonly searchWaitedMs: number;
}

const waitedForWritesMs = (calls: readonly unknown[][], messages: readonly string[]): number =>
  calls
    .filter((call) => messages.includes(call[1] as string))
    .reduce(
      (total, call) => total + (call[0] as { waitedForWritesMs: number }).waitedForWritesMs,
      0,
    );

async function timedDrain(contentDir: string, heldWrites: number): Promise<TimedDrain> {
  const info = vi.spyOn(getLogger('local-folder-host'), 'info');
  const sweepInfo = vi.spyOn(getLogger('sqlite-storage:head-mirror-sweep'), 'info');
  const searchInfo = vi.spyOn(getLogger('sqlite-storage:search-projection'), 'info');
  await makeFolder(contentDir);
  await seedPages(400, contentDir);
  const serving = Promise.withResolvers<void>();
  const brain = await startFolder({ serving: serving.promise, contentDir });
  const held = await Promise.all(
    Array.from({ length: heldWrites }, (_, i) => heldAgentWrite(brain, `notes/page-${i}`)),
  );
  const started = performance.now();
  serving.resolve();
  await drained(brain);
  const drainMs = performance.now() - started;
  expect(held.filter((write) => write.settled())).toEqual([]);
  for (const write of held) await write.end();
  try {
    await brain.close();
    open.splice(open.indexOf(brain), 1);
    const logged = info.mock.calls.filter((call) => call[1] === WAITED_FOR_WRITES);
    expect(logged).toHaveLength(1);
    expect(
      sweepInfo.mock.calls.filter((call) => call[1] === 'head mirror sweep complete'),
    ).toHaveLength(1);
    return {
      drainMs,
      waited: logged[0]?.[0] as WaitedForWrites | undefined,
      sweepWaitedMs: waitedForWritesMs(sweepInfo.mock.calls, ['head mirror sweep complete']),
      searchWaitedMs: waitedForWritesMs(searchInfo.mock.calls, [
        'head mirror lane finished',
        'search projection batch finished',
      ]),
    };
  } finally {
    info.mockRestore();
    sweepInfo.mockRestore();
    searchInfo.mockRestore();
  }
}

test('agent requests in flight for the whole drain make the sweep and the search lanes wait, and the drain still finishes within four times its unloaded time', async () => {
  const unloaded = await timedDrain(join(root, 'unloaded'), 0);
  const loaded = await timedDrain(join(root, 'loaded'), 3);

  expect(unloaded).toMatchObject({
    waited: { waits: 0, waitsEndedByBudget: 0, yieldedMs: 0 },
    sweepWaitedMs: 0,
    searchWaitedMs: 0,
  });
  expect(loaded.waited?.waitsEndedByBudget).toBeGreaterThan(0);
  expect(loaded.sweepWaitedMs).toBeGreaterThan(0);
  expect(loaded.searchWaitedMs).toBeGreaterThan(0);
  expect(loaded.drainMs).toBeLessThan(4 * unloaded.drainMs);
}, 120_000);
