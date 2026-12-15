import {
  type CollaborationPersistence,
  type DocId,
  getLogger,
  type HistoryReadRefusal,
  type VersionContentResult,
} from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import type { Archive } from '../archive/archive.ts';
import type { ArchivedRowRecord } from '../archive/object-codec.ts';
import type { BrainTransaction } from '../db/contract.ts';
import { type DbErrorFields, dbErrorFields } from '../db/error-fields.ts';
import type { BrainDb } from '../db/open.ts';
import type { DocLineageResolver } from '../persistence/capture.ts';
import { readBinaryPayloadRange, StoredPayloadIntegrityError } from '../persistence/payloads.ts';
import {
  applyLiveRowsInTransaction,
  readLiveGap,
  replayContiguousInTransaction,
  replayDocStateInTransaction,
} from '../persistence/replay.ts';
import {
  type ArchivedReadRefusal,
  type ArchiveReadApplied,
  type ArchiveReadPlan,
  applyArchiveRead,
  planArchiveRead,
} from './archive-read.ts';
import type { ArchivedReadGate, ArchivedReadsSaturated } from './archived-reads.ts';
import { reportLogGap } from './gaps.ts';
import { EMPTY_LOG_HEAD, readLogHead } from './log-state.ts';

const log = getLogger('sqlite-storage:doclog');

const VERSION_READ_REFUSED_EVENT = 'doclog.version-read-refused';

const QUARANTINED_READ = {
  ok: false,
  reason: 'version-unreadable',
  cause: 'quarantined',
} as const satisfies HistoryReadRefusal;

export interface LogVersion {
  readonly epoch: string;
  readonly seq: number;
}

type LogVersionRefusal = Extract<VersionContentResult, { readonly ok: false }>;

export type LogVersionRead =
  | {
      readonly ok: true;
      readonly timestamp: number;
      readonly rows: number;
      readonly archivedRow?: ArchivedRowRecord;
    }
  | LogVersionRefusal;

export interface SourceSpan {
  readonly from: number;
  readonly through: number;
}

export type SourceSpanComparison =
  | { readonly ok: true; readonly unchanged: boolean }
  | { readonly ok: false; readonly cause: 'gap'; readonly firstMissingSeq: number }
  | { readonly ok: false; readonly cause: 'integrity'; readonly err: DbErrorFields };

export type LogStateRead =
  | { readonly ok: true; readonly seq: number; readonly rows: number }
  | HistoryReadRefusal;

interface ReadPosition {
  readonly docId: DocId;
  readonly epoch: string;
  readonly seq: number;
  readonly read: 'entry' | 'base';
}

interface VersionAnchor {
  readonly timestamp: number;
}

interface ArchivedJoin {
  readonly kind: 'archived';
  readonly chain: ArchiveReadPlan;
  readonly suffix: readonly Uint8Array[];
}

type JoinedRead =
  | { readonly kind: 'replayed'; readonly rows: number }
  | ArchivedJoin
  | { readonly kind: 'refused'; readonly refusal: ArchivedReadRefusal }
  | { readonly kind: 'unarchived-gap'; readonly firstMissingSeq: number };

type VersionSnapshot =
  | ({ readonly kind: 'replayed'; readonly rows: number } & VersionAnchor)
  | { readonly kind: 'not-found' }
  | (ArchivedJoin & { readonly anchor: VersionAnchor | undefined })
  | { readonly kind: 'refused'; readonly refusal: ArchivedReadRefusal };

type StateSnapshot = { readonly seq: number } & (
  | { readonly kind: 'replayed'; readonly rows: number }
  | ArchivedJoin
  | { readonly kind: 'refused'; readonly refusal: ArchivedReadRefusal }
);

function readAnchor(
  tx: BrainTransaction,
  docId: DocId,
  version: LogVersion,
): VersionAnchor | undefined {
  const entry = tx.query<{ actor_timestamp: number }>(
    'SELECT actor_timestamp FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq = ?',
    [docId, version.epoch, version.seq],
  ).rows[0];
  return entry && { timestamp: Number(entry.actor_timestamp) };
}

function readArchivedThrough(tx: BrainTransaction, docId: DocId, epoch: string): number {
  const row = tx.query<{ archived_through: number }>(
    'SELECT archived_through FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
    [docId, epoch],
  ).rows[0];
  return Number(row?.archived_through ?? EMPTY_LOG_HEAD);
}

function joinArchive(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  through: number,
  seq: number,
): ArchivedJoin | { readonly kind: 'refused'; readonly refusal: ArchivedReadRefusal } {
  const plan = planArchiveRead(tx, docId, epoch, through);
  if (!plan.ok) return { kind: 'refused', refusal: plan };
  const suffix = readBinaryPayloadRange(tx, 'update', { docId, epoch }, through, seq);
  return { kind: 'archived', chain: plan.plan, suffix };
}

