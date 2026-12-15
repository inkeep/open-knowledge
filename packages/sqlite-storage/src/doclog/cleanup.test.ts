import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, test } from 'vitest';
import { ARCHIVE_UNAVAILABLE } from '../archive/archive.ts';
import type { MemoryArchive } from '../archive/memory-archive.test-helper.ts';
import { wipeBrainImport } from '../brain-import/apply.ts';
import type { RebuildGuard } from '../persistence/rebuild-guard.ts';
import { DEFAULT_SEARCH_DEBOUNCE, HeadMirrorProjection } from '../search-projection.ts';
import { DEFAULT_ARCHIVE_BACKOFF } from './archive-settings.ts';
import {
  type CleanupOptions,
  type CleanupRun,
  type CleanupStep,
  cleanupDocument,
  DEFAULT_CLEANUP_SETTINGS,
} from './cleanup.ts';
import {
  CLEANUP_COUNTS_FIELDS,
  CLEANUP_COUNTS_SQL,
  type CleanupCountsField,
  cleanupCountsParams,
} from './cleanup-counts.ts';
import {
  CLEANUP_DUE_NOW,
  type CleanupPass,
  type CleanupPassOptions,
  cleanupDueQuery,
  readCleanupDue,
  runCleanupPass,
} from './cleanup-pass.ts';
import { writeReplayedKeyframe } from './keyframes.ts';
import { HOLD_RETRY_MS } from './log-state.ts';
import {
  appendEdit,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';

const T0 = 1_800_000_000_000;
const WINDOW = CLOUD_TRASH_LIFETIME_MS;
const BACKOFF = DEFAULT_ARCHIVE_BACKOFF.initialMs;
const attribution = { actor: 'tester', session: 'cleanup', summary: undefined };

let now = T0;
let fixture: SealFixture;
let archive: MemoryArchive;

async function open(
  options: { readonly deletedDocCleanup?: true; readonly trashLifetimeMs?: number } = {
    deletedDocCleanup: true,
    trashLifetimeMs: WINDOW,
  },
) {
  now = T0;
  fixture = await openSealFixture({ now: () => now, ...options });
  archive = fixture.archive;
}

afterEach(() => {
  fixture.close();
});

function run<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
  return fixture.db.transaction((tx) => tx.query<T>(sql, [...params]).rows);
}

async function page(name: DocumentPath, edits: number): Promise<SealDoc> {
  const doc = await createSealDoc(fixture, name);
  for (let edit = 1; edit <= edits; edit++) {
    await appendEdit(
      fixture,
      doc,
      (source) => {
        const text = source.getText('source');
        text.insert(text.length, `${name} edit ${edit} ${'x'.repeat(40)}\n`);
      },
      { actor: `agent-${edit}`, session: `session-${edit}`, at: 1_000 + edit },
    );
  }
  return doc;
}

type DeleteTarget =
  | { readonly scope: 'doc'; readonly path: DocumentPath }
  | { readonly scope: 'subtree'; readonly path: string };

async function deleteAt(target: DeleteTarget, at: number) {
  now = at;
  const deleted = await fixture.registry.delete({ ...target, attribution });
  if (!deleted.ok || deleted.tombstone === undefined)
    throw new Error(`delete ${target.path} failed`);
  return deleted.tombstone;
}

async function deletedAndDue(name: DocumentPath, edits: number): Promise<SealDoc> {
  const doc = await page(name, edits);
  await deleteAt({ scope: 'doc', path: name }, now);
  now += WINDOW;
  return doc;
}

function keyframeAt(doc: SealDoc, seq: number): Promise<unknown> {
  return fixture.db.transaction((tx) => writeReplayedKeyframe(tx, doc.docId, doc.epoch, seq));
}

function pass(overrides: Partial<CleanupPassOptions> = {}): Promise<CleanupPass> {
  return runCleanupPass({
    db: fixture.db,
    archive,
    files: { deleteStoredFile: async () => ({ ok: true }) },
    brainId: fixture.brainId,
    leaseKey: fixture.brainId,
    now: () => now,
    ...overrides,
  });
}

function cleanup(doc: SealDoc, overrides: Partial<CleanupOptions> = {}): Promise<CleanupRun> {
  return cleanupDocument({
    db: fixture.db,
    archive,
    leaseKey: fixture.brainId,
    docId: doc.docId,
    now: () => now,
    ...overrides,
  });
}

async function passUntilIdle(overrides: Partial<CleanupPassOptions> = {}): Promise<CleanupPass[]> {
  const passes: CleanupPass[] = [];
  for (let round = 0; round < 20; round++) {
    const result = await pass(overrides);
    passes.push(result);
    if (result.run.outcome === 'idle') return passes;
    if (result.run.outcome !== 'ran' && result.run.outcome !== 'entries')
      throw new Error(`pass ${result.run.outcome}`);
  }
  throw new Error('the pass never went idle');
}

