import { traceOperation } from '@inkeep/openknowledge-server/operation-tracing';
import { type DocId, getLogger } from '@inkeep/openknowledge-server/storage-core';
import type { ArchiveStore } from '../archive/archive.ts';
import { objectMetadata } from '../archive/object-codec.ts';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import { ArchiveSourceChecker } from './archive-source-check.ts';
import { mintArchiveTimeline } from './archive-timeline.ts';
import {
  type ArchiveLineage,
  type ArchiveObjectReceipt,
  ArchiveSourceGapError,
  type ArchiveWriterDeps,
  type ArchiveWriterSettings,
  type BuiltArchiveObject,
  buildRowObjects,
  DEFAULT_ARCHIVE_WRITER_SETTINGS,
} from './archive-writer.ts';
import { endAttempt, finishAttempt, interruptAttempt } from './attempts.ts';
import { reportLogBlocked } from './blocked.ts';
import { readFenceToken } from './fence.ts';
import { reportLogGap } from './gaps.ts';
import { blockLog, holdLog, type LogBlockCause } from './log-state.ts';
import { BufferMeter } from './payload-slices.ts';
import { readLogPending, recomputeLogPending } from './pending.ts';
import { replanPruneDue } from './prune-cut.ts';
import { doclogSpanOutcome } from './span-outcome.ts';

const log = getLogger('sqlite-storage:seal');

export const ARCHIVE_SEAL_EVENT = 'doclog.seal';

export interface ArchiveSealSettings {
  readonly maxAttemptRows: number;
  readonly maxAttemptBytes: number;
  readonly maxUnfinishedStarts: number;
  readonly inFlight: number;
  readonly writer: ArchiveWriterSettings;
}

export const DEFAULT_ARCHIVE_SEAL_SETTINGS: ArchiveSealSettings = Object.freeze({
  maxAttemptRows: 16_384,
  maxAttemptBytes: 24 * 1024 * 1024,
  maxUnfinishedStarts: 3,
  inFlight: 3,
  writer: DEFAULT_ARCHIVE_WRITER_SETTINGS,
});

export interface ArchiveSealAttempt extends ArchiveLineage {
  readonly from: number;
  readonly through: number;
  readonly plannedAt: number;
  readonly starts: number;
}

export type ArchiveSealStep = 'attempt-recorded' | 'uploaded' | 'committed';

export type ArchiveSealStepObserver = (
  step: ArchiveSealStep,
  attempt: ArchiveSealAttempt,
) => void | Promise<void>;

export interface ArchiveSealTotals {
  readonly objects: number;
  readonly adopted: number;
  readonly storedBytes: number;
  readonly uncompressedBytes: number;
}

export type ArchiveSealRun =
  | { readonly outcome: 'idle'; readonly reason: 'not-live' | 'nothing-pending' }
  | {
      readonly outcome: 'committed';
      readonly attempt: ArchiveSealAttempt;
      readonly totals: ArchiveSealTotals;
    }
  | { readonly outcome: 'blocked'; readonly cause: LogBlockCause }
  | { readonly outcome: 'backoff' }
  | { readonly outcome: 'too-large'; readonly unfinishedStarts: number }
  | { readonly outcome: 'verify-failed'; readonly problem: string }
  | { readonly outcome: 'fence-rejected' | 'deleted-during-seal' }
  | { readonly outcome: 'incomplete'; readonly shortfall: ArchiveSealShortfall };

export interface ArchiveSealShortfall {
  readonly check:
    | 'staged-rows'
    | 'first-seq'
    | 'last-seq'
    | 'fragmented-payloads'
    | 'incomplete-fragment-sets';
  readonly expected: number;
  readonly staged: number | null;
}

export function sealShortfallFields(shortfall: ArchiveSealShortfall) {
  return { failedCheck: shortfall.check, expected: shortfall.expected, staged: shortfall.staged };
}

