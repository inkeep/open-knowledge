import { documentSourceBytes } from '@inkeep/openknowledge-core/cloud-constants';
import { classifyOperationError } from '@inkeep/openknowledge-server/operation-tracing';
import type { DocId, RebuildRefusalReason } from '@inkeep/openknowledge-server/storage-runtime';
import {
  encodeEpochCarrier,
  epochCarrierClientId,
  getLogger,
  incrementKeyframePruneError,
  incrementKeyframeWriteError,
  type RuntimeLogger,
  withSpan,
} from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import { dbErrorFields, redactDbError } from '../db/error-fields.ts';
import type { BrainDb, BrainTransaction } from '../db/open.ts';
import { reportLogGap } from '../doclog/gaps.ts';
import { historyWindow } from '../doclog/history-window.ts';
import { type LogKeyframeWrite, writeLogKeyframe } from '../doclog/keyframes.ts';
import { blockLog, EMPTY_LOG_HEAD, readLogHead } from '../doclog/log-state.ts';
import { pruneKeyframeBatch } from './keyframe-retention.ts';
import {
  advanceSnapshot,
  type Baseline,
  baselineOf,
  diffSnapshots,
  encodeLiveKeyframe,
  hasPending,
  type LiveMiss,
  liveSnapshotWithoutCarrier,
  type SnapshotDivergence,
} from './live-snapshot.ts';
import { readBinaryPayloadRange } from './payloads.ts';
import { guardRebuild, RebuildRefusedError } from './rebuild-guard.ts';
import { replayContiguous } from './replay.ts';
import { readStoredBytes, readStoredStateSize } from './stored-state-size.ts';

const defaultLog = getLogger('sqlite-storage:keyframe');

const DEFAULT_KEYFRAME_CADENCE = 50;

const MAX_CADENCE_MULTIPLE = 10;

const KEYFRAME_BYTES_PER_TAIL_BYTE = 10;

const KEYFRAME_SPAN = 'persistence.cloud.keyframe';
const ATTR_KEYFRAME_CADENCE = 'persistence.cloud.keyframe.cadence';
const ATTR_KEYFRAME_UPTO_SEQ = 'persistence.cloud.keyframe.upto_seq';
const ATTR_KEYFRAME_SOURCE = 'persistence.cloud.keyframe.source';
const ATTR_KEYFRAME_LIVE_MISS = 'persistence.cloud.keyframe.live_miss';
const ATTR_KEYFRAME_LIVE_DEFERRALS = 'persistence.cloud.keyframe.live_deferrals';

const MAX_LIVE_DEFERRALS = 3;

type MissPolicy = 'retry' | 'fallback' | 'hold';

const LIVE_MISS_POLICY: Readonly<Record<LiveMiss, MissPolicy>> = {
  'not-resident': 'fallback',
  'no-baseline': 'fallback',
  pending: 'fallback',
  'stored-gap': 'retry',
  'stamp-client-content': 'hold',
  'stored-ahead': 'retry',
  'live-ahead': 'retry',
  'delete-set': 'retry',
  'deferrals-exhausted': 'fallback',
};

type KeyframeLogger = Pick<RuntimeLogger, 'info' | 'warn'>;

interface KeyframeWriterOptions {
  readonly db: BrainDb;
  readonly cadence?: number;
  readonly log?: KeyframeLogger;
  readonly now?: () => number;
}

export type KeyframeOutcome =
  | { readonly written: true; readonly uptoSeq: number; readonly source: 'live' | 'replay' }
  | { readonly written: false; readonly reason: 'not-due' }
  | { readonly written: false; readonly reason: 'gap-blocked' }
  | { readonly written: false; readonly reason: 'stamp-client-content' }
  | {
      readonly written: false;
      readonly reason: 'rebuild-refused';
      readonly refusal: RebuildRefusalReason;
    }
  | {
      readonly written: false;
      readonly reason: 'deferred';
      readonly miss: LiveMiss;
      readonly deferrals: number;
    }
  | { readonly written: false; readonly reason: 'error'; readonly error: unknown };

export interface AdoptInput {
  readonly docId: DocId;
  readonly epoch: string;
  readonly doc: Y.Doc;
  readonly seq: number;
  readonly carrier: number;
}