async function local(doc: SealDoc) {
  const [state] = await run<{
    head_seq: number;
    archived_through: number;
    verified_through: number;
    truncated_through: number;
    live_bytes: number;
    block_cause: string | null;
    seal_due_at: number | null;
    truncated_session: string | null;
    truncated_actor_timestamp: number | null;
  }>('SELECT * FROM doc_log_state WHERE doc_id = $1 AND epoch = $2', [doc.docId, doc.epoch]);
  const count = async (sql: string) =>
    Number((await run<{ n: number }>(sql, [doc.docId]))[0]?.n ?? 0);
  return {
    headSeq: state === undefined ? null : Number(state.head_seq),
    archivedThrough: state === undefined ? null : Number(state.archived_through),
    verifiedThrough: state === undefined ? null : Number(state.verified_through),
    truncatedThrough: state === undefined ? null : Number(state.truncated_through),
    liveBytes: state === undefined ? null : Number(state.live_bytes),
    blockCause: state?.block_cause ?? null,
    sealDueAt: state?.seal_due_at ?? null,
    truncatedSession: state?.truncated_session ?? null,
    truncatedAt: state?.truncated_actor_timestamp ?? null,
    rows: await count('SELECT COUNT(*) AS n FROM doc_updates WHERE doc_id = $1'),
    rowChunks: await count('SELECT COUNT(*) AS n FROM doc_update_chunks WHERE doc_id = $1'),
    keyframes: await count('SELECT COUNT(*) AS n FROM doc_keyframes WHERE doc_id = $1'),
    keyframeChunks: await count('SELECT COUNT(*) AS n FROM doc_keyframe_chunks WHERE doc_id = $1'),
    anchors: await count(
      "SELECT COUNT(*) AS n FROM doc_archive_objects WHERE doc_id = $1 AND payload_type = 'keyframe' AND committed_at IS NOT NULL",
    ),
  };
}

async function job(doc: SealDoc) {
  const [row] = await run<{
    failures: number;
    retry_at: number | null;
    errors: number;
    parked: string | null;
    purged_bytes: number;
  }>('SELECT * FROM doc_cleanup WHERE doc_id = $1', [doc.docId]);
  return row === undefined
    ? undefined
    : {
        failures: Number(row.failures),
        retryAt: row.retry_at === null ? null : Number(row.retry_at),
        errors: Number(row.errors),
        parked: row.parked,
        purgedBytes: Number(row.purged_bytes),
      };
}

function dueAt(): Promise<number | null> {
  return fixture.db.transaction((tx) => readCleanupDue(tx));
}

async function alarmDueAt(): Promise<number | null> {
  const query = cleanupDueQuery();
  const [row] = await run<{ due: number | null }>(query.due, query.params);
  return row?.due === null || row?.due === undefined ? null : Number(row.due);
}

async function schedule() {
  const rows = await run<{ due_at: number | null; computed_at: number }>(
    'SELECT due_at, computed_at FROM doc_cleanup_schedule',
  );
  return rows.map((row) => ({
    dueAt: row.due_at === null ? null : Number(row.due_at),
    computedAt: Number(row.computed_at),
  }));
}

async function wakeAfterPass(result: CleanupPass) {
  return { pass: result.dueAt, derived: await dueAt(), alarm: await alarmDueAt() };
}

const erasedPage = {
  headSeq: null,
  rows: 0,
  rowChunks: 0,
  keyframes: 0,
  keyframeChunks: 0,
};

