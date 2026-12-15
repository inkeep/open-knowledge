import { createHash } from 'node:crypto';
import type { DocId, StoredKeyframe } from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import type { BrainDb, BrainTransaction } from '../db/open.ts';
import { EMPTY_LOG_HEAD, readLogHead } from '../doclog/log-state.ts';
import { readBinaryPayloadRange, StoredPayloadIntegrityError } from './payloads.ts';
import { readLatestKeyframe } from './stored-state-size.ts';

export const CLOUD_LOAD_ORIGIN: unique symbol = Symbol('sqlite-storage:load');

export const REPLAY_PAGE_BYTES = 4 * 1024 * 1024;

export interface Replayed {
  readonly rows: number;
  readonly seq: number;
}

export function epochCarrierClientId(docId: string, epoch: string): number {
  return createHash('sha1').update(`${docId}:${epoch}`).digest().readUInt32BE(0);
}

interface TailRow {
  readonly seq: number;
  readonly total_bytes: number;
}

function replayPages(afterSeq: number, tail: readonly TailRow[]): (readonly [number, number])[] {
  const pages: (readonly [number, number])[] = [];
  let from = afterSeq;
  let through = afterSeq;
  let bytes = 0;
  for (const row of tail) {
    if (through > from && bytes + row.total_bytes > REPLAY_PAGE_BYTES) {
      pages.push([from, through]);
      from = through;
      bytes = 0;
    }
    bytes += row.total_bytes;
    through = row.seq;
  }
  if (through > from) pages.push([from, through]);
  return pages;
}

interface ReplayPlan {
  readonly keyframe: StoredKeyframe | undefined;
  readonly afterSeq: number;
  readonly tail: readonly TailRow[];
}

function readReplayPlan(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  throughSeq: number,
): ReplayPlan {
  const keyframe = readLatestKeyframe(tx, docId, epoch, throughSeq);
  const afterSeq = keyframe?.uptoSeq ?? -1;
  return { keyframe, afterSeq, tail: readTail(tx, docId, epoch, afterSeq, throughSeq) };
}

function readTail(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  afterSeq: number,
  throughSeq: number,
): readonly TailRow[] {
  return tx.query<TailRow>(
    'SELECT seq,total_bytes FROM doc_updates WHERE doc_id=? AND epoch=? AND seq>? AND seq<=? ORDER BY seq',
    [docId, epoch, afterSeq, throughSeq],
  ).rows;
}

function applyStoredUpdate(doc: Y.Doc, update: Uint8Array): void {
  try {
    Y.applyUpdate(doc, update, CLOUD_LOAD_ORIGIN);
  } catch (error) {
    throw new StoredPayloadIntegrityError(
      `Stored update does not apply: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function applyReplayPlan(
  tx: BrainTransaction,
  doc: Y.Doc,
  docId: DocId,
  epoch: string,
  { keyframe, afterSeq, tail }: ReplayPlan,
): Replayed {
  const segment = { docId, epoch };
  Y.transact(
    doc,
    () => {
      if (keyframe) {
        const [snapshot, ...extra] = readBinaryPayloadRange(
          tx,
          'keyframe',
          segment,
          keyframe.uptoSeq - 1,
          keyframe.uptoSeq,
        );
        if (!snapshot || extra.length > 0)
          throw new StoredPayloadIntegrityError('Stored payload parent is missing');
        applyStoredUpdate(doc, snapshot);
      }
      for (const [from, through] of replayPages(afterSeq, tail)) {
        for (const update of readBinaryPayloadRange(tx, 'update', segment, from, through))
          applyStoredUpdate(doc, update);
      }
    },
    CLOUD_LOAD_ORIGIN,
    false,
  );
  return { rows: tail.length, seq: tail.at(-1)?.seq ?? keyframe?.uptoSeq ?? 0 };
}

export function replayDocStateInTransaction(
  tx: BrainTransaction,
  doc: Y.Doc,
  docId: DocId,
  epoch: string,
  throughSeq = Number.MAX_SAFE_INTEGER,
): Replayed {
  return applyReplayPlan(tx, doc, docId, epoch, readReplayPlan(tx, docId, epoch, throughSeq));
}

export interface ReplayGap {
  readonly ok: false;
  readonly reason: 'gap';
  readonly firstMissingSeq: number;
}

export type ContiguousReplay = ({ readonly ok: true } & Replayed) | ReplayGap;

export interface LiveGap {
  readonly firstMissingSeq: number;
  readonly lastMissingSeq: number;
}

function liveGapOf(plan: ReplayPlan, target: number, above: number): LiveGap | undefined {
  let present = Math.max(plan.keyframe ? plan.keyframe.uptoSeq : EMPTY_LOG_HEAD, above);
  let first: number | undefined;
  let last = present;
  for (const row of plan.tail) {
    const seq = Number(row.seq);
    if (seq <= present) continue;
    if (seq > present + 1) {
      first ??= present + 1;
      last = seq - 1;
    }
    present = seq;
  }
  if (present < target) {
    first ??= present + 1;
    last = target;
  }
  return first === undefined ? undefined : { firstMissingSeq: first, lastMissingSeq: last };
}

export function readLiveGap(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  throughSeq: number,
  above: number = EMPTY_LOG_HEAD,
): LiveGap | undefined {
  return liveGapOf(readReplayPlan(tx, docId, epoch, throughSeq), throughSeq, above);
}

export function replayContiguousInTransaction(
  tx: BrainTransaction,
  doc: Y.Doc,
  docId: DocId,
  epoch: string,
  throughSeq?: number,
): ContiguousReplay {
  const target = throughSeq ?? readLogHead(tx, docId, epoch);
  const plan = readReplayPlan(tx, docId, epoch, target);
  const gap = liveGapOf(plan, target, EMPTY_LOG_HEAD);
  if (gap !== undefined) return { ok: false, reason: 'gap', firstMissingSeq: gap.firstMissingSeq };
  return { ok: true, ...applyReplayPlan(tx, doc, docId, epoch, plan) };
}

export function applyLiveRowsInTransaction(
  tx: BrainTransaction,
  doc: Y.Doc,
  docId: DocId,
  epoch: string,
  afterSeq: number,
  throughSeq: number,
): ContiguousReplay {
  const plan: ReplayPlan = {
    keyframe: undefined,
    afterSeq,
    tail: readTail(tx, docId, epoch, afterSeq, throughSeq),
  };
  const gap = liveGapOf(plan, throughSeq, afterSeq);
  if (gap !== undefined) return { ok: false, reason: 'gap', firstMissingSeq: gap.firstMissingSeq };
  return { ok: true, ...applyReplayPlan(tx, doc, docId, epoch, plan) };
}

export function replayContiguous(
  db: BrainDb,
  doc: Y.Doc,
  docId: DocId,
  epoch: string,
  throughSeq?: number,
): Promise<ContiguousReplay> {
  return db.transaction((tx) => replayContiguousInTransaction(tx, doc, docId, epoch, throughSeq), {
    mode: 'deferred',
  });
}

export async function replayDocState(
  db: BrainDb,
  doc: Y.Doc,
  docId: DocId,
  epoch: string,
  throughSeq?: number,
): Promise<Replayed> {
  return db.transaction((tx) => replayDocStateInTransaction(tx, doc, docId, epoch, throughSeq), {
    mode: 'deferred',
  });
}