interface Resident {
  readonly doc: Y.Doc;
  readonly carrier: number;
  readonly stampClock: number;
  baseline: Baseline | undefined;
  deferrals: number;
}

type LiveAttempt =
  | { readonly kind: 'not-due' }
  | { readonly kind: 'gap-blocked' }
  | {
      readonly kind: 'written';
      readonly uptoSeq: number;
      readonly baseline: Baseline;
      readonly keyframeBytes: number;
      readonly sourceBytes: number;
    }
  | { readonly kind: 'diverged'; readonly miss: SnapshotDivergence; readonly baseline: Baseline }
  | { readonly kind: 'miss'; readonly miss: LiveMiss };

interface RecordAppendInput {
  readonly docId: DocId;
  readonly epoch: string;
  readonly count: number;
  readonly bytes: number;
}

interface RecordReplayInput {
  readonly docId: DocId;
  readonly epoch: string;
  readonly replayed: number;
}

interface TailEstimate {
  readonly rows: number;
  readonly bytes: number;
  readonly checkAt: number;
  readonly checkAtBytes: number;
}

interface SegmentTail {
  readonly rows: number;
  readonly bytes: number;
  readonly keyframeBytes: number | null;
}

function blockBytesAfter(keyframeBytes: number | null): number {
  return historyWindow(keyframeBytes ?? 0).blockBytes;
}

export function keyframeDue(tail: SegmentTail, cadence = DEFAULT_KEYFRAME_CADENCE): boolean {
  if (tail.rows > 0 && tail.bytes >= blockBytesAfter(tail.keyframeBytes)) return true;
  if (tail.rows < cadence) return false;
  if (tail.keyframeBytes === null) return true;
  if (tail.rows >= cadence * MAX_CADENCE_MULTIPLE) return true;
  return tail.bytes * KEYFRAME_BYTES_PER_TAIL_BYTE >= tail.keyframeBytes;
}

const NOT_DUE: KeyframeOutcome = { written: false, reason: 'not-due' };

const GAP_BLOCKED: KeyframeOutcome = { written: false, reason: 'gap-blocked' };

const STAMP_CLIENT_CONTENT: KeyframeOutcome = { written: false, reason: 'stamp-client-content' };

const REBUILD_REFUSED = {
  quarantined: { written: false, reason: 'rebuild-refused', refusal: 'quarantined' },
  busy: { written: false, reason: 'rebuild-refused', refusal: 'busy' },
} as const satisfies Record<RebuildRefusalReason, KeyframeOutcome>;

function attemptLiveInTransaction(
  tx: BrainTransaction,
  resident: Resident,
  docId: DocId,
  epoch: string,
): LiveAttempt {
  const uptoSeq = readLogHead(tx, docId, epoch);
  if (uptoSeq === EMPTY_LOG_HEAD) return { kind: 'not-due' };
  if (resident.doc.isDestroyed) return { kind: 'miss', miss: 'not-resident' };
  if (!resident.baseline) return { kind: 'miss', miss: 'no-baseline' };
  if (hasPending(resident.doc)) return { kind: 'miss', miss: 'pending' };
  const tail = readBinaryPayloadRange(
    tx,
    'update',
    { docId, epoch },
    resident.baseline.seq,
    uptoSeq,
  );
  const stored = advanceSnapshot(resident.baseline, tail);
  if (!stored) return { kind: 'miss', miss: 'stored-gap' };
  const live = liveSnapshotWithoutCarrier(resident.doc, resident.carrier);
  if ((live.carrierClock ?? 0) > resident.stampClock) {
    return { kind: 'miss', miss: 'stamp-client-content' };
  }
  const divergence = diffSnapshots(live.snapshot, stored);
  if (divergence) {
    return { kind: 'diverged', miss: divergence, baseline: { seq: uptoSeq, snapshot: stored } };
  }
  const bytes = encodeLiveKeyframe(resident.doc, resident.carrier, live.carrierClock);
  const write = writeLogKeyframe(tx, {
    docId,
    epoch,
    uptoSeq,
    bytes,
  });
  if (!write.written) return { kind: 'gap-blocked' };
  return {
    kind: 'written',
    uptoSeq,
    baseline: { seq: uptoSeq, snapshot: live.snapshot },
    keyframeBytes: bytes.byteLength,
    sourceBytes: documentSourceBytes(resident.doc.getText('source').toString()),
  };
}