describe('due pages', () => {
  test('a deleted page is skipped by a pass inside its window and erased by the first pass after it ends', async () => {
    await open();
    const doc = await page(storedDocumentPath('notes.md'), 3);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('notes.md') }, T0 + 10);

    now = T0 + 10 + WINDOW - 1;
    expect(await pass()).toEqual({ run: { outcome: 'idle' }, dueAt: T0 + 10 + WINDOW });
    expect(await job(doc)).toBeUndefined();

    now = T0 + 10 + WINDOW;
    const first = await pass();
    expect(first.run).toMatchObject({
      outcome: 'ran',
      docId: doc.docId,
      run: { outcome: 'erased', batches: 1, rows: 3, keyframes: 0 },
    });
    expect(first.dueAt).toBeNull();
    expect(await local(doc)).toMatchObject({ ...erasedPage });
    expect(await job(doc)).toBeUndefined();
    expect(await pass()).toEqual({ run: { outcome: 'idle' }, dueAt: null });
  });

  test('a folder delete makes every page in it due, oldest tombstone first', async () => {
    await open();
    const monday = await page(storedDocumentPath('trip/monday.md'), 2);
    const tuesday = await page(storedDocumentPath('trip/tuesday.md'), 2);
    await deleteAt({ scope: 'subtree', path: 'trip' }, T0 + 10);
    now = T0 + 10 + WINDOW;

    const passes = await passUntilIdle();

    expect(passes.map((result) => result.run)).toEqual([
      expect.objectContaining({
        outcome: 'ran',
        run: expect.objectContaining({ outcome: 'erased' }),
      }),
      expect.objectContaining({
        outcome: 'ran',
        run: expect.objectContaining({ outcome: 'erased' }),
      }),
      { outcome: 'entries', assets: 0, folders: 1 },
      { outcome: 'idle' },
    ]);
    expect(await local(monday)).toMatchObject({ ...erasedPage });
    expect(await local(tuesday)).toMatchObject({ ...erasedPage });
  });

  test('a page deleted ten windows before any pass ran is erased by the first pass, and its restore then finds nothing', async () => {
    await open();
    const doc = await page(storedDocumentPath('old.md'), 2);
    const tombstone = await deleteAt({ scope: 'doc', path: storedDocumentPath('old.md') }, T0 + 10);
    now = T0 + 10 + 10 * WINDOW;

    expect((await pass()).run).toMatchObject({ outcome: 'ran', run: { outcome: 'erased' } });
    expect(await local(doc)).toMatchObject({ ...erasedPage });
    expect(await fixture.registry.restoreDeleted({ tombstone, attribution })).toMatchObject({
      ok: false,
    });
  });

  test('a page waiting on a backoff is skipped until its retry time, which is the wake time', async () => {
    await open();
    const doc = await page(storedDocumentPath('waiting.md'), 2);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('waiting.md') }, T0 + 10);
    now = T0 + 10 + WINDOW;
    await run('INSERT INTO doc_cleanup (doc_id, failures, retry_at) VALUES ($1, 1, $2)', [
      doc.docId,
      now + 5_000,
    ]);

    expect(await pass()).toEqual({ run: { outcome: 'idle' }, dueAt: now + 5_000 });
    now += 5_000;
    expect((await pass()).run).toMatchObject({ outcome: 'ran', run: { outcome: 'erased' } });
  });

  test('the wake time is the earliest of the next window end and the next retry time', async () => {
    await open();
    const retrying = await page(storedDocumentPath('retrying.md'), 1);
    await page(storedDocumentPath('tombstone.md'), 1);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('retrying.md') }, T0 + 10);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('tombstone.md') }, T0 + 50_000);
    await run('INSERT INTO doc_cleanup (doc_id, retry_at) VALUES ($1, $2)', [
      retrying.docId,
      T0 + 70_000,
    ]);

    expect(await dueAt()).toBe(T0 + 70_000);
    await run('UPDATE doc_cleanup SET retry_at = $1', [T0 + 50_000 + WINDOW + 1]);
    expect(await dueAt()).toBe(T0 + 50_000 + WINDOW);
    await run('UPDATE doc_cleanup SET retry_at = NULL');
    expect(await dueAt()).toBe(CLEANUP_DUE_NOW);
  });

  test('a brain with live pages and no tombstones has nothing due before or after a pass', async () => {
    await open();
    await page(storedDocumentPath('live.md'), 1);

    expect(await dueAt()).toBeNull();
    expect(await pass()).toEqual({ run: { outcome: 'idle' }, dueAt: null });
  });

  test('the due query binds the window as a parameter and names every table it reads', () => {
    const query = cleanupDueQuery();
    expect(query.params).toEqual([]);
    const read = [...query.due.matchAll(/(?:FROM|JOIN) ([a-z_]+)/g)].map((match) => match[1]);
    expect(new Set(read)).toEqual(new Set(query.tables));
  });

  test('a page whose tombstone cleared between the pick and the job inserts no job row', async () => {
    await open();
    const doc = await page(storedDocumentPath('revived.md'), 2);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('revived.md') }, T0 + 10);
    now = T0 + 10 + WINDOW;
    let revived = false;
    const db: CleanupPassOptions['db'] = {
      now: fixture.db.now,
      transaction: async (fn, options) => {
        const result = await fixture.db.transaction(fn, options);
        if (!revived && options?.mode === 'immediate') {
          revived = true;
          await run('UPDATE docs SET deleted_at = NULL WHERE doc_id = $1', [doc.docId]);
        }
        return result;
      },
    };

    const result = await pass({ db });

    expect(result.run).toEqual({
      outcome: 'ran',
      docId: doc.docId,
      run: { outcome: 'idle', reason: 'not-deleted' },
    });
    expect(await job(doc)).toBeUndefined();
    expect(await local(doc)).toMatchObject({ rows: 2 });
  });

  test('a direct run on a parked job whose retry time has not come is idle and leaves the park in place', async () => {
    await open();
    const doc = await deletedAndDue(storedDocumentPath('held.md'), 1);
    await run(
      'INSERT INTO doc_cleanup (doc_id, parked, failures, retry_at) VALUES ($1, $2, 1, $3)',
      [doc.docId, 'object-missing', now + 1],
    );

    expect(await cleanup(doc)).toEqual({ outcome: 'idle', reason: 'parked' });
    expect(await job(doc)).toMatchObject({
      parked: 'object-missing',
      failures: 1,
      retryAt: now + 1,
    });
    expect(await local(doc)).toMatchObject({ rows: 1 });
  });

  test('a page inside its window gets no job row from a direct run either', async () => {
    await open();
    const doc = await page(storedDocumentPath('fresh.md'), 1);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('fresh.md') }, T0 + 10);
    now = T0 + 10 + WINDOW - 1;

    expect(await cleanup(doc)).toEqual({ outcome: 'idle', reason: 'not-due' });
    expect(await job(doc)).toBeUndefined();
  });
});