export interface ArchiveSealOptions {
  readonly db: Pick<BrainDb, 'transaction' | 'now'>;
  readonly archive: ArchiveStore;
  readonly leaseKey: string;
  readonly docId: DocId;
  readonly epoch: string;
  readonly now?: () => number;
  readonly settings?: ArchiveSealSettings;
  readonly onStep?: ArchiveSealStepObserver;
  readonly deps?: ArchiveWriterDeps;
  readonly meter?: BufferMeter;
}

type ArchiveSealPlan =
  | {
      readonly planned: true;
      readonly partial: boolean;
      readonly attempt: ArchiveSealAttempt;
      readonly fenceToken: number | null;
    }
  | { readonly planned: false; readonly run: ArchiveSealRun };

interface SealState {
  readonly head_seq: number;
  readonly archived_through: number;
  readonly block_cause: LogBlockCause | null;
  readonly brain_id: string;
  readonly current_epoch: string;
  readonly deleted_at: number | null;
}

interface RecordedAttempt {
  readonly archive_timeline: string;
  readonly from_seq: number;
  readonly through_seq: number;
  readonly unfinished_starts: number;
  readonly planned_at: number;
}

function planRange(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  from: number,
  head: number,
  settings: ArchiveSealSettings,
):
  | { readonly ok: true; readonly through: number }
  | { readonly ok: false; readonly firstMissingSeq: number } {
  const rows = tx.query<{ seq: number; total_bytes: number }>(
    'SELECT seq, total_bytes FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq >= ? AND seq <= ? ORDER BY seq LIMIT ?',
    [docId, epoch, from, head, settings.maxAttemptRows],
  ).rows;
  let expected = from;
  let bytes = 0;
  for (const row of rows) {
    if (Number(row.seq) !== expected) return { ok: false, firstMissingSeq: expected };
    if (expected > from && bytes + Number(row.total_bytes) > settings.maxAttemptBytes) break;
    bytes += Number(row.total_bytes);
    expected += 1;
  }
  if (expected === from) return { ok: false, firstMissingSeq: from };
  if (
    rows.length < settings.maxAttemptRows &&
    expected <= head &&
    expected - from === rows.length
  ) {
    return { ok: false, firstMissingSeq: expected };
  }
  return { ok: true, through: expected - 1 };
}

function startAttempt(tx: BrainTransaction, docId: DocId, epoch: string, now: number): number {
  const row = tx.query<{ starts: number }>(
    'UPDATE doc_seal_attempts SET starts = starts + 1, unfinished_starts = unfinished_starts + 1, started_at = ? WHERE doc_id = ? AND epoch = ? RETURNING starts',
    [now, docId, epoch],
  ).rows[0];
  if (row === undefined) throw new Error('seal attempt record is missing');
  return Number(row.starts);
}

function sealQualifies(epoch: string, state: SealState): boolean {
  return state.current_epoch === epoch && state.deleted_at === null;
}