interface LandedRows {
  readonly rows: number;
  readonly bytes: number;
}

const NO_ROWS_LANDED: LandedRows = Object.freeze({ rows: 0, bytes: 0 });

function stampClockOf(input: AdoptInput): number {
  const stamp = Y.encodeStateVectorFromUpdate(encodeEpochCarrier(input.docId, input.epoch));
  return Y.decodeStateVector(stamp).get(input.carrier) ?? 0;
}

function segmentKey(docId: DocId, epoch: string): string {
  return `${docId} ${epoch}`;
}

export class KeyframeWriter {
  private readonly db: BrainDb;
  private readonly cadence: number;
  private readonly log: KeyframeLogger;
  private readonly now: () => number;
  private readonly tails = new Map<string, TailEstimate>();
  private readonly assessing = new Map<string, Promise<KeyframeOutcome>>();
  private readonly landedWhileAssessing = new Map<string, LandedRows>();
  private readonly residents = new Map<string, Resident>();

  constructor(options: KeyframeWriterOptions) {
    this.db = options.db;
    this.cadence = options.cadence ?? DEFAULT_KEYFRAME_CADENCE;
    this.log = options.log ?? defaultLog;
    this.now = options.now ?? (() => this.db.now());
  }

  recordAppend(input: RecordAppendInput): Promise<KeyframeOutcome> {
    const key = segmentKey(input.docId, input.epoch);
    const running = this.assessing.get(key);
    if (running) {
      const landed = this.landedWhileAssessing.get(key);
      this.landedWhileAssessing.set(key, {
        rows: (landed?.rows ?? 0) + input.count,
        bytes: (landed?.bytes ?? 0) + input.bytes,
      });
      return running;
    }
    const known = this.tails.get(key);
    if (!known) return this.assess(key, input.docId, input.epoch);
    const rows = known.rows + input.count;
    const bytes = known.bytes + input.bytes;
    this.tails.set(key, { ...known, rows, bytes });
    if (rows < known.checkAt && bytes < known.checkAtBytes) return Promise.resolve(NOT_DUE);
    return this.assess(key, input.docId, input.epoch);
  }

  adopt(input: AdoptInput): void {
    const key = segmentKey(input.docId, input.epoch);
    const { doc } = input;
    if (this.residents.get(key)?.doc === doc) return;
    this.residents.set(key, {
      doc,
      carrier: input.carrier,
      stampClock: stampClockOf(input),
      baseline: baselineOf(doc, input.seq, input.carrier),
      deferrals: 0,
    });
    doc.once('destroy', () => {
      if (this.residents.get(key)?.doc === doc) this.residents.delete(key);
    });
  }

  recordReplay(input: RecordReplayInput): void {
    const key = segmentKey(input.docId, input.epoch);
    if (!this.tails.has(key)) {
      this.tails.set(key, {
        rows: input.replayed,
        bytes: 0,
        checkAt: this.cadence,
        checkAtBytes: 0,
      });
    }
  }

  private assess(key: string, docId: DocId, epoch: string): Promise<KeyframeOutcome> {
    const running = this.assessing.get(key);
    if (running) return running;
    this.landedWhileAssessing.delete(key);
    const next = this.assessTail(key, docId, epoch).finally(() => {
      if (this.assessing.get(key) === next) this.assessing.delete(key);
    });
    this.assessing.set(key, next);
    return next;
  }