test('erasing a page deletes its rebuild guard state', async () => {
  await open();
  const doc = await deletedAndDue(storedDocumentPath('heavy.md'), 1);
  const forgotten: string[] = [];
  const guard: RebuildGuard = {
    check: () => undefined,
    admit: async () => ({ kind: 'unwatched' }),
    recover: () => {},
    forget: (docId) => forgotten.push(docId),
  };

  const ran = await pass({ db: Object.assign(Object.create(fixture.db), { rebuildGuard: guard }) });

  expect(ran.run).toMatchObject({ outcome: 'ran', run: { outcome: 'erased' } });
  expect(forgotten).toEqual([doc.docId]);
});

describe('the stored wake time', () => {
  test('the alarm source reads the schedule row, the deletions since it and job rows only by key', async () => {
    await open();
    for (const name of [
      storedDocumentPath('old-1.md'),
      storedDocumentPath('old-2.md'),
      storedDocumentPath('old-3.md'),
    ])
      await deletedAndDue(name, 1);
    await passUntilIdle();
    for (const name of [
      storedDocumentPath('waiting-1.md'),
      storedDocumentPath('waiting-2.md'),
      storedDocumentPath('waiting-3.md'),
    ]) {
      await page(name, 1);
      await deleteAt({ scope: 'doc', path: name }, now);
    }
    expect((await pass()).run).toEqual({ outcome: 'idle' });
    expect(await alarmDueAt()).toBe(await dueAt());

    const query = cleanupDueQuery();
    const plan = await run<{ detail: string }>(`EXPLAIN QUERY PLAN ${query.due}`, query.params);
    expect(
      plan.map((step) => step.detail).filter((detail) => /^(SCAN|SEARCH) /.test(detail)),
    ).toEqual([
      'SEARCH doc_cleanup_schedule',
      'SEARCH d USING INDEX docs_deleted_at_idx (deleted_at>?)',
      'SEARCH doc_cleanup_schedule',
      'SEARCH job USING COVERING INDEX sqlite_autoindex_doc_cleanup_1 (doc_id=?)',
      'SEARCH stored_object_deletes USING COVERING INDEX stored_object_deletes_retry',
      'SEARCH (subquery-5)',
    ]);

    const [index] = await run<{ rootpage: number }>(
      "SELECT rootpage FROM sqlite_master WHERE name = 'docs_deleted_at_idx'",
    );
    const program = await run<{ opcode: string; p1: number; p2: number }>(
      `EXPLAIN ${query.due}`,
      query.params,
    );
    const cursors = new Set(
      program
        .filter((op) => op.opcode === 'OpenRead' && op.p2 === index?.rootpage)
        .map((op) => op.p1),
    );
    expect(
      program
        .filter((op) => op.opcode.startsWith('Seek') && cursors.has(op.p1))
        .map((op) => op.opcode),
    ).toEqual(['SeekGE']);
  });

  test('after a pass inside a fresh tombstone window, the alarm wakes at the window end', async () => {
    await open();
    await page(storedDocumentPath('fresh.md'), 1);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('fresh.md') }, T0 + 10);
    now = T0 + 20;

    expect(await wakeAfterPass(await pass())).toEqual({
      pass: T0 + 10 + WINDOW,
      derived: T0 + 10 + WINDOW,
      alarm: T0 + 10 + WINDOW,
    });
  });

  test('after a pass that backs off, the alarm wakes at the retry time', async () => {
    await open();
    await deletedAndDue(storedDocumentPath('outage.md'), 2);
    const crashed = await pass({
      onStep: (step) => {
        if (step === 'started') throw new Error('crash');
      },
    });

    expect(await wakeAfterPass(crashed)).toEqual({
      pass: now + BACKOFF,
      derived: now + BACKOFF,
      alarm: now + BACKOFF,
    });
  });

  test('after a pass that parks a page, the alarm wakes at the held retry time', async () => {
    await open();
    const doc = await deletedAndDue(storedDocumentPath('erroring.md'), 2);
    await run('INSERT INTO doc_cleanup (doc_id, failures, errors) VALUES ($1, 2, 2)', [doc.docId]);
    const parked = await pass({
      onStep: (step) => {
        if (step === 'started') throw new Error('crash');
      },
    });

    expect(parked.run).toMatchObject({ outcome: 'gave-up', cause: 'repeated-errors' });
    expect(await wakeAfterPass(parked)).toEqual({
      pass: now + 4 * HOLD_RETRY_MS,
      derived: now + 4 * HOLD_RETRY_MS,
      alarm: now + 4 * HOLD_RETRY_MS,
    });
  });

  test('after a pass that progresses part-way, the alarm wakes immediately', async () => {
    await open();
    await deletedAndDue(storedDocumentPath('big.md'), 6);
    const settings = {
      ...DEFAULT_CLEANUP_SETTINGS,
      maxRunBytes: 1,
      maxBatchBytes: 1,
      maxBatchRows: 4,
    };

    const result = await pass({ settings });

    expect(result.run).toMatchObject({ outcome: 'ran', run: { outcome: 'progressed' } });
    expect(await wakeAfterPass(result)).toEqual({
      pass: CLEANUP_DUE_NOW,
      derived: CLEANUP_DUE_NOW,
      alarm: CLEANUP_DUE_NOW,
    });
  });

  test('after the pass that purges the last page, the alarm has nothing to wake for', async () => {
    await open();
    await deletedAndDue(storedDocumentPath('gone.md'), 2);

    const passes = await passUntilIdle();

    expect(await wakeAfterPass(passes[passes.length - 1] as CleanupPass)).toEqual({
      pass: null,
      derived: null,
      alarm: null,
    });
    expect(await schedule()).toEqual([{ dueAt: null, computedAt: now }]);
  });

  test('a page deleted after a pass, even at the pass time itself, wakes the alarm at its window end with no new pass', async () => {
    await open();
    expect(await pass()).toEqual({ run: { outcome: 'idle' }, dueAt: null });
    expect(await schedule()).toEqual([{ dueAt: null, computedAt: T0 }]);

    await page(storedDocumentPath('same-instant.md'), 1);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('same-instant.md') }, T0);
    expect(await alarmDueAt()).toBe(T0 + WINDOW);

    await page(storedDocumentPath('later.md'), 1);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('later.md') }, T0 + 500);
    expect(await alarmDueAt()).toBe(T0 + WINDOW);
    expect(await schedule()).toEqual([{ dueAt: null, computedAt: T0 }]);
  });

  test('with no schedule row the alarm still finds old tombstones, and the first pass writes the row', async () => {
    await open();
    await page(storedDocumentPath('old.md'), 1);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('old.md') }, T0 + 10);
    now = T0 + 20;

    expect(await schedule()).toEqual([]);
    expect(await alarmDueAt()).toBe(T0 + 10 + WINDOW);

    expect(await pass()).toEqual({ run: { outcome: 'idle' }, dueAt: T0 + 10 + WINDOW });
    expect(await schedule()).toEqual([{ dueAt: T0 + 10 + WINDOW, computedAt: T0 + 20 }]);
    expect(await alarmDueAt()).toBe(T0 + 10 + WINDOW);
  });

  test('a repeat idle pass with nothing changed leaves the schedule row as the last write left it', async () => {
    await open();
    await page(storedDocumentPath('waiting.md'), 1);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('waiting.md') }, T0 + 10);
    now = T0 + 20;
    await pass();
    expect(await schedule()).toEqual([{ dueAt: T0 + 10 + WINDOW, computedAt: T0 + 20 }]);

    now = T0 + 30;
    expect(await pass()).toEqual({ run: { outcome: 'idle' }, dueAt: T0 + 10 + WINDOW });

    expect(await schedule()).toEqual([{ dueAt: T0 + 10 + WINDOW, computedAt: T0 + 20 }]);
    expect(await alarmDueAt()).toBe(T0 + 10 + WINDOW);
  });

  test('an import wipe clears the schedule row', async () => {
    await open();
    await page(storedDocumentPath('wiped.md'), 1);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('wiped.md') }, T0 + 10);
    await pass();
    expect(await schedule()).toHaveLength(1);

    await fixture.db.transaction((tx) => wipeBrainImport(tx, { brainId: fixture.brainId }));

    expect(await schedule()).toEqual([]);
    expect(await alarmDueAt()).toBeNull();
  });

  test('a page restored inside its window leaves an early wake, and the next pass is idle and clears it', async () => {
    await open();
    await page(storedDocumentPath('restored.md'), 1);
    const tombstone = await deleteAt(
      { scope: 'doc', path: storedDocumentPath('restored.md') },
      T0 + 10,
    );
    now = T0 + 20;
    await pass();
    now = T0 + 30;
    expect(await fixture.registry.restoreDeleted({ tombstone, attribution })).toMatchObject({
      ok: true,
    });

    expect(await dueAt()).toBeNull();
    expect(await alarmDueAt()).toBe(T0 + 10 + WINDOW);

    now = T0 + 10 + WINDOW;
    expect(await pass()).toEqual({ run: { outcome: 'idle' }, dueAt: null });
    expect(await schedule()).toEqual([{ dueAt: null, computedAt: T0 + 10 + WINDOW }]);
    expect(await alarmDueAt()).toBeNull();
  });
});

