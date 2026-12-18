import { randomUUID } from 'node:crypto';
import type { SearchSuccess } from '@inkeep/openknowledge-core';
import {
  type DocId,
  parseDocId,
  setRuntimeLoggerFactory,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import type { BrainDb, BrainTransaction } from './db/contract.ts';
import { applyLocalBrainMigrations } from './db/migrate.ts';
import { migrations } from './db/migrations.generated.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './db/open.ts';
import { UpdateAppender } from './persistence/append.ts';
import * as payloads from './persistence/payloads.ts';
import { readMarkdownChunks } from './persistence/payloads.ts';
import {
  createTestRebuildGuard,
  withTestRebuildGuard,
} from './persistence/rebuild-guard.test-helper.ts';
import { SEARCH_JOB_MAX_ATTEMPTS } from './registry/search-jobs/search-job-statements.ts';
import { HeadMirrorProjection, SearchProjection } from './search-projection.ts';

const EPOCH = 'epoch-1';
const BRAIN = randomUUID();
const FOLDER = randomUUID();

let clock: number;
let db: NodeBrainDb;
let appender: UpdateAppender;
let warnings: Array<{ message: string; data: unknown }>;
let infos: Array<{ message: string; data: unknown }>;
const sources = new Map<DocId, Y.Doc>();

interface JobRow {
  available_at: number;
  attempts: number;
  generation: string;
}

beforeEach(async ({ onTestFinished }) => {
  clock = 1_800_000_000_000;
  warnings = [];
  infos = [];
  const quiet = () => {};
  const runtimeLoggers = setRuntimeLoggerFactory((name) => ({
    error: quiet,
    info: (data, message) => {
      if (name === 'sqlite-storage:search-projection') infos.push({ message, data });
    },
    debug: quiet,
    warn: (data, message) => {
      if (name === 'sqlite-storage:search-projection') warnings.push({ message, data });
    },
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
  db = openNodeSqliteDb(':memory:', { now: () => clock });
  await applyLocalBrainMigrations(db);
  appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [BRAIN, 'Project']);
  await db.query('INSERT INTO folders (folder_id, brain_id, name) VALUES (?, ?, ?)', [
    FOLDER,
    BRAIN,
    'notes',
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
  appender.destroy();
  for (const source of sources.values()) source.destroy();
  sources.clear();
  db.close();
});

function body(prefix: string, words: number, needle = ''): string {
  return Array.from(
    { length: words },
    (_, index) => `${prefix}${index.toString(36)} value${(index * 7919).toString(36)}`,
  )
    .concat(needle)
    .join(' ');
}

async function write(doc: DocId, text: string): Promise<void> {
  let source = sources.get(doc);
  if (!source) {
    source = new Y.Doc();
    sources.set(doc, source);
  }
  const before = Y.encodeStateVector(source);
  const content = source.getText('source');
  source.transact(() => {
    content.delete(0, content.length);
    content.insert(0, text);
  });
  await appender.append(
    {
      epoch: EPOCH,
      bytes: Y.encodeStateAsUpdate(source, before),
      metadata: {
        actor: 'agent-exec',
        session: 'writer',
        onBehalfOf: 'principal',
        workspace: BRAIN,
        doc,
        timestamp: clock,
        summary: 'Edit file',
      },
    },
    'fail-fast',
  );
}

async function createDoc(name: string, text: string): Promise<DocId> {
  const doc = parseDocId(randomUUID());
  await db.query(
    'INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, current_epoch) VALUES (?, ?, ?, ?, ?)',
    [doc, BRAIN, FOLDER, `${name}.md`, EPOCH],
  );
  await write(doc, text);
  return doc;
}

async function nextAvailableAt(): Promise<number> {
  const next = (
    await db.query<{ at: number | null }>('SELECT MIN(available_at) AS at FROM search_jobs')
  ).rows[0]?.at;
  if (next == null) throw new Error('no search job is scheduled');
  return next;
}

async function runDueJobs(projection = new SearchProjection(db, BRAIN)): Promise<void> {
  clock = Math.max(clock, await nextAvailableAt());
  await projection.alarm();
}

async function job(doc: string): Promise<JobRow | undefined> {
  return (
    await db.query<JobRow>(
      'SELECT available_at, attempts, generation FROM search_jobs WHERE doc_id=?',
      [doc],
    )
  ).rows[0];
}

function search(query: string): Promise<SearchSuccess> {
  return new SearchProjection(db, BRAIN).buildSearchResponse({
    query,
    intent: 'full_text',
    ranking: undefined,
    scopes: undefined,
    limit: 20,
  });
}

async function claimThenReset(): Promise<{ ran: () => boolean; settled: Promise<void> }> {
  let ran = false;
  const { promise: claimed, resolve: committed } = Promise.withResolvers<void>();
  const resetting = new Proxy<BrainDb>(db, {
    get(target, key) {
      if (key === 'query')
        return () => {
          ran = true;
          return new Promise(() => {});
        };
      if (key === 'transaction')
        return async (...args: Parameters<BrainDb['transaction']>) => {
          const result = await target.transaction(...args);
          committed();
          return result;
        };
      return Reflect.get(target, key, target);
    },
  });
  const settled = new SearchProjection(resetting, BRAIN).alarm();
  await claimed;
  return { ran: () => ran, settled };
}

test('the head mirror projection drains writes into Markdown and links without writing titles', async () => {
  const text = '# Plan\n\nSee [[Target]] for the firstneedle.\n';
  const doc = await createDoc('Plan', text);
  clock = await nextAvailableAt();
  await new HeadMirrorProjection(db).alarm();

  const head = await db.transaction((tx) => readMarkdownChunks(tx, doc));
  expect(head?.chunks.map((chunk) => chunk.mdText).join('')).toBe(text);
  expect((await db.query('SELECT links FROM lg_doc WHERE doc_id=?', [doc])).rows).toEqual([
    { links: '[[0,"Target",null]]' },
  ]);
  expect(await job(doc)).toBeUndefined();
  expect((await db.query('SELECT * FROM search_documents')).rows).toEqual([]);
  expect((await db.query('SELECT search_initialized FROM brains')).rows).toEqual([
    { search_initialized: 0 },
  ]);
});

test('the head mirror projection refreshes an edited head without touching its old title row', async () => {
  const doc = await createDoc('Plan', '# Original\n\nfirstneedle');
  await runDueJobs();
  const document = (await db.query('SELECT * FROM search_documents WHERE doc_id=?', [doc])).rows;

  const text = '# Changed\n\nsecondneedle';
  await write(doc, text);
  clock = await nextAvailableAt();
  await new HeadMirrorProjection(db).alarm();

  const head = await db.transaction((tx) => readMarkdownChunks(tx, doc));
  expect(head?.chunks.map((chunk) => chunk.mdText).join('')).toBe(text);
  expect(await job(doc)).toBeUndefined();
  expect((await db.query('SELECT * FROM search_documents WHERE doc_id=?', [doc])).rows).toEqual(
    document,
  );
  expect((await search('secondneedle')).items.map((hit) => hit.path)).toEqual(['notes/Plan.md']);
});

test('the head mirror projection repairs a corrupt stored head on retry before completing its job', async () => {
  const text = '# Plan\n\nfirstneedle';
  const doc = await createDoc('Plan', text);
  const projection = new HeadMirrorProjection(db, { jobLog: 'failures' });
  clock = await nextAvailableAt();
  await projection.alarm();
  expect(infos).toEqual([]);
  await db.transaction((tx) => {
    tx.query('UPDATE doc_md_heads SET chunk_count=2 WHERE doc_id=?', [doc]);
    SearchProjection.enqueue(tx, doc, EPOCH, 1, clock);
  });

  clock = await nextAvailableAt();
  await expect(projection.alarm()).rejects.toThrow('failed validation');
  expect(warnings.map(({ message }) => message)).toContain(
    'search projection job failed and was rescheduled',
  );
  expect(await job(doc)).toMatchObject({ attempts: 1 });
  clock = await nextAvailableAt();
  await projection.alarm();

  const head = await db.transaction((tx) => readMarkdownChunks(tx, doc));
  expect(head?.chunks.map((chunk) => chunk.mdText).join('')).toBe(text);
  expect(await job(doc)).toBeUndefined();
  expect((await db.query('SELECT * FROM search_documents')).rows).toEqual([]);
});

test('a claimed job whose run never finished backs off by attempt count and is quarantined at the cap', async () => {
  const doc = await createDoc('Plan', 'poisonneedle body');
  const delays: number[] = [];
  for (let claim = 1; claim <= 8; claim++) {
    clock = await nextAvailableAt();
    await claimThenReset();
    const claimed = await job(doc);
    expect(claimed?.attempts).toBe(claim);
    delays.push((claimed?.available_at ?? 0) - clock);
  }
  expect(delays).toEqual([30_000, 30_000, 30_000, 30_000, 32_000, 64_000, 128_000, 256_000]);
  expect(warnings).toEqual([]);

  clock = await nextAvailableAt();
  const quarantine = await claimThenReset();
  await quarantine.settled;
  expect(quarantine.ran()).toBe(false);
  const quarantined = await job(doc);
  expect(quarantined).toMatchObject({ attempts: 9, available_at: clock + 3_600_000 });
  expect(warnings).toEqual([
    {
      message: 'search projection job quarantined after repeated unfinished attempts',
      data: expect.objectContaining({ docId: doc, attempts: 8 }),
    },
  ]);

  clock += 60_000;
  await write(doc, 'poisonneedle recoveredneedle');
  const edited = await job(doc);
  expect(edited).toMatchObject({ attempts: 9, available_at: quarantined?.available_at });
  expect(edited?.generation).not.toBe(quarantined?.generation);
  await new SearchProjection(db, BRAIN).alarm();
  expect(await job(doc)).toEqual(edited);
  await expect(search('recoveredneedle')).resolves.toHaveProperty('items');
  expect(warnings).toHaveLength(1);

  await runDueJobs();
  expect(await job(doc)).toBeUndefined();
  expect((await search('recoveredneedle')).items.map((hit) => hit.path)).toEqual(['notes/Plan.md']);
});

test('an edit keeps an unfinished attempt and a finished projection clears it', async () => {
  const doc = await createDoc('Plan', 'attemptneedle');
  clock = await nextAvailableAt();
  await claimThenReset();
  expect(await job(doc)).toMatchObject({ attempts: 1, available_at: clock + 30_000 });

  await write(doc, 'attemptneedle edited');
  expect(await job(doc)).toMatchObject({ attempts: 1, available_at: clock + 2_000 });

  let injected = false;
  const overlapping = new Proxy<BrainDb>(db, {
    get(target, key) {
      if (key === 'transaction')
        return async (...args: Parameters<BrainDb['transaction']>) => {
          const result = await target.transaction(...args);
          if (args[1]?.mode === 'deferred' && !injected) {
            injected = true;
            await write(doc, 'attemptneedle edited overlappingneedle');
          }
          return result;
        };
      return Reflect.get(target, key, target);
    },
  });
  await runDueJobs(new SearchProjection(overlapping, BRAIN));
  expect(injected).toBe(true);
  expect(await job(doc)).toMatchObject({ attempts: 0 });

  await runDueJobs();
  expect(await job(doc)).toBeUndefined();
  expect((await search('overlappingneedle')).items.map((hit) => hit.path)).toEqual([
    'notes/Plan.md',
  ]);
});

test('an edit to a skill entry mirrors its head and size but indexes nothing for search or links', async () => {
  const folderIn = async (parent: string | null, name: string): Promise<string> => {
    const folder = randomUUID();
    await db.query(
      'INSERT INTO folders (folder_id, brain_id, parent_folder_id, name) VALUES (?, ?, ?, ?)',
      [folder, BRAIN, parent, name],
    );
    return folder;
  };
  const skillFolder = await folderIn(
    await folderIn(await folderIn(null, '.claude'), 'skills'),
    'pdf',
  );
  const docIn = async (folder: string, name: string, text: string) => {
    const doc = parseDocId(randomUUID());
    await db.query(
      'INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, current_epoch) VALUES (?, ?, ?, ?, ?)',
      [doc, BRAIN, folder, name, EPOCH],
    );
    await write(doc, text);
    return doc;
  };
  const skillMd = await docIn(skillFolder, 'SKILL.md', 'skillneedle steps');
  const page = await createDoc('Plan', 'pageneedle body');
  let replays = 0;
  const counting = new Proxy<BrainDb>(db, {
    get(target, key) {
      if (key === 'transaction')
        return (...[fn, options]: Parameters<BrainDb['transaction']>) =>
          target.transaction(
            (tx) =>
              fn({
                query: (text, params) => {
                  if (
                    text.includes('FROM doc_keyframes WHERE doc_id=? AND epoch=? AND upto_seq<=?')
                  )
                    replays += 1;
                  return tx.query(text, params);
                },
                wrote: (entity) => tx.wrote(entity),
                nested: (body) => tx.nested(body),
              }),
            options,
          );
      return Reflect.get(target, key, target);
    },
  });
  const projection = new SearchProjection(counting, BRAIN);

  await runDueJobs(projection);
  expect(replays).toBe(2);
  replays = 0;
  await write(skillMd, 'skillneedle edited steps');
  await runDueJobs(projection);

  expect(replays).toBe(1);
  expect(await job(skillMd)).toBeUndefined();
  expect(
    (await db.query('SELECT total_bytes FROM doc_md_heads WHERE doc_id=?', [skillMd])).rows,
  ).toEqual([{ total_bytes: Buffer.byteLength('skillneedle edited steps') }]);
  expect(
    (await db.query('SELECT doc_id FROM search_documents WHERE doc_id=?', [skillMd])).rowCount,
  ).toBe(0);
  expect(
    (await db.query('SELECT 1 FROM lg_doc WHERE doc_id=? AND indexed=1', [skillMd])).rowCount,
  ).toBe(0);
  expect((await search('pageneedle')).items.map((hit) => hit.path)).toEqual(['notes/Plan.md']);
  expect((await search('skillneedle')).items).toEqual([]);
  expect(await job(page)).toBeUndefined();
});

test('a text document is found by its content and its name, titled by its file name, and its head holds no links', async () => {
  const script = parseDocId(randomUUID());
  const text = '# scriptneedle header\nprint("see [[Target]] and [x](Target.md)")\n';
  await db.query(
    'INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, current_epoch) VALUES (?, ?, ?, ?, ?)',
    [script, BRAIN, FOLDER, 'run.py', EPOCH],
  );
  await write(script, text);
  const page = await createDoc('Guide', '# Guide title\n\npageneedle see [[Target]]\n');

  await runDueJobs();

  const head = await db.transaction((tx) => readMarkdownChunks(tx, script));
  expect(head?.chunks.map((chunk) => chunk.mdText).join('')).toBe(text);
  const found = async (query: string) =>
    (await search(query)).items.map((hit) => ({ path: hit.path, title: hit.title }));
  expect(await found('scriptneedle')).toEqual([{ path: 'notes/run.py', title: 'run.py' }]);
  expect(await found('pageneedle')).toEqual([{ path: 'notes/Guide.md', title: 'Guide title' }]);
  expect((await found('run.py'))[0]).toEqual({ path: 'notes/run.py', title: 'run.py' });
  expect((await found('notes/run'))[0]).toEqual({ path: 'notes/run.py', title: 'run.py' });
  const links = async (doc: DocId) =>
    (await db.query('SELECT links FROM lg_doc WHERE doc_id=?', [doc])).rows;
  expect(await links(page)).toEqual([{ links: '[[0,"Target",null]]' }]);
  expect(await links(script)).toEqual([{ links: '[]' }]);
});

test('body search answers substrings of three or more characters and two-character dense-script substrings no longer match', async () => {
  await createDoc('Plan', 'observability notes 量子纠缠 report');
  await runDueJobs();
  const paths = async (query: string) => (await search(query)).items.map((hit) => hit.path);
  expect(await paths('servabil')).toEqual(['notes/Plan.md']);
  expect(await paths('量子纠')).toEqual(['notes/Plan.md']);
  expect(await paths('量子纠缠')).toEqual(['notes/Plan.md']);
  expect(await paths('子纠')).toEqual([]);
  expect(await paths('ob')).toEqual(['notes/Plan.md']);
});

async function createSkillDoc(doc = parseDocId(randomUUID())): Promise<DocId> {
  let parent: string | null = null;
  for (const name of ['.claude', 'skills', 'pdf']) {
    const folder = randomUUID();
    await db.query(
      'INSERT INTO folders (folder_id, brain_id, parent_folder_id, name) VALUES (?, ?, ?, ?)',
      [folder, BRAIN, parent, name],
    );
    parent = folder;
  }
  await db.query(
    'INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, current_epoch) VALUES (?, ?, ?, ?, ?)',
    [doc, BRAIN, parent, 'SKILL.md', EPOCH],
  );
  await write(doc, 'skillneedle steps');
  return doc;
}

async function queueAllUnindexed(pageSize: number): Promise<number[]> {
  const queued: number[] = [];
  let after: string | undefined;
  do {
    const from = after;
    const batch = await db.transaction((tx) =>
      SearchProjection.queueUnindexedBatch(tx, clock, from, pageSize),
    );
    queued.push(batch.queued);
    after = batch.next;
  } while (after !== undefined);
  return queued;
}

test('queueing unindexed documents queues each live page search admits that has no entry or job', async () => {
  const skillMd = await createSkillDoc();
  const indexed = await createDoc('Indexed', 'indexedneedle body');
  const headless = await createDoc('Headless', 'headlessneedle body');
  const removed = await createDoc('Removed', 'removedneedle body');
  await runDueJobs();
  for (const table of ['search_documents', 'doc_md_heads'])
    await db.query(`DELETE FROM ${table} WHERE doc_id IN (?, ?)`, [headless, removed]);
  await db.query('UPDATE docs SET deleted_at=? WHERE doc_id=?', [clock, removed]);
  const queueUnindexed = async () => (await queueAllUnindexed(100)).reduce((a, b) => a + b, 0);

  expect(await queueUnindexed()).toBe(1);
  expect(await job(headless)).toBeDefined();
  for (const doc of [indexed, removed, skillMd]) expect(await job(doc)).toBeUndefined();
  expect(await queueUnindexed()).toBe(0);

  await runDueJobs();

  expect((await search('headlessneedle')).items.map((hit) => hit.path)).toEqual([
    'notes/Headless.md',
  ]);
  expect(await queueUnindexed()).toBe(0);
});

test('queueing unindexed documents in batches walks every document once and says where to go on', async () => {
  const docs = [];
  for (let index = 0; index < 5; index++)
    docs.push(await createDoc(`Unqueued ${index}`, `unqueuedneedle ${index}`));
  await runDueJobs();
  for (const table of ['search_documents', 'doc_md_heads']) await db.query(`DELETE FROM ${table}`);

  expect(await queueAllUnindexed(2)).toEqual([2, 2, 1]);
  for (const doc of docs) expect(await job(doc)).toBeDefined();
  expect(
    await db.transaction((tx) => SearchProjection.queueUnindexedBatch(tx, clock, undefined, 2)),
  ).toEqual({ queued: 0, next: undefined });
});

test('search stays ready during a later pending edit once an alarm has drained the backlog', async () => {
  const doc = await createDoc('Plan', 'drainedneedle body');
  await runDueJobs();
  expect(await job(doc)).toBeUndefined();

  await write(doc, 'drainedneedle body edited');
  expect(await job(doc)).toMatchObject({ attempts: 0 });
  await expect(search('drainedneedle')).resolves.toHaveProperty('items');
});

test('one alarm mirrors every due head in a write burst while title indexing takes eight at a time', async () => {
  const docs = [];
  for (let index = 0; index < 20; index++)
    docs.push(await createDoc(`Burst ${index}`, `burstneedle ${index} ${body('b', 20)}`));

  await runDueJobs();

  const mirrored = (await db.query<{ n: number }>('SELECT count(*) AS n FROM doc_md_heads')).rows[0]
    ?.n;
  const indexed = (await db.query<{ n: number }>('SELECT count(*) AS n FROM search_documents'))
    .rows[0]?.n;
  expect(mirrored).toBe(20);
  expect(indexed).toBe(8);
  const head = (
    await db.query<{ seq: number }>('SELECT seq FROM doc_md_heads WHERE doc_id=?', [docs[19]])
  ).rows[0];
  expect(head?.seq).toBeGreaterThan(0);
});

test('the mirror lane mirrors every other due head in an alarm whose title job fails, and the failure still surfaces', async () => {
  for (let index = 0; index < 3; index++)
    await createDoc(`Lane ${index}`, `laneneedle ${index} ${body('l', 10)}`);
  clock = Math.max(clock, await nextAvailableAt());
  const failing = new Proxy<BrainDb>(db, {
    get(target, key) {
      if (key === 'query')
        return (text: string, params?: readonly unknown[]) => {
          if (text.startsWith('SELECT doc_id FROM docs WHERE doc_id=? AND current_epoch=?'))
            return Promise.reject(new Error('injected title job failure'));
          return target.query(text, params);
        };
      return Reflect.get(target, key, target);
    },
  });
  await expect(new SearchProjection(failing, BRAIN).alarm()).rejects.toThrow(
    'injected title job failure',
  );
  const mirrored = (await db.query<{ n: number }>('SELECT count(*) AS n FROM doc_md_heads')).rows[0]
    ?.n;
  expect(mirrored).toBe(2);
});

test('an alarm whose title job and mirror lane both fail rejects with the title job error', async () => {
  await createDoc('Both fail', `bothneedle ${body('b', 10)}`);
  clock = Math.max(clock, await nextAvailableAt());
  const failing = new Proxy<BrainDb>(db, {
    get(target, key) {
      if (key === 'query')
        return (text: string, params?: readonly unknown[]) => {
          if (text.startsWith('SELECT doc_id FROM docs WHERE doc_id=? AND current_epoch=?'))
            return Promise.reject(new Error('injected title job failure'));
          return target.query(text, params);
        };
      if (key === 'transaction')
        return (fn: Parameters<BrainDb['transaction']>[0], options?: object) =>
          target.transaction(
            (tx) =>
              fn(
                new Proxy(tx, {
                  get(inner, member) {
                    if (member === 'query')
                      return (text: string, params?: readonly unknown[]) => {
                        if (text.includes('m.seq IS NULL OR m.seq < j.through_seq'))
                          throw new Error('injected mirror lane failure');
                        return inner.query(text, params);
                      };
                    return Reflect.get(inner, member, inner);
                  },
                }),
              ),
            options,
          );
      return Reflect.get(target, key, target);
    },
  });
  await expect(new SearchProjection(failing, BRAIN).alarm()).rejects.toThrow(
    'injected title job failure',
  );
});

const BATCHED = { jobsPerAlarm: 256, jobBatch: 32, mirrorWriteBatch: 32 } as const;

function countingWriteTransactions(): { db: BrainDb; writes: () => number } {
  let writes = 0;
  const counting = new Proxy<BrainDb>(db, {
    get(target, key) {
      if (key === 'transaction')
        return (
          fn: Parameters<BrainDb['transaction']>[0],
          options?: Parameters<BrainDb['transaction']>[1],
        ) => {
          if (options?.mode !== 'deferred') writes++;
          return target.transaction(fn, options);
        };
      return Reflect.get(target, key, target);
    },
  });
  return { db: counting, writes: () => writes };
}

test('a batched projection indexes a large backlog in one alarm with a few write transactions', async () => {
  for (let index = 0; index < 100; index++)
    await createDoc(`Backlog ${index}`, `backlogneedle ${index} ${body('k', 8)}`);
  const { db: counting, writes } = countingWriteTransactions();

  await runDueJobs(new SearchProjection(counting, BRAIN, BATCHED));

  expect((await db.query<{ n: number }>('SELECT count(*) AS n FROM doc_md_heads')).rows[0]?.n).toBe(
    100,
  );
  expect(
    (await db.query<{ n: number }>('SELECT count(*) AS n FROM search_documents')).rows[0]?.n,
  ).toBe(100);
  expect((await db.query<{ n: number }>('SELECT count(*) AS n FROM search_jobs')).rows[0]?.n).toBe(
    0,
  );
  expect(writes()).toBeLessThanOrEqual(16);
  expect((await search('backlogneedle')).items).toHaveLength(20);
});

test('queueing in batches goes on past a page that search does not admit', async () => {
  const skillMd = await createSkillDoc(parseDocId('00000000-0000-4000-8000-000000000000'));
  const docs = [];
  for (let index = 0; index < 3; index++)
    docs.push(await createDoc(`Past ${index}`, `pastneedle ${index}`));
  await runDueJobs();
  for (const table of ['search_documents', 'doc_md_heads']) await db.query(`DELETE FROM ${table}`);

  expect(await queueAllUnindexed(1)).toEqual([0, 1, 1, 1, 0]);
  for (const doc of docs) expect(await job(doc)).toBeDefined();
  expect(await job(skillMd)).toBeUndefined();
});

async function headCountsSeenBetweenTurns(projection: SearchProjection): Promise<number[]> {
  const seen: number[] = [];
  let running = true;
  const look = async (): Promise<void> => {
    if (!running) return;
    seen.push(
      (await db.query<{ n: number }>('SELECT count(*) AS n FROM doc_md_heads')).rows[0]?.n ?? 0,
    );
    setImmediate(look);
  };
  setImmediate(look);
  await projection.alarm();
  running = false;
  return seen;
}

test('a batched projection whose time slice runs out writes what it has and lets other work run before it goes on', async () => {
  for (let index = 0; index < 20; index++)
    await createDoc(`Sliced ${index}`, `slicedneedle ${index} ${body('z', 6)}`);
  clock = Math.max(clock, await nextAvailableAt());

  const seen = await headCountsSeenBetweenTurns(
    new SearchProjection(db, BRAIN, { ...BATCHED, sliceMs: 0 }),
  );

  expect(new Set(seen.filter((count) => count > 0 && count < 20)).size).toBeGreaterThanOrEqual(10);
  expect(
    (await db.query<{ n: number }>('SELECT count(*) AS n FROM search_documents')).rows[0]?.n,
  ).toBe(20);
  expect((await db.query<{ n: number }>('SELECT count(*) AS n FROM doc_md_heads')).rows[0]?.n).toBe(
    20,
  );
});

test('the mirror lane writes what it has and lets other work run whenever its time slice runs out', async () => {
  for (let index = 0; index < 20; index++)
    await createDoc(`Lane ${index}`, `laneneedle ${index} ${body('l', 6)}`);
  clock = Math.max(clock, await nextAvailableAt());

  const seen = await headCountsSeenBetweenTurns(
    new SearchProjection(db, BRAIN, { ...BATCHED, jobsPerAlarm: 1, jobBatch: 1, sliceMs: 0 }),
  );

  expect(new Set(seen.filter((count) => count > 1 && count < 20)).size).toBeGreaterThanOrEqual(10);
  expect((await db.query<{ n: number }>('SELECT count(*) AS n FROM doc_md_heads')).rows[0]?.n).toBe(
    20,
  );
});

test('a projection writes nothing more while a write holds it, finishes once the write ends and reports the wait', async () => {
  for (let index = 0; index < 20; index++)
    await createDoc(`Held ${index}`, `heldneedle ${index} ${body('h', 6)}`);
  clock = Math.max(clock, await nextAvailableAt());
  const yielded = Promise.withResolvers<void>();
  const writeEnded = Promise.withResolvers<number>();
  const counts = async () => ({
    heads: (await db.query<{ n: number }>('SELECT count(*) AS n FROM doc_md_heads')).rows[0]?.n,
    indexed: (await db.query<{ n: number }>('SELECT count(*) AS n FROM search_documents')).rows[0]
      ?.n,
  });
  const turns = async (count: number) => {
    for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve));
  };

  const alarm = new SearchProjection(db, BRAIN, {
    ...BATCHED,
    jobLog: 'per-batch',
    sliceMs: 0,
    yieldToWrites: () => {
      yielded.resolve();
      return writeEnded.promise;
    },
  }).alarm();
  await Promise.race([yielded.promise, alarm]);
  await turns(20);
  const held = await counts();
  await turns(50);

  expect(await counts()).toEqual(held);
  expect(held.heads).toBeLessThan(20);
  writeEnded.resolve(25);
  await alarm;
  expect(await counts()).toEqual({ heads: 20, indexed: 20 });
  const summaries = infos.filter(({ message }) =>
    ['head mirror lane finished', 'search projection batch finished'].includes(message),
  );
  expect(summaries.length).toBeGreaterThan(0);
  expect(
    summaries.reduce(
      (total, { data }) => total + (data as { waitedForWritesMs: number }).waitedForWritesMs,
      0,
    ),
  ).toBeGreaterThan(0);
});

test('a batched projection counts what its writes have cost against its time slice, so slow writes get smaller batches', async () => {
  for (let index = 0; index < 40; index++)
    await createDoc(`Costly ${index}`, `costlyneedle ${index} ${body('c', 6)}`);
  clock = Math.max(clock, await nextAvailableAt());
  const heads = async () =>
    (await db.query<{ n: number }>('SELECT count(*) AS n FROM doc_md_heads')).rows[0]?.n ?? 0;
  let elapsed = 0;
  const written: number[] = [];
  vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
  const costly = new Proxy<BrainDb>(db, {
    get(target, key) {
      if (key === 'transaction')
        return async (
          fn: Parameters<BrainDb['transaction']>[0],
          options?: Parameters<BrainDb['transaction']>[1],
        ) => {
          if (options?.mode === 'deferred') return target.transaction(fn, options);
          const before = await heads();
          const result = await target.transaction(fn, options);
          const wrote = (await heads()) - before;
          elapsed += 4 * wrote;
          if (wrote > 0) written.push(wrote);
          return result;
        };
      return Reflect.get(target, key, target);
    },
  });

  await new SearchProjection(costly, BRAIN, { ...BATCHED, sliceMs: 20 }).alarm();

  expect(await heads()).toBe(40);
  expect(Math.max(...written.slice(1))).toBeLessThanOrEqual(5);
});

test('the mirror lane counts what its writes have cost against its time slice, so slow writes get smaller batches', async () => {
  for (let index = 0; index < 60; index++)
    await createDoc(`Lane cost ${index}`, `lanecostneedle ${index} ${body('k', 6)}`);
  clock = Math.max(clock, await nextAvailableAt());
  const heads = async () =>
    (await db.query<{ n: number }>('SELECT count(*) AS n FROM doc_md_heads')).rows[0]?.n ?? 0;
  let elapsed = 0;
  const written: number[] = [];
  vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
  const costly = new Proxy<BrainDb>(db, {
    get(target, key) {
      if (key === 'transaction')
        return async (
          fn: Parameters<BrainDb['transaction']>[0],
          options?: Parameters<BrainDb['transaction']>[1],
        ) => {
          if (options?.mode === 'deferred') return target.transaction(fn, options);
          const before = await heads();
          const result = await target.transaction(fn, options);
          const wrote = (await heads()) - before;
          elapsed += 4 * wrote;
          if (wrote > 0) written.push(wrote);
          return result;
        };
      return Reflect.get(target, key, target);
    },
  });

  await new SearchProjection(costly, BRAIN, {
    ...BATCHED,
    jobsPerAlarm: 1,
    jobBatch: 1,
    sliceMs: 20,
  }).alarm();

  expect(await heads()).toBe(60);
  expect(written.length).toBeGreaterThan(3);
  expect(Math.max(...written.slice(2))).toBeLessThanOrEqual(5);
});

test('a time slice that never runs out keeps the batched projection to a few write transactions', async () => {
  for (let index = 0; index < 100; index++)
    await createDoc(`Roomy ${index}`, `roomyneedle ${index} ${body('r', 8)}`);
  const { db: counting, writes } = countingWriteTransactions();

  await runDueJobs(new SearchProjection(counting, BRAIN, { ...BATCHED, sliceMs: 60_000 }));

  expect(
    (await db.query<{ n: number }>('SELECT count(*) AS n FROM search_documents')).rows[0]?.n,
  ).toBe(100);
  expect(writes()).toBeLessThanOrEqual(16);
});

test('a batched alarm finishes the rest of a batch when one title job fails, then surfaces the failure', async () => {
  const docs = [];
  for (let index = 0; index < 5; index++)
    docs.push(await createDoc(`Batch ${index}`, `batchneedle ${index} ${body('t', 8)}`));
  const poisoned = [...docs].sort()[2];
  clock = Math.max(clock, await nextAvailableAt());
  const failing = new Proxy<BrainDb>(db, {
    get(target, key) {
      if (key === 'query')
        return (text: string, params?: readonly unknown[]) => {
          if (
            text.startsWith('SELECT doc_id FROM docs WHERE doc_id=? AND current_epoch=?') &&
            params?.[0] === poisoned
          )
            return Promise.reject(new Error('injected title job failure'));
          return target.query(text, params);
        };
      return Reflect.get(target, key, target);
    },
  });

  await expect(new SearchProjection(failing, BRAIN, BATCHED).alarm()).rejects.toThrow(
    'injected title job failure',
  );

  expect(
    (await db.query<{ doc_id: string }>('SELECT doc_id FROM search_jobs')).rows.map(
      (row) => row.doc_id,
    ),
  ).toEqual([poisoned]);
  expect(
    (await db.query<{ n: number }>('SELECT count(*) AS n FROM search_documents')).rows[0]?.n,
  ).toBe(4);
  expect((await job(poisoned ?? ''))?.available_at).toBeGreaterThan(clock);
});

test('jobs a batched alarm claimed but never finished are claimed again after their lease and finish', async () => {
  for (let index = 0; index < 40; index++)
    await createDoc(`Lease ${index}`, `leaseneedle ${index} ${body('e', 6)}`);
  clock = Math.max(clock, await nextAvailableAt());
  const { promise: claimed, resolve: committed } = Promise.withResolvers<void>();
  const crashing = new Proxy<BrainDb>(db, {
    get(target, key) {
      if (key === 'query') return () => new Promise(() => {});
      if (key === 'transaction')
        return async (...args: Parameters<BrainDb['transaction']>) => {
          const result = await target.transaction(...args);
          committed();
          return result;
        };
      return Reflect.get(target, key, target);
    },
  });
  void new SearchProjection(crashing, BRAIN, BATCHED).alarm();
  await claimed;

  const leased = (
    await db.query<{ attempts: number; available_at: number }>(
      'SELECT attempts, available_at FROM search_jobs',
    )
  ).rows;
  expect(leased).toHaveLength(40);
  expect(leased.filter((row) => row.attempts === 1)).toHaveLength(32);
  expect(
    (await db.query<{ n: number }>('SELECT count(*) AS n FROM search_documents')).rows[0]?.n,
  ).toBe(0);

  clock = await nextAvailableAt();
  clock += 30_000;
  await new SearchProjection(db, BRAIN, BATCHED).alarm();

  expect((await db.query<{ n: number }>('SELECT count(*) AS n FROM search_jobs')).rows[0]?.n).toBe(
    0,
  );
  expect(
    (await db.query<{ n: number }>('SELECT count(*) AS n FROM search_documents')).rows[0]?.n,
  ).toBe(40);
});

test('a batched finish that throws for one job finishes the rest on their own, reschedules that job and rejects with its error', async () => {
  const docs = [];
  for (let index = 0; index < 6; index++)
    docs.push(await createDoc(`Finish ${index}`, `finishneedle ${index} ${body('f', 6)}`));
  const poisoned = [...docs].sort()[2];
  await db.query(`CREATE TRIGGER refuse_index BEFORE INSERT ON search_documents
    WHEN NEW.doc_id = '${poisoned}' BEGIN SELECT RAISE(ABORT, 'index write refused'); END`);
  clock = Math.max(clock, await nextAvailableAt());

  await expect(new SearchProjection(db, BRAIN, BATCHED).alarm()).rejects.toThrow(
    'index write refused',
  );

  expect(
    (await db.query<{ doc_id: string }>('SELECT doc_id FROM search_jobs')).rows.map(
      (row) => row.doc_id,
    ),
  ).toEqual([poisoned]);
  expect(
    (await db.query<{ n: number }>('SELECT count(*) AS n FROM search_documents')).rows[0]?.n,
  ).toBe(5);
  expect(warnings.map((warning) => warning.message)).toEqual([
    'search projection batch failed; finishing each job on its own',
    'search projection job failed and was rescheduled',
  ]);
});

test('the mirror lane writes lagging heads in batches and writes each on its own when a batch write throws', async () => {
  const docs = [];
  for (let index = 0; index < 20; index++)
    docs.push(await createDoc(`Mirror ${index}`, `mirrorneedle ${index} ${body('m', 6)}`));
  const poisoned = [...docs].sort()[19];
  await db.query(`CREATE TRIGGER refuse_head BEFORE INSERT ON doc_md_heads
    WHEN NEW.doc_id = '${poisoned}' BEGIN SELECT RAISE(ABORT, 'head write refused'); END`);
  clock = Math.max(clock, await nextAvailableAt());

  await new SearchProjection(db, BRAIN, { ...BATCHED, jobsPerAlarm: 4, jobBatch: 4 }).alarm();

  const heads = (await db.query<{ doc_id: string }>('SELECT doc_id FROM doc_md_heads')).rows.map(
    (row) => row.doc_id,
  );
  expect(heads).toHaveLength(19);
  expect(heads).not.toContain(poisoned);
  expect(
    (await db.query<{ n: number }>('SELECT count(*) AS n FROM search_documents')).rows[0]?.n,
  ).toBe(4);
  expect(warnings.map((warning) => warning.message)).toEqual([
    'head mirror lane batch write failed; writing each head on its own',
    'head mirror lane left a document for its search job',
  ]);
});

test('a projection told to stop claiming leaves every queued job and head untouched', async () => {
  for (let index = 0; index < 10; index++)
    await createDoc(`Stopped ${index}`, `stoppedneedle ${index} ${body('s', 6)}`);
  clock = Math.max(clock, await nextAvailableAt());
  const projection = new SearchProjection(db, BRAIN, BATCHED);
  projection.stopClaiming();

  await projection.alarm();

  expect(
    (await db.query<{ attempts: number }>('SELECT attempts FROM search_jobs')).rows.map(
      (row) => row.attempts,
    ),
  ).toEqual(Array(10).fill(0));
  expect((await db.query<{ n: number }>('SELECT count(*) AS n FROM doc_md_heads')).rows[0]?.n).toBe(
    0,
  );
});

test('a projection told to stop claiming partway through an alarm ends at its current batch', async () => {
  for (let index = 0; index < 40; index++)
    await createDoc(`Midway ${index}`, `midwayneedle ${index} ${body('w', 6)}`);
  clock = Math.max(clock, await nextAvailableAt());
  let writes = 0;
  let projection: SearchProjection | undefined;
  const stopping = new Proxy<BrainDb>(db, {
    get(target, key) {
      if (key === 'transaction')
        return async (
          fn: Parameters<BrainDb['transaction']>[0],
          options?: Parameters<BrainDb['transaction']>[1],
        ) => {
          const result = await target.transaction(fn, options);
          if (options?.mode !== 'deferred' && ++writes === 2) projection?.stopClaiming();
          return result;
        };
      return Reflect.get(target, key, target);
    },
  });
  projection = new SearchProjection(stopping, BRAIN, { ...BATCHED, jobBatch: 8 });

  await projection.alarm();

  expect(
    (await db.query<{ n: number }>('SELECT count(*) AS n FROM search_documents')).rows[0]?.n,
  ).toBe(8);
  const left = (await db.query<{ attempts: number }>('SELECT attempts FROM search_jobs')).rows;
  expect(left).toHaveLength(32);
  expect(left.every((row) => row.attempts === 0)).toBe(true);
  expect((await db.query<{ n: number }>('SELECT count(*) AS n FROM doc_md_heads')).rows[0]?.n).toBe(
    8,
  );
});

test('a guarded projection of an edited page rebuilds it under a marker and clears the marker', async () => {
  const doc = await createDoc('Plan', '# Original\n\nfirstneedle');
  const rebuild = createTestRebuildGuard();
  const stored = await db.query<{ bytes: number }>(
    'SELECT sum(total_bytes) AS bytes FROM doc_updates WHERE doc_id = ?',
    [doc],
  );

  await runDueJobs(new SearchProjection(withTestRebuildGuard(db, rebuild.guard), BRAIN));

  expect(rebuild.markers).toContainEqual(
    expect.objectContaining({
      docId: doc,
      caller: 'search-projection',
      storedBytes: stored.rows[0]?.bytes,
    }),
  );
  expect(rebuild.marker()).toBeUndefined();
  expect((await search('firstneedle')).items.map((hit) => hit.path)).toEqual(['notes/Plan.md']);
});

test('a quarantined page has its search job finished without a rebuild, keeps its last mirror, and is not retried', async () => {
  const doc = await createDoc('Plan', '# Original\n\nfirstneedle');
  await runDueJobs();
  await write(doc, '# Changed\n\nsecondneedle');
  const rebuild = createTestRebuildGuard();
  rebuild.quarantine(doc, EPOCH);
  const projection = new SearchProjection(withTestRebuildGuard(db, rebuild.guard), BRAIN);
  const reads = vi.spyOn(payloads, 'readBinaryPayloadRange');

  await runDueJobs(projection);

  expect(reads).not.toHaveBeenCalled();
  expect(rebuild.markers).toEqual([]);
  expect(rebuild.refusals).toContainEqual(
    expect.objectContaining({ docId: doc, reason: 'quarantined' }),
  );
  expect(await job(doc)).toBeUndefined();
  const head = await db.transaction((tx) => readMarkdownChunks(tx, doc));
  expect(head?.chunks.map((chunk) => chunk.mdText).join('')).toBe('# Original\n\nfirstneedle');
  expect((await search('firstneedle')).items.map((hit) => hit.path)).toEqual(['notes/Plan.md']);

  const refusalsAfterFirstPass = rebuild.refusals.length;
  clock += 60_000;
  await projection.alarm();
  expect(rebuild.refusals).toHaveLength(refusalsAfterFirstPass);
});

test('a page whose rebuild is busy has its search job deferred to a later pass without failing the alarm', async () => {
  const doc = await createDoc('Plan', '# Original\n\nfirstneedle');
  const rebuild = createTestRebuildGuard({ lockTimeoutMs: 1 });
  const holder = await rebuild.guard.admit({
    caller: 'open',
    docId: 'another-page',
    epoch: EPOCH,
    storedBytes: 0,
  });
  if (holder.kind !== 'watched') throw new Error(`expected a held span, got ${holder.kind}`);
  const projection = new SearchProjection(withTestRebuildGuard(db, rebuild.guard), BRAIN);
  clock = Math.max(clock, await nextAvailableAt());

  await expect(projection.alarm()).resolves.toBeUndefined();

  expect(rebuild.refusals).toContainEqual(
    expect.objectContaining({ docId: doc, reason: 'busy', cause: 'lock-timeout' }),
  );
  expect(warnings.map(({ message }) => message)).not.toContain(
    'search projection job failed and was rescheduled',
  );
  const deferred = await job(doc);
  expect(deferred?.available_at).toBeGreaterThan(clock);
  holder.release('done');

  await runDueJobs(projection);

  expect(await job(doc)).toBeUndefined();
  expect((await search('firstneedle')).items.map((hit) => hit.path)).toEqual(['notes/Plan.md']);
});

test('a quarantined page that was never mirrored has its search job finished, not retried', async () => {
  const doc = await createDoc('Plan', '# Original\n\nfirstneedle');
  const rebuild = createTestRebuildGuard();
  rebuild.quarantine(doc, EPOCH);

  await runDueJobs(new SearchProjection(withTestRebuildGuard(db, rebuild.guard), BRAIN));

  expect(await job(doc)).toBeUndefined();
  expect(await db.transaction((tx) => readMarkdownChunks(tx, doc))).toBeUndefined();
});

test('the lagging mirror lane skips a quarantined page without counting it as failed', async () => {
  const doc = await createDoc('Plan', '# Original\n\nfirstneedle');
  const rebuild = createTestRebuildGuard();
  rebuild.quarantine(doc, EPOCH);
  clock = await nextAvailableAt();

  const outcome = await new SearchProjection(
    withTestRebuildGuard(db, rebuild.guard),
    BRAIN,
  ).mirrorLaggingHeads();

  expect(outcome).toEqual({ mirrored: 0, failed: 0 });
  expect(rebuild.refusals).toEqual([
    expect.objectContaining({ docId: doc, caller: 'mirror-lagging', reason: 'quarantined' }),
  ]);
  expect(warnings.map(({ message }) => message)).not.toContain(
    'head mirror lane left a document for its search job',
  );
});

test('a first build that ends on a full pass keeps answering searches after a later edit', async () => {
  await createDoc('Plan', `firstneedle ${body('f', 6)}`);
  const edited = await createDoc('Other', `otherneedle ${body('o', 6)}`);
  const projection = new SearchProjection(db, BRAIN, {
    ...BATCHED,
    jobsPerAlarm: 2,
    jobBatch: 2,
  });
  await runDueJobs(projection);
  expect(await projection.owesIndexing()).toBe(false);

  await write(edited, `otherneedle edited ${body('e', 6)}`);
  expect(await projection.owesIndexing()).toBe(true);

  expect((await search('firstneedle')).items.map((hit) => hit.path)).toEqual(['notes/Plan.md']);
});

test('queueing many heads at once leaves each job as queueing them one at a time does', async () => {
  const docs: Record<string, DocId> = {};
  for (const name of ['fresh', 'behind', 'other-epoch', 'overdue', 'quarantined']) {
    docs[name] = parseDocId(randomUUID());
    await db.query(
      'INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, current_epoch) VALUES (?, ?, ?, ?, ?)',
      [docs[name], BRAIN, FOLDER, name, EPOCH],
    );
  }
  for (const [name, epoch, throughSeq, availableAt, deadline, attempts] of [
    ['behind', EPOCH, 9, clock + 50_000, clock + 100_000, 1],
    ['other-epoch', 'epoch-0', 9, clock + 50_000, clock + 100_000, 0],
    ['overdue', EPOCH, 2, clock - 10, clock - 5, 0],
    ['quarantined', EPOCH, 2, clock + 3_600_000, clock + 10, SEARCH_JOB_MAX_ATTEMPTS + 1],
  ] as const)
    await db.query(
      `INSERT INTO search_jobs (doc_id, epoch, through_seq, generation, available_at, deadline, attempts)
       VALUES (?, ?, ?, 'seeded', ?, ?, ?)`,
      [docs[name], epoch, throughSeq, availableAt, deadline, attempts],
    );
  const heads = Object.values(docs).map((docId) => ({ docId, epoch: EPOCH, headSeq: 5 }));
  const queuedBy = async (queue: (tx: BrainTransaction) => void) => {
    let jobs: Record<string, unknown>[] = [];
    await expect(
      db.transaction((tx) => {
        queue(tx);
        jobs = tx.query(
          `SELECT doc_id, epoch, through_seq, available_at, deadline, attempts,
                  generation <> 'seeded' AS regenerated
             FROM search_jobs ORDER BY doc_id`,
        ).rows;
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    return jobs;
  };

  const oneAtATime = await queuedBy((tx) => {
    for (const head of heads)
      HeadMirrorProjection.enqueue(tx, head.docId, head.epoch, head.headSeq, clock);
  });
  const atOnce = await queuedBy((tx) => HeadMirrorProjection.enqueueMany(tx, heads, clock));

  expect(atOnce).toEqual(oneAtATime);
  expect(oneAtATime).toHaveLength(5);
  expect(new Set(oneAtATime.map((job) => job.through_seq))).toEqual(new Set([5, 9]));
  expect(oneAtATime.every((job) => job.regenerated === 1)).toBe(true);
});

test('the skill head backfill migration queues each live skill entry that has no head, and the projection mirrors its size', async () => {
  const skillMd = await createSkillDoc();
  const mirrored = await createDoc('Mirrored', 'mirroredneedle body');
  await runDueJobs();
  await db.query('DELETE FROM doc_md_heads WHERE doc_id=?', [skillMd]);
  const backfill = migrations.find((migration) =>
    migration.sql.some((statement) => statement.includes('lower(hex(randomblob(16)))')),
  );
  if (backfill === undefined) throw new Error('the skill head backfill migration is missing');

  await db.transaction((tx) => {
    for (const statement of backfill.sql) tx.query(statement);
  });

  expect(await job(skillMd)).toMatchObject({ attempts: 0 });
  expect(await job(mirrored)).toBeUndefined();
  await runDueJobs();
  expect(
    (await db.query('SELECT total_bytes FROM doc_md_heads WHERE doc_id=?', [skillMd])).rows,
  ).toEqual([{ total_bytes: Buffer.byteLength('skillneedle steps') }]);
});