function planArchiveSeal(
  tx: BrainTransaction,
  options: ArchiveSealOptions,
  settings: ArchiveSealSettings,
  now: number,
): ArchiveSealPlan {
  const { docId, epoch } = options;
  const state = tx.query<SealState>(
    `SELECT s.head_seq, s.archived_through, s.block_cause, d.brain_id, d.current_epoch, d.deleted_at
       FROM doc_log_state s JOIN docs d ON d.doc_id = s.doc_id
      WHERE s.doc_id = ? AND s.epoch = ?`,
    [docId, epoch],
  ).rows[0];
  if (state === undefined || !sealQualifies(epoch, state)) {
    return { planned: false, run: { outcome: 'idle', reason: 'not-live' } };
  }
  if (state.block_cause !== null) {
    return { planned: false, run: { outcome: 'blocked', cause: state.block_cause } };
  }
  const head = Number(state.head_seq);
  const from = Number(state.archived_through) + 1;
  if (head < from) return { planned: false, run: { outcome: 'idle', reason: 'nothing-pending' } };
  const fenceToken = readFenceToken(tx, options.leaseKey);
  const recorded = tx.query<RecordedAttempt>(
    `SELECT archive_timeline, from_seq, through_seq, unfinished_starts, planned_at
       FROM doc_seal_attempts WHERE doc_id = ? AND epoch = ?`,
    [docId, epoch],
  ).rows[0];
  if (recorded !== undefined && Number(recorded.from_seq) === from) {
    const unfinishedStarts = Number(recorded.unfinished_starts);
    if (unfinishedStarts >= settings.maxUnfinishedStarts) {
      holdLog(tx, docId, epoch, 'too-large', now);
      reportLogBlocked({
        docId,
        epoch,
        cause: 'too-large',
        detail: 'seal attempts repeatedly ended before finishing',
        from,
        through: Number(recorded.through_seq),
        unfinishedStarts,
      });
      return { planned: false, run: { outcome: 'too-large', unfinishedStarts } };
    }
    return {
      planned: true,
      partial: Number(recorded.through_seq) < head,
      fenceToken,
      attempt: {
        brainId: state.brain_id,
        docId,
        epoch,
        archiveTimeline: recorded.archive_timeline,
        from,
        through: Number(recorded.through_seq),
        plannedAt: Number(recorded.planned_at),
        starts: startAttempt(tx, docId, epoch, now),
      },
    };
  }
  const range = planRange(tx, docId, epoch, from, head, settings);
  if (!range.ok) {
    blockLog(tx, docId, epoch, 'gap');
    reportLogGap({ docId, epoch, firstMissingSeq: range.firstMissingSeq }, 'seal');
    return { planned: false, run: { outcome: 'blocked', cause: 'gap' } };
  }
  const archiveTimeline = mintArchiveTimeline(tx, state.brain_id, now);
  tx.query(
    'DELETE FROM doc_archive_objects WHERE doc_id = ? AND epoch = ? AND committed_at IS NULL',
    [docId, epoch],
  );
  tx.query(
    `INSERT INTO doc_seal_attempts (doc_id, epoch, archive_timeline, from_seq, through_seq, planned_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (doc_id, epoch) DO UPDATE SET archive_timeline = excluded.archive_timeline,
       from_seq = excluded.from_seq, through_seq = excluded.through_seq,
       starts = 0, unfinished_starts = 0, planned_at = excluded.planned_at, started_at = NULL`,
    [docId, epoch, archiveTimeline, from, range.through, now],
  );
  return {
    planned: true,
    partial: range.through < head,
    fenceToken,
    attempt: {
      brainId: state.brain_id,
      docId,
      epoch,
      archiveTimeline,
      from,
      through: range.through,
      plannedAt: now,
      starts: startAttempt(tx, docId, epoch, now),
    },
  };
}

type Landing =
  | { readonly landed: true; readonly adopted: boolean }
  | { readonly landed: false; readonly outcome: 'backoff' }
  | { readonly landed: false; readonly outcome: 'conflict'; readonly detail: string };

async function adoptStored(archive: ArchiveStore, object: BuiltArchiveObject): Promise<Landing> {
  const stored = await archive.head(object.key);
  if (!stored.ok) return { landed: false, outcome: 'backoff' };
  if (stored.sha256 === object.receipt.sha256 && stored.size === object.receipt.storedBytes) {
    return { landed: true, adopted: true };
  }
  return {
    landed: false,
    outcome: 'conflict',
    detail: `${object.key} holds ${stored.size} bytes with checksum ${stored.sha256 ?? 'none'}, not this object`,
  };
}

export async function uploadArchiveObject(
  archive: ArchiveStore,
  object: BuiltArchiveObject,
): Promise<Landing> {
  const put = await archive.put(
    object.key,
    object.encoded.bytes,
    objectMetadata(object.encoded.header),
    { sha256: object.receipt.sha256 },
  );
  if (put.ok) return { landed: true, adopted: false };
  switch (put.reason) {
    case 'already-exists':
    case 'unavailable':
      return adoptStored(archive, object);
    case 'checksum-mismatch':
      return { landed: false, outcome: 'backoff' };
    case 'lock-refused':
      return {
        landed: false,
        outcome: 'conflict',
        detail: `${object.key} is refused by a bucket lock`,
      };
  }
}