describe('crashes and parking', () => {
  const steps: CleanupStep[] = ['started', 'erased-batch'];

  test.each(steps)('a crash right after %s resumes and erases the page', async (crashAt) => {
    await open();
    const doc = await page(storedDocumentPath('crashy.md'), 4);
    await keyframeAt(doc, 2);
    await keyframeAt(doc, 4);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('crashy.md') }, now);
    now += WINDOW;

    const settings = { ...DEFAULT_CLEANUP_SETTINGS, maxBatchRows: 2 };
    const crashed = await pass({
      settings,
      onStep: (step) => {
        if (step === crashAt) throw new Error(`crash after ${step}`);
      },
    });
    expect(crashed.run).toMatchObject({
      outcome: 'backed-off',
      cause: 'cleanup-error',
      backoff: { failures: 1, retryAt: now + BACKOFF },
    });
    expect(await job(doc)).toMatchObject({ errors: 1, failures: 1, retryAt: now + BACKOFF });

    now += BACKOFF;
    const resumed = await pass({ settings });

    expect(resumed.run).toMatchObject({ outcome: 'ran', run: { outcome: 'erased' } });
    expect(await job(doc)).toBeUndefined();
    expect(await local(doc)).toMatchObject({ headSeq: null, rows: 0, keyframes: 0 });
  });

  test('three thrown errors in a row park the page as repeated-errors, retried on the held curve', async () => {
    await open();
    const doc = await deletedAndDue(storedDocumentPath('erroring.md'), 2);
    const crash = {
      onStep: (step: CleanupStep) => {
        if (step === 'started') throw new Error('crash');
      },
    };

    expect((await pass(crash)).run).toMatchObject({
      outcome: 'backed-off',
      backoff: { failures: 1 },
    });
    now += BACKOFF;
    expect((await pass(crash)).run).toMatchObject({
      outcome: 'backed-off',
      backoff: { failures: 2 },
    });
    now += 2 * BACKOFF;
    const parked = await pass(crash);

    expect(parked.run).toMatchObject({ outcome: 'gave-up', cause: 'repeated-errors', errors: 3 });
    const retryAt = now + 4 * HOLD_RETRY_MS;
    expect(parked.dueAt).toBe(retryAt);
    expect(await job(doc)).toMatchObject({
      parked: 'repeated-errors',
      failures: 3,
      errors: 3,
      retryAt,
    });

    now = retryAt - 1;
    expect(await pass()).toEqual({ run: { outcome: 'idle' }, dueAt: retryAt });
    now = retryAt;
    expect((await pass()).run).toMatchObject({ outcome: 'ran', run: { outcome: 'erased' } });
    expect(await job(doc)).toBeUndefined();
  });

  test('a lease that moved before a batch refuses the erase and deletes nothing', async () => {
    await open();
    const doc = await deletedAndDue(storedDocumentPath('fenced.md'), 2);

    const result = await cleanup(doc, {
      onStep: async (step) => {
        if (step !== 'started') return;
        await run(
          'INSERT INTO leases (lease_key, holder_id, fence_token, acquired_at, expires_at) VALUES ($1, $2, 3, 0, 1)',
          [fixture.brainId, 'other'],
        );
      },
    });

    expect(result).toMatchObject({ outcome: 'refused', reason: 'fence-token' });
    expect(await local(doc)).toMatchObject({ rows: 2 });
  });

  test('an import wipe while a job is in flight refuses the erase as stale without throwing', async () => {
    await open();
    const doc = await deletedAndDue(storedDocumentPath('wiped.md'), 2);

    const result = await pass({
      onStep: async (step) => {
        if (step !== 'started') return;
        await fixture.db.transaction((tx) => wipeBrainImport(tx, { brainId: fixture.brainId }));
      },
    });

    expect(result.run).toMatchObject({
      outcome: 'ran',
      run: { outcome: 'refused', reason: 'stale' },
    });
    expect(result.dueAt).toBeNull();
    expect(await job(doc)).toBeUndefined();
  });
});