  private async assessTail(key: string, docId: DocId, epoch: string): Promise<KeyframeOutcome> {
    let tail: SegmentTail;
    try {
      tail = await this.readTail(docId, epoch);
    } catch (error) {
      incrementKeyframeWriteError();
      this.log.warn(
        { docId, epoch, error_kind: classifyOperationError(error), err: dbErrorFields(error) },
        'keyframe tail read failed; skipping',
      );
      const landed = this.takeLanded(key);
      const known = this.tails.get(key);
      if (known) {
        this.tails.set(key, {
          ...known,
          rows: known.rows + landed.rows,
          bytes: known.bytes + landed.bytes,
        });
      }
      return { written: false, reason: 'error', error };
    }
    const checkAtBytes = blockBytesAfter(tail.keyframeBytes);
    if (!keyframeDue(tail, this.cadence)) {
      const landed = this.takeLanded(key);
      this.tails.set(key, {
        rows: tail.rows + landed.rows,
        bytes: tail.bytes + landed.bytes,
        checkAt: tail.rows < this.cadence ? this.cadence : tail.rows + this.cadence,
        checkAtBytes,
      });
      return NOT_DUE;
    }
    const outcome = await this.writeKeyframe(key, docId, epoch);
    const landed = this.takeLanded(key);
    this.tails.set(
      key,
      outcome.written === false &&
        (outcome.reason === 'error' ||
          outcome.reason === 'deferred' ||
          (outcome.reason === 'rebuild-refused' && outcome.refusal === 'busy'))
        ? {
            rows: tail.rows + landed.rows,
            bytes: tail.bytes + landed.bytes,
            checkAt: tail.rows + 1,
            checkAtBytes: tail.bytes + 1,
          }
        : { rows: landed.rows, bytes: landed.bytes, checkAt: this.cadence, checkAtBytes },
    );
    return outcome;
  }

  private takeLanded(key: string): LandedRows {
    const landed = this.landedWhileAssessing.get(key) ?? NO_ROWS_LANDED;
    this.landedWhileAssessing.delete(key);
    return landed;
  }

  private readTail(docId: DocId, epoch: string): Promise<SegmentTail> {
    return this.db.transaction(
      (tx) => {
        const size = readStoredStateSize(tx, docId, epoch, Number.MAX_SAFE_INTEGER);
        return {
          rows: size.tailRows,
          bytes: size.tailBytes,
          keyframeBytes: size.keyframe?.bytes ?? null,
        };
      },
      { mode: 'deferred' },
    );
  }

  private async writeKeyframe(key: string, docId: DocId, epoch: string): Promise<KeyframeOutcome> {
    try {
      return await withSpan(
        KEYFRAME_SPAN,
        { attributes: { [ATTR_KEYFRAME_CADENCE]: this.cadence } },
        async (span) => {
          await this.pruneBeforeInsert(docId, epoch);
          const resident = this.residents.get(key);
          const attempt = await this.attemptLive(resident, docId, epoch);
          if (attempt.kind === 'not-due') return NOT_DUE;
          if (attempt.kind === 'gap-blocked') {
            span.setAttribute(ATTR_KEYFRAME_SOURCE, 'none');
            return GAP_BLOCKED;
          }
          if (attempt.kind === 'written') {
            span.setAttribute(ATTR_KEYFRAME_SOURCE, 'live');
            span.setAttribute(ATTR_KEYFRAME_UPTO_SEQ, attempt.uptoSeq);
            this.logSize(
              docId,
              epoch,
              attempt.uptoSeq,
              'live',
              attempt.keyframeBytes,
              attempt.sourceBytes,
            );
            return { written: true, uptoSeq: attempt.uptoSeq, source: 'live' };
          }
          span.setAttribute(ATTR_KEYFRAME_LIVE_MISS, attempt.miss);
          span.setAttribute(ATTR_KEYFRAME_LIVE_DEFERRALS, resident?.deferrals ?? 0);
          if (LIVE_MISS_POLICY[attempt.miss] === 'hold') {
            span.setAttribute(ATTR_KEYFRAME_SOURCE, 'none');
            this.logStampClientContent(docId, epoch);
            return STAMP_CLIENT_CONTENT;
          }
          if (resident && LIVE_MISS_POLICY[attempt.miss] === 'retry') {
            resident.deferrals += 1;
            span.setAttribute(ATTR_KEYFRAME_SOURCE, 'none');
            return {
              written: false,
              reason: 'deferred',
              miss: attempt.miss,
              deferrals: resident.deferrals,
            };
          }
          const outcome = await this.writeScratch(docId, epoch, resident);
          span.setAttribute(ATTR_KEYFRAME_SOURCE, outcome.written ? 'replay' : 'none');
          if (outcome.written) span.setAttribute(ATTR_KEYFRAME_UPTO_SEQ, outcome.uptoSeq);
          return outcome;
        },
      );
    } catch (error) {
      incrementKeyframeWriteError();
      this.log.warn(
        { docId, epoch, error_kind: classifyOperationError(error), err: dbErrorFields(error) },
        'keyframe write failed; skipping',
      );
      return { written: false, reason: 'error', error };
    }
  }