function readJoined(
  tx: BrainTransaction,
  into: Y.Doc,
  docId: DocId,
  epoch: string,
  seq: number,
): JoinedRead {
  const replay = replayContiguousInTransaction(tx, into, docId, epoch, seq);
  if (replay.ok) return { kind: 'replayed', rows: replay.rows };
  const archivedThrough = readArchivedThrough(tx, docId, epoch);
  const gap = readLiveGap(tx, docId, epoch, seq);
  if (gap === undefined || gap.lastMissingSeq > archivedThrough) {
    const unarchived = readLiveGap(tx, docId, epoch, seq, archivedThrough);
    return {
      kind: 'unarchived-gap',
      firstMissingSeq: unarchived?.firstMissingSeq ?? replay.firstMissingSeq,
    };
  }
  return joinArchive(tx, docId, epoch, gap.lastMissingSeq, seq);
}

function readVersionSnapshot(
  tx: BrainTransaction,
  into: Y.Doc,
  docId: DocId,
  version: LogVersion,
): VersionSnapshot {
  const anchor = readAnchor(tx, docId, version);
  if (anchor === undefined) {
    const archivedEntry =
      version.seq > EMPTY_LOG_HEAD && version.seq <= readArchivedThrough(tx, docId, version.epoch);
    if (!archivedEntry) return { kind: 'not-found' };
    const joined = joinArchive(tx, docId, version.epoch, version.seq, version.seq);
    return joined.kind === 'archived' ? { ...joined, anchor: undefined } : joined;
  }
  const joined = readJoined(tx, into, docId, version.epoch, version.seq);
  switch (joined.kind) {
    case 'replayed':
      return { kind: 'replayed', rows: joined.rows, ...anchor };
    case 'archived':
      return { ...joined, anchor };
    case 'refused':
      return joined;
    case 'unarchived-gap':
      return {
        kind: 'refused',
        refusal: {
          ok: false,
          reason: 'unreadable',
          cause: 'gap',
          firstMissingSeq: joined.firstMissingSeq,
        },
      };
  }
}

function readStateSnapshot(
  tx: BrainTransaction,
  into: Y.Doc,
  docId: DocId,
  epoch: string,
  at: number | undefined,
): StateSnapshot {
  const seq = at ?? readLogHead(tx, docId, epoch);
  const joined = readJoined(tx, into, docId, epoch, seq);
  if (joined.kind !== 'unarchived-gap') return { ...joined, seq };
  reportLogGap({ docId, epoch, firstMissingSeq: joined.firstMissingSeq }, 'base');
  return {
    kind: 'replayed',
    seq,
    rows: replayDocStateInTransaction(tx, into, docId, epoch, seq).rows,
  };
}

function refuseRead(
  position: ReadPosition,
  refusal: ArchivedReadRefusal | ArchivedReadsSaturated,
): HistoryReadRefusal {
  const fields = { event: VERSION_READ_REFUSED_EVENT, ...position };
  if (refusal.reason === 'saturated') {
    log.warn(
      { ...fields, cause: 'saturated' },
      'version read refused: the brain has its archived reads in flight',
    );
    return { ok: false, reason: 'unavailable', cause: 'archive-reads-saturated' };
  }
  if (refusal.reason === 'unavailable') {
    log.warn(
      { ...fields, cause: 'unavailable', key: refusal.key },
      'version read refused: the archive is unreachable',
    );
    return { ok: false, reason: 'unavailable', cause: 'archive-unreachable' };
  }
  if (refusal.cause === 'gap') {
    log.warn(
      { ...fields, cause: 'unreadable-gap', firstMissingSeq: refusal.firstMissingSeq },
      'version read refused: its log is missing a seq',
    );
    return { ok: false, reason: 'version-unreadable', cause: 'gap' };
  }
  log.error(
    { ...fields, cause: 'unreadable-digest', key: refusal.key, problem: refusal.problem },
    'version read refused: an archived segment does not match its committed record',
  );
  return { ok: false, reason: 'version-unreadable', cause: 'digest' };
}

function applyArchived(
  archive: Archive,
  reads: ArchivedReadGate,
  into: Y.Doc,
  join: ArchivedJoin,
  deadline: number | undefined,
): Promise<ArchiveReadApplied | ArchivedReadsSaturated> {
  if (archive.state !== 'on') {
    return Promise.resolve({ ok: false, reason: 'unavailable', key: null });
  }
  return reads.admit(() => applyArchiveRead(archive, join.chain, into, join.suffix, deadline));
}

async function readArchivedVersion(
  archive: Archive,
  reads: ArchivedReadGate,
  into: Y.Doc,
  position: ReadPosition,
  snapshot: Extract<VersionSnapshot, { readonly kind: 'archived' }>,
  deadline: number | undefined,
): Promise<LogVersionRead> {
  const archived = await applyArchived(archive, reads, into, snapshot, deadline);
  if (!archived.ok) return refuseRead(position, archived);
  const row = archived.last?.seq === position.seq ? archived.last : undefined;
  const anchor = snapshot.anchor ?? (row && { timestamp: row.actorTimestamp });
  if (anchor === undefined) {
    return refuseRead(position, {
      ok: false,
      reason: 'unreadable',
      cause: 'digest',
      problem: 'the archived chain holds no row at the version',
      key: null,
    });
  }
  return {
    ok: true,
    rows: archived.rows,
    ...anchor,
    ...(row === undefined ? {} : { archivedRow: row }),
  };
}