export function stageReceipt(
  tx: BrainTransaction,
  attempt: Pick<ArchiveSealAttempt, 'docId' | 'epoch' | 'archiveTimeline' | 'plannedAt'>,
  key: string,
  receipt: ArchiveObjectReceipt,
): void {
  tx.query(
    `INSERT INTO doc_archive_objects (doc_id, epoch, object_key, archive_timeline, attempt_planned_at, kind,
       from_seq, through_seq, payload_type, fragment_index, fragment_offset, payload_total, stored_bytes,
       uncompressed_bytes, sha256, content_sha256)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (doc_id, epoch, object_key) DO UPDATE
       SET attempt_planned_at = excluded.attempt_planned_at
       WHERE doc_archive_objects.committed_at IS NULL`,
    [
      attempt.docId,
      attempt.epoch,
      key,
      attempt.archiveTimeline,
      attempt.plannedAt,
      receipt.kind,
      receipt.from,
      receipt.through,
      receipt.payloadType,
      receipt.fragmentIndex,
      receipt.fragmentOffset,
      receipt.payloadTotal,
      receipt.storedBytes,
      receipt.uncompressedBytes,
      receipt.sha256,
      receipt.contentSha256,
    ],
  );
}

type UploadRun =
  | { readonly ok: true; readonly totals: ArchiveSealTotals; readonly fragmentedRows: number }
  | { readonly ok: false; readonly outcome: 'backoff' }
  | { readonly ok: false; readonly outcome: 'conflict'; readonly detail: string }
  | { readonly ok: false; readonly outcome: 'verify-failed'; readonly problem: string };

export async function uploadChecked(
  options: {
    readonly db: Pick<BrainDb, 'transaction'>;
    readonly archive: ArchiveStore;
    readonly inFlight: number;
    readonly stage: (object: BuiltArchiveObject) => Promise<void>;
  },
  checker: ArchiveSourceChecker,
  objects: AsyncIterable<BuiltArchiveObject>,
): Promise<UploadRun> {
  const pending = new Set<Promise<void>>();
  let failure: UploadRun | undefined;
  let thrown: { readonly error: unknown } | undefined;
  let objectCount = 0;
  let adopted = 0;
  let storedBytes = 0;
  let uncompressedBytes = 0;
  let fragmentedRows = 0;
  const upload = async (object: BuiltArchiveObject) => {
    try {
      const landing = await uploadArchiveObject(options.archive, object);
      if (!landing.landed) {
        failure ??=
          landing.outcome === 'backoff'
            ? { ok: false, outcome: 'backoff' }
            : { ok: false, outcome: 'conflict', detail: landing.detail };
        return;
      }
      await options.stage(object);
      objectCount += 1;
      if (landing.adopted) adopted += 1;
      storedBytes += object.receipt.storedBytes;
      uncompressedBytes += object.receipt.uncompressedBytes;
    } catch (error) {
      thrown ??= { error };
    } finally {
      object.release();
    }
  };
  try {
    for await (const object of objects) {
      if (failure !== undefined || thrown !== undefined) {
        object.release();
        break;
      }
      const checked = await checker.check(object).catch((error: unknown) => {
        object.release();
        throw error;
      });
      if (!checked.ok) {
        object.release();
        failure = { ok: false, outcome: 'verify-failed', problem: checked.problem };
        break;
      }
      fragmentedRows += object.rows.filter((row) => !row.inline).length;
      while (pending.size >= options.inFlight) await Promise.race(pending);
      const task = upload(object).then(() => {
        pending.delete(task);
      });
      pending.add(task);
    }
  } finally {
    await Promise.all(pending);
  }
  if (thrown !== undefined) throw thrown.error;
  if (failure !== undefined) return failure;
  const finished = checker.finish();
  if (!finished.ok) return { ok: false, outcome: 'verify-failed', problem: finished.problem };
  return {
    ok: true,
    totals: { objects: objectCount, adopted, storedBytes, uncompressedBytes },
    fragmentedRows,
  };
}

type CommitRefusal = Extract<
  ArchiveSealRun,
  { readonly outcome: 'fence-rejected' | 'deleted-during-seal' | 'incomplete' }
>;