  private async pruneBeforeInsert(docId: DocId, epoch: string): Promise<void> {
    try {
      await pruneKeyframeBatch(this.db, { docId, epoch });
    } catch (error) {
      incrementKeyframePruneError();
      this.log.warn(
        { docId, epoch, error_kind: classifyOperationError(error), err: dbErrorFields(error) },
        'keyframe prune failed; writing keyframe anyway',
      );
    }
  }

  private logStampClientContent(docId: DocId, epoch: string): void {
    this.log.info(
      { docId, epoch },
      'keyframe skipped: stored rows hold content under the stamp client id',
    );
  }

  private logSize(
    docId: DocId,
    epoch: string,
    uptoSeq: number,
    source: 'live' | 'replay',
    keyframeBytes: number,
    sourceBytes: number,
  ): void {
    this.log.info(
      {
        docId,
        epoch,
        uptoSeq,
        source,
        keyframeBytes,
        sourceBytes,
        bytesPerSourceByte: sourceBytes === 0 ? null : keyframeBytes / sourceBytes,
      },
      'keyframe size',
    );
  }

  private async attemptLive(
    resident: Resident | undefined,
    docId: DocId,
    epoch: string,
  ): Promise<LiveAttempt> {
    if (!resident) return { kind: 'miss', miss: 'not-resident' };
    if (resident.deferrals >= MAX_LIVE_DEFERRALS) {
      return { kind: 'miss', miss: 'deferrals-exhausted' };
    }
    let attempt: LiveAttempt;
    try {
      attempt = await this.db.transaction((tx) =>
        attemptLiveInTransaction(tx, resident, docId, epoch),
      );
    } catch (error) {
      throw redactDbError(error);
    }
    if (attempt.kind === 'written' || attempt.kind === 'diverged') {
      resident.baseline = attempt.baseline;
    }
    if (attempt.kind === 'written') resident.deferrals = 0;
    return attempt;
  }

  private async writeScratch(
    docId: DocId,
    epoch: string,
    resident: Resident | undefined,
  ): Promise<KeyframeOutcome> {
    const uptoSeq = await this.db.transaction((tx) => readLogHead(tx, docId, epoch), {
      mode: 'deferred',
    });
    if (uptoSeq === EMPTY_LOG_HEAD) return NOT_DUE;
    const snapshot = new Y.Doc();
    try {
      let replay: Awaited<ReturnType<typeof replayContiguous>>;
      try {
        replay = await guardRebuild(
          this.db.rebuildGuard,
          {
            caller: 'keyframe',
            docId,
            epoch,
            readStoredBytes: () => readStoredBytes(this.db, docId, epoch, uptoSeq),
          },
          () => replayContiguous(this.db, snapshot, docId, epoch, uptoSeq),
        );
      } catch (error) {
        if (error instanceof RebuildRefusedError) return REBUILD_REFUSED[error.reason];
        throw error;
      }
      if (!replay.ok) {
        reportLogGap({ docId, epoch, firstMissingSeq: replay.firstMissingSeq }, 'keyframe');
        await this.db.transaction((tx) => blockLog(tx, docId, epoch, 'gap'));
        return GAP_BLOCKED;
      }
      const bytes = Buffer.from(Y.encodeStateAsUpdate(snapshot));
      if (
        Y.decodeStateVector(Y.encodeStateVectorFromUpdate(bytes)).has(
          epochCarrierClientId(docId, epoch),
        )
      ) {
        this.logStampClientContent(docId, epoch);
        return STAMP_CLIENT_CONTENT;
      }
      let write: LogKeyframeWrite;
      try {
        write = await this.db.transaction((tx) =>
          writeLogKeyframe(tx, { docId, epoch, uptoSeq, bytes }),
        );
      } catch (error) {
        throw redactDbError(error);
      }
      if (!write.written) return GAP_BLOCKED;
      this.logSize(
        docId,
        epoch,
        uptoSeq,
        'replay',
        bytes.byteLength,
        documentSourceBytes(snapshot.getText('source').toString()),
      );
      if (resident) {
        resident.baseline = baselineOf(snapshot, uptoSeq, resident.carrier);
        resident.deferrals = 0;
      }
    } finally {
      snapshot.destroy();
    }
    return { written: true, uptoSeq, source: 'replay' };
  }
}