describe('the cleanup counts', () => {
  async function counts(): Promise<Record<CleanupCountsField, number>> {
    const [row] = await run<Record<CleanupCountsField, number>>(
      CLEANUP_COUNTS_SQL,
      cleanupCountsParams(now),
    );
    if (row === undefined) throw new Error('no counts row');
    return row;
  }

  test('count one page in each state', async () => {
    await open();
    await page(storedDocumentPath('due.md'), 1);
    const inProgress = await page(storedDocumentPath('in-progress.md'), 1);
    const errored = await page(storedDocumentPath('errored.md'), 1);
    const erased = await page(storedDocumentPath('erased.md'), 1);
    await page(storedDocumentPath('waiting.md'), 1);
    for (const name of [
      storedDocumentPath('due.md'),
      storedDocumentPath('in-progress.md'),
      storedDocumentPath('errored.md'),
      storedDocumentPath('erased.md'),
    ]) {
      await deleteAt({ scope: 'doc', path: name }, T0 + 10);
    }
    await deleteAt({ scope: 'doc', path: storedDocumentPath('waiting.md') }, T0 + 20);
    now = T0 + 10 + WINDOW;
    for (const [doc, parked] of [
      [inProgress, null],
      [errored, 'repeated-errors'],
    ] as const) {
      await run('INSERT INTO doc_cleanup (doc_id, parked) VALUES ($1, $2)', [doc.docId, parked]);
    }
    expect(await cleanup(erased)).toMatchObject({ outcome: 'erased' });

    expect(await counts()).toEqual({
      cleanup_due: 1,
      cleanup_in_progress: 1,
      cleanup_parked_errors: 1,
    });
    expect(Object.keys(await counts())).toEqual([...CLEANUP_COUNTS_FIELDS]);
  });
});