function commitRefusal(
  tx: BrainTransaction,
  attempt: ArchiveSealAttempt,
  leaseKey: string,
  fenceToken: number | null,
  fragmentedRows: number,
): CommitRefusal | undefined {
  if (readFenceToken(tx, leaseKey) !== fenceToken) return { outcome: 'fence-rejected' };
  const doc = tx.query<{ current_epoch: string; deleted_at: number | null }>(
    'SELECT current_epoch, deleted_at FROM docs WHERE doc_id = ?',
    [attempt.docId],
  ).rows[0];
  if (doc === undefined || doc.deleted_at !== null) return { outcome: 'deleted-during-seal' };
  const state = tx.query<{ archived_through: number; block_cause: string | null }>(
    'SELECT archived_through, block_cause FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
    [attempt.docId, attempt.epoch],
  ).rows[0];
  const recorded = tx.query<{ planned_at: number }>(
    'SELECT planned_at FROM doc_seal_attempts WHERE doc_id = ? AND epoch = ?',
    [attempt.docId, attempt.epoch],
  ).rows[0];
  if (
    doc.current_epoch !== attempt.epoch ||
    state === undefined ||
    state.block_cause !== null ||
    Number(state.archived_through) !== attempt.from - 1 ||
    recorded === undefined ||
    Number(recorded.planned_at) !== attempt.plannedAt
  ) {
    return { outcome: 'fence-rejected' };
  }
  const rows = tx.query<{
    objects: number;
    rows: number;
    first: number | null;
    last: number | null;
  }>(
    `SELECT COUNT(*) AS objects, COALESCE(SUM(through_seq - from_seq + 1), 0) AS rows,
            MIN(from_seq) AS first, MAX(through_seq) AS last
       FROM doc_archive_objects
      WHERE doc_id = ? AND epoch = ? AND attempt_planned_at = ? AND committed_at IS NULL AND kind = 'rows'`,
    [attempt.docId, attempt.epoch, attempt.plannedAt],
  ).rows[0];
  const fragments = tx.query<{ payloads: number; incomplete: number }>(
    `SELECT COUNT(*) AS payloads,
            COALESCE(SUM(bytes <> total OR objects <> last_index + 1), 0) AS incomplete
       FROM (SELECT from_seq, SUM(uncompressed_bytes) AS bytes, MAX(payload_total) AS total,
                    COUNT(*) AS objects, MAX(fragment_index) AS last_index
               FROM doc_archive_objects
              WHERE doc_id = ? AND epoch = ? AND attempt_planned_at = ? AND committed_at IS NULL
                AND kind = 'fragment' AND payload_type = 'row'
              GROUP BY from_seq)`,
    [attempt.docId, attempt.epoch, attempt.plannedAt],
  ).rows[0];
  if (rows === undefined || fragments === undefined) {
    throw new Error('seal commit aggregate returned no row');
  }
  const shortfall = stagedShortfall(attempt, fragmentedRows, rows, fragments);
  return shortfall === undefined ? undefined : { outcome: 'incomplete', shortfall };
}

function stagedShortfall(
  attempt: ArchiveSealAttempt,
  fragmentedRows: number,
  rows: { rows: number; first: number | null; last: number | null },
  fragments: { payloads: number; incomplete: number },
): ArchiveSealShortfall | undefined {
  const expectedRows = attempt.through - attempt.from + 1;
  const stagedRows = Number(rows.rows);
  if (stagedRows !== expectedRows) {
    return { check: 'staged-rows', expected: expectedRows, staged: stagedRows };
  }
  const first = rows.first === null ? null : Number(rows.first);
  if (first !== attempt.from) return { check: 'first-seq', expected: attempt.from, staged: first };
  const last = rows.last === null ? null : Number(rows.last);
  if (last !== attempt.through) {
    return { check: 'last-seq', expected: attempt.through, staged: last };
  }
  const payloads = Number(fragments.payloads);
  if (payloads !== fragmentedRows) {
    return { check: 'fragmented-payloads', expected: fragmentedRows, staged: payloads };
  }
  const incomplete = Number(fragments.incomplete);
  if (incomplete !== 0) {
    return { check: 'incomplete-fragment-sets', expected: 0, staged: incomplete };
  }
  return undefined;
}