export async function readLogVersion(
  db: BrainDb,
  archive: Archive,
  reads: ArchivedReadGate,
  into: Y.Doc,
  docId: DocId,
  version: LogVersion,
  deadline?: number,
): Promise<LogVersionRead> {
  if (db.rebuildGuard?.check({ caller: 'history-read', docId, epoch: version.epoch }))
    return QUARANTINED_READ;
  const snapshot = await db.transaction((tx) => readVersionSnapshot(tx, into, docId, version), {
    mode: 'deferred',
  });
  const position: ReadPosition = { docId, epoch: version.epoch, seq: version.seq, read: 'entry' };
  switch (snapshot.kind) {
    case 'replayed':
      return {
        ok: true,
        rows: snapshot.rows,
        timestamp: snapshot.timestamp,
      };
    case 'not-found':
      return { ok: false, reason: 'not-found' };
    case 'refused':
      return refuseRead(position, snapshot.refusal);
    case 'archived':
      return readArchivedVersion(archive, reads, into, position, snapshot, deadline);
  }
}

function sourceText(doc: Y.Doc): string {
  return doc.getText('source').toString();
}

export function compareSourceSpansInTransaction<S extends SourceSpan>(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  spans: readonly S[],
): ReadonlyMap<S, SourceSpanComparison> {
  let doc: Y.Doc | undefined;
  let at = EMPTY_LOG_HEAD;
  const compare = (span: SourceSpan): SourceSpanComparison => {
    const fresh = doc === undefined;
    const into = doc ?? new Y.Doc();
    doc = into;
    try {
      const base = fresh
        ? replayContiguousInTransaction(tx, into, docId, epoch, span.from)
        : applyLiveRowsInTransaction(tx, into, docId, epoch, at, span.from);
      if (!base.ok) return { ok: false, cause: 'gap', firstMissingSeq: base.firstMissingSeq };
      at = span.from;
      const before = sourceText(into);
      const above = applyLiveRowsInTransaction(tx, into, docId, epoch, span.from, span.through);
      if (!above.ok) return { ok: false, cause: 'gap', firstMissingSeq: above.firstMissingSeq };
      at = span.through;
      return { ok: true, unchanged: before === sourceText(into) };
    } catch (error) {
      if (!(error instanceof StoredPayloadIntegrityError)) throw error;
      return { ok: false, cause: 'integrity', err: dbErrorFields(error) };
    }
  };
  try {
    const ascending = [...spans].sort((a, b) => a.from - b.from);
    return new Map(
      ascending.map((span) => {
        const compared = compare(span);
        if (!compared.ok) {
          doc?.destroy();
          doc = undefined;
        }
        return [span, compared] as const;
      }),
    );
  } finally {
    doc?.destroy();
  }
}

export async function readLogState(
  db: BrainDb,
  archive: Archive,
  reads: ArchivedReadGate,
  into: Y.Doc,
  docId: DocId,
  epoch: string,
  at: number | undefined,
): Promise<LogStateRead> {
  if (db.rebuildGuard?.check({ caller: 'stored-state-read', docId, epoch }))
    return QUARANTINED_READ;
  const snapshot = await db.transaction((tx) => readStateSnapshot(tx, into, docId, epoch, at), {
    mode: 'deferred',
  });
  const { seq } = snapshot;
  const position = { docId, epoch, seq, read: 'base' } as const;
  switch (snapshot.kind) {
    case 'replayed':
      return { ok: true, seq, rows: snapshot.rows };
    case 'refused':
      return refuseRead(position, snapshot.refusal);
    case 'archived': {
      const archived = await applyArchived(archive, reads, into, snapshot, undefined);
      if (!archived.ok) return refuseRead(position, archived);
      return { ok: true, seq, rows: archived.rows };
    }
  }
}

export function createStoredStateReplayer(options: {
  readonly db: BrainDb;
  readonly registry: DocLineageResolver;
  readonly archive: Archive;
  readonly reads: ArchivedReadGate;
}): NonNullable<CollaborationPersistence['replayStoredState']> {
  const { db, registry, archive, reads } = options;
  return async (name, into, at) => {
    const lineage = registry.lookupForLoad(name);
    if (!lineage) return { ok: false, reason: 'not-found' };
    const read = await readLogState(
      db,
      archive,
      reads,
      into,
      lineage.id,
      lineage.epoch,
      at?.epoch === lineage.epoch ? at.seq : undefined,
    );
    return read.ok ? { ok: true, version: { epoch: lineage.epoch, seq: read.seq } } : read;
  };
}