describe('the stored Markdown of a deleted page', () => {
  const CANARY = 'canary-7f3c1a';

  async function mirroredPage(name: DocumentPath, text: string): Promise<SealDoc> {
    const doc = await createSealDoc(fixture, name);
    await appendEdit(fixture, doc, (source) => source.getText('source').insert(0, text), {
      at: now,
    });
    now += DEFAULT_SEARCH_DEBOUNCE.maxWaitMs;
    await new HeadMirrorProjection(fixture.db).alarm();
    expect(await storedMarkdown(doc)).toMatchObject({ heads: 1, chunks: 1 });
    return doc;
  }

  async function storedMarkdown(doc: SealDoc) {
    const count = async (sql: string, params: readonly unknown[] = [doc.docId]) =>
      Number((await run<{ n: number }>(sql, params))[0]?.n ?? 0);
    return {
      heads: await count('SELECT COUNT(*) AS n FROM doc_md_heads WHERE doc_id = $1'),
      chunks: await count('SELECT COUNT(*) AS n FROM doc_md_chunks WHERE doc_id = $1'),
      canaryChunks: await count(
        'SELECT COUNT(*) AS n FROM doc_md_chunks WHERE instr(md_text, $1) > 0',
        [CANARY],
      ),
    };
  }

  const gone = { heads: 0, chunks: 0, canaryChunks: 0 };

  test('an erased page keeps none of its stored Markdown', async () => {
    await open();
    const doc = await mirroredPage(
      storedDocumentPath('secret.md'),
      `# ${CANARY}\n\nSee [[elsewhere]] for ${CANARY}.\n`,
    );
    expect(await storedMarkdown(doc)).toEqual({ heads: 1, chunks: 1, canaryChunks: 1 });
    await deleteAt({ scope: 'doc', path: storedDocumentPath('secret.md') }, now);
    now += WINDOW;

    expect((await pass()).run).toMatchObject({ outcome: 'ran', run: { outcome: 'erased' } });

    expect(await storedMarkdown(doc)).toEqual(gone);
  });

  test('a page recreated at the deleted page’s path stores only its own text', async () => {
    await open();
    const old = await mirroredPage(storedDocumentPath('notes.md'), `${CANARY} old text\n`);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('notes.md') }, now);
    now += WINDOW;
    await passUntilIdle();

    const recreated = await mirroredPage(storedDocumentPath('notes.md'), 'fresh text\n');

    expect(recreated.docId).not.toBe(old.docId);
    expect(await storedMarkdown(old)).toEqual(gone);
    expect(await storedMarkdown(recreated)).toEqual({ heads: 1, chunks: 1, canaryChunks: 0 });
  });

  test('a page whose erase is held up by an archive outage loses its stored Markdown anyway', async () => {
    await open();
    const doc = await mirroredPage(storedDocumentPath('stuck.md'), `${CANARY} stuck text\n`);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('stuck.md') }, now);
    now += WINDOW;

    const held = await pass({ archive: { deletePrefix: async () => ARCHIVE_UNAVAILABLE } });

    expect(held.run).toMatchObject({ outcome: 'backed-off', cause: 'archive-unavailable' });
    expect(await local(doc)).toMatchObject({ rows: 1 });
    expect(await storedMarkdown(doc)).toEqual(gone);
  });
});