function commitArchiveSeal(
  tx: BrainTransaction,
  plan: Extract<ArchiveSealPlan, { planned: true }>,
  leaseKey: string,
  fragmentedRows: number,
  committedAt: number,
  oldestPendingAt: number | null,
): CommitRefusal | 'committed' {
  const { attempt, fenceToken } = plan;
  const refusal = commitRefusal(tx, attempt, leaseKey, fenceToken, fragmentedRows);
  if (refusal?.outcome === 'incomplete') {
    tx.query('DELETE FROM doc_seal_attempts WHERE doc_id = ? AND epoch = ?', [
      attempt.docId,
      attempt.epoch,
    ]);
    return refusal;
  }
  if (refusal !== undefined) {
    endAttempt(tx, 'seal', attempt.docId, attempt.epoch);
    return refusal;
  }
  tx.query(
    `UPDATE doc_archive_objects SET committed_at = ?
      WHERE doc_id = ? AND epoch = ? AND attempt_planned_at = ? AND committed_at IS NULL
        AND (kind = 'rows' OR payload_type = 'row')`,
    [committedAt, attempt.docId, attempt.epoch, attempt.plannedAt],
  );
  tx.query('UPDATE doc_log_state SET archived_through = ? WHERE doc_id = ? AND epoch = ?', [
    attempt.through,
    attempt.docId,
    attempt.epoch,
  ]);
  recomputeLogPending(
    tx,
    attempt.docId,
    attempt.epoch,
    committedAt,
    plan.partial ? oldestPendingAt : null,
  );
  finishAttempt(tx, 'seal', attempt.docId, attempt.epoch);
  replanPruneDue(tx, attempt.docId, attempt.epoch);
  return 'committed';
}

export async function sealArchive(options: ArchiveSealOptions): Promise<ArchiveSealRun> {
  return traceOperation('doclog.seal', {}, async (span) => {
    const result = await sealArchiveInner(options);
    span.set({ doclog_result: result.outcome, outcome: doclogSpanOutcome(result.outcome) });
    if (result.outcome === 'committed') {
      span.set({
        rows: result.attempt.through - result.attempt.from + 1,
        parts: result.totals.objects,
        bytes: result.totals.storedBytes,
      });
    }
    return result;
  });
}

async function sealArchiveInner(options: ArchiveSealOptions): Promise<ArchiveSealRun> {
  const { db, archive, leaseKey, docId, epoch } = options;
  const now = options.now ?? db.now;
  const settings = options.settings ?? DEFAULT_ARCHIVE_SEAL_SETTINGS;
  const startedAt = now();
  const planned = await db.transaction(
    (tx) => ({
      plan: planArchiveSeal(tx, options, settings, startedAt),
      oldestPendingAt: readLogPending(tx, docId, epoch)?.since ?? null,
    }),
    { mode: 'immediate' },
  );
  const { plan, oldestPendingAt } = planned;
  const report = (run: ArchiveSealRun, attempt?: ArchiveSealAttempt) =>
    reportSeal(run, { docId, epoch, attempt, startedAt, endedAt: now(), oldestPendingAt });
  if (!plan.planned) {
    if (plan.run.outcome !== 'idle') report(plan.run);
    return plan.run;
  }
  const { attempt } = plan;
  await options.onStep?.('attempt-recorded', attempt);
  const meter = options.meter ?? new BufferMeter();
  const checker = new ArchiveSourceChecker(db, attempt);
  const stage = (object: BuiltArchiveObject) =>
    db.transaction(
      (tx) => {
        const current = tx.query<{ planned_at: number }>(
          'SELECT planned_at FROM doc_seal_attempts WHERE doc_id = ? AND epoch = ?',
          [docId, epoch],
        ).rows[0];
        if (current !== undefined && Number(current.planned_at) === attempt.plannedAt) {
          stageReceipt(tx, attempt, object.key, object.receipt);
        }
      },
      { mode: 'immediate' },
    );
  let upload: UploadRun;
  try {
    upload = await uploadChecked(
      { db, archive, inFlight: settings.inFlight, stage },
      checker,
      buildRowObjects(db, attempt, meter, settings.writer, options.deps),
    );
  } catch (error) {
    if (!(error instanceof ArchiveSourceGapError)) throw error;
    await db.transaction(
      (tx) => {
        blockLog(tx, docId, epoch, 'gap');
        endAttempt(tx, 'seal', docId, epoch);
      },
      { mode: 'immediate' },
    );
    reportLogGap({ docId, epoch, firstMissingSeq: error.firstMissingSeq }, 'seal');
    const run: ArchiveSealRun = { outcome: 'blocked', cause: 'gap' };
    report(run, attempt);
    return run;
  }
  if (!upload.ok) {
    if (upload.outcome === 'backoff') {
      await db.transaction((tx) => interruptAttempt(tx, 'seal', docId, epoch), {
        mode: 'immediate',
      });
      const run: ArchiveSealRun = { outcome: 'backoff' };
      report(run, attempt);
      return run;
    }
    const cause = upload.outcome === 'verify-failed' ? 'verify-failed' : 'archive-conflict';
    const detail = upload.outcome === 'verify-failed' ? upload.problem : upload.detail;
    await db.transaction(
      (tx) => {
        blockLog(tx, docId, epoch, cause);
        endAttempt(tx, 'seal', docId, epoch);
      },
      { mode: 'immediate' },
    );
    reportLogBlocked({ docId, epoch, cause, detail, from: attempt.from, through: attempt.through });
    const run: ArchiveSealRun =
      upload.outcome === 'verify-failed'
        ? { outcome: 'verify-failed', problem: upload.problem }
        : { outcome: 'blocked', cause: 'archive-conflict' };
    report(run, attempt);
    return run;
  }
  await options.onStep?.('uploaded', attempt);
  const committed = await db.transaction(
    (tx) => commitArchiveSeal(tx, plan, leaseKey, upload.fragmentedRows, now(), oldestPendingAt),
    { mode: 'immediate' },
  );
  if (committed !== 'committed') {
    report(committed, attempt);
    return committed;
  }
  await options.onStep?.('committed', attempt);
  const run: ArchiveSealRun = { outcome: 'committed', attempt, totals: upload.totals };
  report(run, attempt);
  return run;
}

function reportSeal(
  run: ArchiveSealRun,
  context: {
    readonly docId: DocId;
    readonly epoch: string;
    readonly attempt: ArchiveSealAttempt | undefined;
    readonly startedAt: number;
    readonly endedAt: number;
    readonly oldestPendingAt: number | null;
  },
): void {
  const { attempt } = context;
  const fields = {
    event: ARCHIVE_SEAL_EVENT,
    outcome: run.outcome,
    docId: context.docId,
    epoch: context.epoch,
    ...(attempt === undefined
      ? {}
      : { from: attempt.from, through: attempt.through, starts: attempt.starts }),
    ...(run.outcome === 'blocked' ? { cause: run.cause } : {}),
    ...(run.outcome === 'verify-failed' ? { detail: run.problem } : {}),
    ...(run.outcome === 'incomplete' ? sealShortfallFields(run.shortfall) : {}),
    ...(run.outcome === 'committed'
      ? {
          objects: run.totals.objects,
          adopted: run.totals.adopted,
          objectBytes: run.totals.storedBytes,
          uncompressedBytes: run.totals.uncompressedBytes,
        }
      : {}),
    durationMs: Math.max(0, context.endedAt - context.startedAt),
    oldestRowAgeMs:
      context.oldestPendingAt === null
        ? null
        : Math.max(0, context.endedAt - context.oldestPendingAt),
  };
  if (run.outcome === 'committed') log.info(fields, 'document history archived');
  else if (run.outcome === 'backoff' || run.outcome === 'fence-rejected') {
    log.warn(fields, 'document seal did not commit');
  } else if (run.outcome === 'deleted-during-seal') {
    log.info(fields, 'document was deleted while its seal ran');
  } else log.error(fields, 'document seal was refused');
}