describe('the trash lifetime', () => {
  async function openCloud() {
    await open({ deletedDocCleanup: true, trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS });
  }

  async function onlyEntry(): Promise<string> {
    const [entry, ...rest] = await fixture.registry.listTrash();
    if (entry === undefined || rest.length > 0) throw new Error('expected one trash entry');
    return entry.id;
  }

  test('a page deleted outside the trash is erased by a pass at its delete time', async () => {
    await openCloud();
    const doc = await page(storedDocumentPath('gone.md'), 2);
    now = T0 + 10;
    const deleted = await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('gone.md'),
      attribution,
      permanent: true,
    });
    expect(deleted.ok).toBe(true);

    expect(await fixture.db.transaction((tx) => readCleanupDue(tx))).toBe(T0 + 10);
    expect((await pass()).run).toMatchObject({
      outcome: 'ran',
      docId: doc.docId,
      run: { outcome: 'erased' },
    });
    expect(await local(doc)).toMatchObject({ ...erasedPage });
  });

  test('a trashed page waits until its restorable time before cleanup', async () => {
    await openCloud();
    await page(storedDocumentPath('notes.md'), 2);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('notes.md') }, T0 + 10);

    expect(await fixture.db.transaction((tx) => readCleanupDue(tx))).toBe(
      T0 + 10 + CLOUD_TRASH_LIFETIME_MS,
    );
    now = T0 + 10 + CLOUD_TRASH_LIFETIME_MS - 1;
    expect((await pass()).run.outcome).toBe('idle');
    now += 1;
    expect((await pass()).run.outcome).not.toBe('idle');
  });

  test('deleting an entry for good makes its page due at that moment, and the next pass erases it', async () => {
    await openCloud();
    const doc = await page(storedDocumentPath('notes.md'), 2);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('notes.md') }, T0 + 10);
    const entryId = await onlyEntry();
    now = T0 + 20;
    expect((await pass()).run.outcome).toBe('idle');

    now = T0 + 30;
    expect(await fixture.registry.deleteTrashEntryForGood({ entryId })).toMatchObject({
      ok: true,
      state: 'deleted',
      entry: { id: entryId, path: 'notes.md' },
    });

    expect(await fixture.registry.listTrash()).toEqual([]);
    expect(await fixture.registry.restoreTrashEntry({ entryId, attribution })).toEqual({
      ok: false,
      reason: 'not-found',
    });
    const [schedule] = await run<{ due_at: number | null }>(
      'SELECT due_at FROM doc_cleanup_schedule WHERE brain_id = $1',
      [fixture.brainId],
    );
    expect(schedule?.due_at).toBe(T0 + 30);
    expect(await fixture.db.transaction((tx) => readCleanupDue(tx))).toBe(T0 + 30);
    expect((await pass()).run).toMatchObject({
      outcome: 'ran',
      docId: doc.docId,
      run: { outcome: 'erased' },
    });
    expect(await local(doc)).toMatchObject({ ...erasedPage });
  });

  test('emptying the trash makes every trashed page due at once, and the passes erase them all', async () => {
    await openCloud();
    const one = await page(storedDocumentPath('one.md'), 2);
    const two = await page(storedDocumentPath('two.md'), 2);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('one.md') }, T0 + 10);
    await deleteAt({ scope: 'doc', path: storedDocumentPath('two.md') }, T0 + 20);
    now = T0 + 30;
    expect((await pass()).run.outcome).toBe('idle');

    expect(await fixture.registry.emptyTrash({})).toEqual({ removed: 2 });

    expect(await fixture.registry.listTrash()).toEqual([]);
    expect((await passUntilIdle()).map((result) => result.run)).toEqual([
      expect.objectContaining({
        outcome: 'ran',
        docId: one.docId,
        run: expect.objectContaining({ outcome: 'erased' }),
      }),
      expect.objectContaining({
        outcome: 'ran',
        docId: two.docId,
        run: expect.objectContaining({ outcome: 'erased' }),
      }),
      { outcome: 'idle' },
    ]);
    expect(await local(one)).toMatchObject({ ...erasedPage });
    expect(await local(two)).toMatchObject({ ...erasedPage });
  });
});
