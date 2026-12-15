import type { TimelineEntry } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { User, WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import { presentCredit, UNKNOWN_CREDIT } from '@inkeep/openknowledge-core/utils/identity';
import {
  type CheckpointHistoryStore,
  type DocId,
  getLogger,
  type HistoryDocTarget,
  type HistoryListing,
  type HistoryListRequest,
  type HistoryPosition,
  recordHistoryRead,
  type VersionContentRequest,
  type VersionContentResult,
} from '@inkeep/openknowledge-server/storage-runtime';
import { and, desc, eq, inArray, lte } from 'drizzle-orm';
import * as Y from 'yjs';
import type { Archive } from '../archive/archive.ts';
import type { ArchivedRowRecord } from '../archive/object-codec.ts';
import type { BrainDb } from '../db/open.ts';
import { docLogState, docUpdates, principals } from '../db/schema.ts';
import { type ArchivedReadRefusal, archivedReadDeadline } from '../doclog/archive-read.ts';
import type { ArchivedReadGate, ArchivedReadsSaturated } from '../doclog/archived-reads.ts';
import { reportLogGap } from '../doclog/gaps.ts';
import { KEYFRAME_BLOCK_SEQS } from '../doclog/history-window.ts';
import { EMPTY_LOG_HEAD } from '../doclog/log-state.ts';
import {
  compareSourceSpansInTransaction,
  readLogVersion,
  type SourceSpan,
  type SourceSpanComparison,
} from '../doclog/version-read.ts';
import type { SyncLeaseQueryExecutor } from '../lease/lease.ts';
import { archivedLogEntry, readArchivedPeriodRows } from './archived-period-rows.ts';
import {
  type ArtifactTreeFile,
  type DecodedArtifactTreeFile,
  decodeArtifactTree,
  encodeArtifactTree,
  existingArtifactCaptures,
  readArtifactCaptureById,
  recordArtifactVersion as writeArtifactVersion,
} from './artifact-versions.ts';
import { CLOUD_HISTORY_LINEAGE, type HistoryLineagePolicy } from './lineage-policy.ts';
import {
  type DocumentRenameRow,
  listDocumentRenames,
  readDocumentRename,
} from './rename-entries.ts';
import {
  CLOUD_IDLE_THRESHOLD_MS,
  type EditingPeriod,
  type GroupedWindow,
  groupEditingPeriods,
  isServiceOnlyPeriod,
  type LogEntryMeta,
  type MergedTimelineRow,
  type PeriodBoundaries,
  type PeriodContributor,
  type RecordedWrite,
  recordedWriteOf,
  type ScanFloor,
  type WriterColumns,
} from './timeline-grouping.ts';
import {
  decodeArtifactVersionId,
  decodeRenameVersionId,
  decodeSqliteVersionId,
  encodeArtifactVersionId,
  encodeRenameVersionId,
  encodeSqliteVersionId,
} from './version-id.ts';

const log = getLogger('sqlite-storage:history-store');

interface MintFence {
  assertFenceTokenSync(executor: SyncLeaseQueryExecutor): undefined;
}

export interface HistoryDoc {
  readonly id: DocId;
  readonly epoch: string;
  readonly name: DocumentPath;
}

interface HistoryDocResolver {
  lookupForLoad(name: DocumentPath): { readonly id: DocId; readonly epoch: string } | undefined;
  historyHolder(name: DocumentPath): Promise<HistoryDoc | undefined>;
  historyHolderById(id: DocId): Promise<HistoryDoc | undefined>;
  pathForId(id: DocId): DocumentPath | undefined;
}

export interface SqliteHistoryStoreOptions {
  readonly db: BrainDb;
  readonly brainId?: string;
  readonly registry: HistoryDocResolver;
  readonly fence?: MintFence;
  readonly archive: Archive;
  readonly archivedReads: ArchivedReadGate;
  readonly idleThresholdMs?: number;
  readonly scanCeiling?: number;
  readonly replayBound?: number;
  readonly foldVerdictLimit?: number;
  readonly lineage?: HistoryLineagePolicy;
}

const DEFAULT_SCAN_CEILING = 2000;
const REPLAY_BOUND_HEADROOM_ROWS = 1_000;
const DEFAULT_REPLAY_BOUND = KEYFRAME_BLOCK_SEQS + REPLAY_BOUND_HEADROOM_ROWS;
const DEFAULT_FOLD_VERDICT_LIMIT = 4096;
const NO_OP_FOLD_SKIPPED_EVENT = 'history.no-op-fold-skipped';
const NO_OP_FOLD_EVENT = 'history.no-op-folded';

function mergedRowId(row: MergedTimelineRow, epoch: string): string {
  return encodeSqliteVersionId(epoch, row.period.newestSeq);
}

function shownSeq(row: MergedTimelineRow): number {
  return row.period.newestSeq;
}

function baselineSeq(row: MergedTimelineRow): number {
  return row.period.oldestSeq - 1;
}

type WriterDirectory = (written: RecordedWrite | null) => WriterCredit;

function parentOf(
  row: MergedTimelineRow,
  next: MergedTimelineRow | undefined,
  epoch: string,
  baselineUnlisted: boolean,
): string | null {
  const baseline = baselineSeq(row);
  if (baselineUnlisted && baseline > EMPTY_LOG_HEAD) return encodeSqliteVersionId(epoch, baseline);
  return next === undefined ? null : mergedRowId(next, epoch);
}

function toWipEntry(
  period: EditingPeriod,
  epoch: string,
  previousVersion: string | null,
  directory: WriterDirectory,
): TimelineEntry {
  const credit = (contributor: PeriodContributor) => directory(contributor.written);
  const [newest, ...older] = period.contributors;
  return {
    version: encodeSqliteVersionId(epoch, period.newestSeq),
    previousVersion,
    startedAt: new Date(period.oldestTimestamp).toISOString(),
    endedAt: new Date(period.newestTimestamp).toISOString(),
    rename: null,
    contributors: [credit(newest), ...older.map(credit)],
    summaries: period.contributors.flatMap((contributor) => contributor.summaries),
  };
}

function toRenameEntry(
  rename: DocumentRenameRow,
  previousVersion: string | null,
  directory: WriterDirectory,
): TimelineEntry {
  const renamedAt = new Date(rename.timestamp).toISOString();
  return {
    version: encodeRenameVersionId(rename.eventId),
    previousVersion,
    startedAt: renamedAt,
    endedAt: renamedAt,
    rename: { from: rename.from, to: rename.to },
    contributors: [directory(rename.written)],
    summaries: rename.summary === null ? [] : [rename.summary],
  };
}

const VERSION_CREDIT_FALLBACK_EVENT = 'history.version-credit-fallback';

function reportCreditFallback(
  docId: DocId,
  position: { readonly epoch: string; readonly seq: number },
  refusal: ArchivedReadRefusal | ArchivedReadsSaturated,
): void {
  const fields = { event: VERSION_CREDIT_FALLBACK_EVENT, docId, ...position };
  if (refusal.reason === 'saturated' || refusal.reason === 'unavailable') {
    log.warn(
      { ...fields, cause: refusal.reason, key: 'key' in refusal ? refusal.key : null },
      'version credited to its own row: the archive did not answer for its earlier writes',
    );
    return;
  }
  log.error(
    refusal.cause === 'gap'
      ? { ...fields, cause: 'unreadable-gap', firstMissingSeq: refusal.firstMissingSeq }
      : { ...fields, cause: 'unreadable-digest', key: refusal.key, problem: refusal.problem },
    'version credited to its own row: its earlier archived writes could not be read',
  );
}

function unknownWriterEntry(epoch: string, seq: number, timestamp: string): TimelineEntry {
  return {
    version: encodeSqliteVersionId(epoch, seq),
    previousVersion: baselineVersion(epoch, seq),
    startedAt: timestamp,
    endedAt: timestamp,
    rename: null,
    contributors: [UNKNOWN_CREDIT],
    summaries: [],
  };
}

function ownRowEntry(row: LogEntryMeta, epoch: string, directory: WriterDirectory): TimelineEntry {
  const at = new Date(row.actorTimestamp).toISOString();
  return {
    version: encodeSqliteVersionId(epoch, row.seq),
    previousVersion: baselineVersion(epoch, row.seq),
    startedAt: at,
    endedAt: at,
    rename: null,
    contributors: [directory(row.written)],
    summaries: row.summary === null ? [] : [row.summary],
  };
}

function renameParentVersion(rename: DocumentRenameRow, epoch: string): string | null {
  return rename.atSeq > EMPTY_LOG_HEAD ? encodeSqliteVersionId(epoch, rename.atSeq) : null;
}

function baselineVersion(epoch: string, oldestSeq: number): string | null {
  const baseline = oldestSeq - 1;
  return baseline > EMPTY_LOG_HEAD ? encodeSqliteVersionId(epoch, baseline) : null;
}

interface PeriodAnchors {
  readonly renames: readonly DocumentRenameRow[];
}

function periodBoundaries(idleMs: number, anchors: PeriodAnchors): PeriodBoundaries {
  return {
    idleMs,
    closesAt: new Set(
      anchors.renames.flatMap((rename) => (rename.atSeq > EMPTY_LOG_HEAD ? [rename.atSeq] : [])),
    ),
  };
}

interface ScannedTimeline extends GroupedWindow {
  readonly capped: boolean;
  readonly rowsBelow: boolean;
  readonly anchors: PeriodAnchors;
}

interface AnchoredRow {
  readonly kind: 'rename';
  readonly rename: DocumentRenameRow;
}

function anchoredSeq(row: AnchoredRow): number {
  return row.rename.atSeq;
}

type ListedRow =
  | {
      readonly kind: 'log';
      readonly row: MergedTimelineRow;
      readonly parentVersion: string | null;
    }
  | (AnchoredRow & { readonly parentVersion: string | null });

function historyPosition(row: ListedRow | AnchoredRow): HistoryPosition {
  if (row.kind === 'rename') {
    const { atSeq, timestamp, insertionRow } = row.rename;
    return ['rename', atSeq, timestamp, insertionRow];
  }
  return [row.row.kind, shownSeq(row.row)];
}

const historyKindOrder = { rename: 0, wip: 1 } as const;

function compareHistoryPositions(a: HistoryPosition, b: HistoryPosition): number {
  if (a[1] !== b[1]) return b[1] - a[1];
  if (a[2] !== undefined && b[2] !== undefined && a[2] !== b[2]) return b[2] - a[2];
  if (a[0] !== b[0]) return historyKindOrder[a[0]] - historyKindOrder[b[0]];
  if (a[0] === 'rename' && b[0] === 'rename') return Number(BigInt(b[3]) - BigInt(a[3]));
  return 0;
}

interface ListedTimeline {
  readonly visible: readonly ListedRow[];
  readonly saturated: boolean;
}

function listedWriters(listed: ListedRow): (RecordedWrite | null)[] {
  if (listed.kind === 'rename') return [listed.rename.written];
  return listed.row.period.contributors.map((contributor) => contributor.written);
}

function truncationFloor(state: {
  readonly truncatedThrough: number;
  readonly truncatedSession: string | null;
  readonly truncatedActorTimestamp: number | null;
  readonly truncatedWriter: WriterColumns;
}): ScanFloor {
  const { truncatedSession, truncatedActorTimestamp } = state;
  if (truncatedSession === null || truncatedActorTimestamp === null) return { kind: 'unseen' };
  return {
    kind: 'row',
    row: {
      seq: state.truncatedThrough,
      written: recordedWriteOf(state.truncatedWriter),
      session: truncatedSession,
      actorTimestamp: truncatedActorTimestamp,
    },
  };
}

function logEntryOf(
  r: WriterColumns & {
    readonly seq: number;
    readonly session: string;
    readonly actorTimestamp: number;
    readonly summary: string | null;
  },
): LogEntryMeta {
  return {
    seq: r.seq,
    written: recordedWriteOf(r),
    session: r.session,
    actorTimestamp: r.actorTimestamp,
    summary: r.summary,
  };
}

type FoldSkip = Extract<SourceSpanComparison, { readonly ok: false }>;

function reportFoldVerdicts(
  docId: DocId,
  epoch: string,
  compared: ReadonlyMap<SourceSpan, SourceSpanComparison>,
): void {
  const skipped = new Map<
    FoldSkip['cause'],
    { span: SourceSpan; skip: FoldSkip; periods: number }
  >();
  const missingSeqs = new Set<number>();
  for (const [span, comparison] of compared) {
    if (comparison.ok) {
      if (comparison.unchanged) {
        log.info(
          {
            event: NO_OP_FOLD_EVENT,
            docId,
            epoch,
            baselineSeq: span.from,
            newestSeq: span.through,
          },
          'a service period that changes nothing is folded into the period below',
        );
      }
      continue;
    }
    if (comparison.cause === 'gap') missingSeqs.add(comparison.firstMissingSeq);
    const first = skipped.get(comparison.cause);
    if (first === undefined) skipped.set(comparison.cause, { span, skip: comparison, periods: 1 });
    else first.periods += 1;
  }
  for (const firstMissingSeq of missingSeqs) {
    reportLogGap({ docId, epoch, firstMissingSeq }, 'history');
  }
  for (const { span, skip, periods } of skipped.values()) {
    const fields = {
      event: NO_OP_FOLD_SKIPPED_EVENT,
      docId,
      epoch,
      cause: skip.cause,
      baselineSeq: span.from,
      newestSeq: span.through,
      periods,
    };
    if (skip.cause === 'gap') {
      log.warn(
        { ...fields, firstMissingSeq: skip.firstMissingSeq },
        'service periods stay listed: their log is missing a seq',
      );
    } else {
      log.error(
        { ...fields, err: skip.err },
        'service periods stay listed: a stored update they need could not be read intact',
      );
    }
  }
}

export class SqliteHistoryStore implements CheckpointHistoryStore {
  readonly capability: 'checkpoint-history' = 'checkpoint-history';
  private readonly db: BrainDb;
  private readonly registry: HistoryDocResolver;
  private readonly fence: MintFence | undefined;
  private readonly archive: Archive;
  private readonly archivedReads: ArchivedReadGate;
  private readonly idleThresholdMs: number;
  private readonly scanCeiling: number;
  private readonly replayBound: number;
  private readonly foldVerdicts = new Map<string, boolean>();
  private readonly foldVerdictLimit: number;
  private readonly brainId: string | undefined;
  private readonly lineage: HistoryLineagePolicy;

  constructor(options: SqliteHistoryStoreOptions) {
    this.db = options.db;
    this.brainId = options.brainId;
    this.registry = options.registry;
    this.fence = options.fence;
    this.archive = options.archive;
    this.archivedReads = options.archivedReads;
    this.idleThresholdMs = options.idleThresholdMs ?? CLOUD_IDLE_THRESHOLD_MS;
    this.scanCeiling = options.scanCeiling ?? DEFAULT_SCAN_CEILING;
    this.replayBound = options.replayBound ?? DEFAULT_REPLAY_BOUND;
    this.foldVerdictLimit = options.foldVerdictLimit ?? DEFAULT_FOLD_VERDICT_LIMIT;
    this.lineage = options.lineage ?? CLOUD_HISTORY_LINEAGE;
  }

  private async scanLogRows(docId: DocId, epoch: string, throughSeq?: number) {
    const scanCap = Math.max(1, this.scanCeiling);
    const rows = await this.db.drizzle
      .select({
        seq: docUpdates.seq,
        session: docUpdates.session,
        actorTimestamp: docUpdates.actorTimestamp,
        summary: docUpdates.summary,
        principalId: docUpdates.principalId,
        actorClientId: docUpdates.actorClientId,
        actorConnectionType: docUpdates.actorConnectionType,
        actorSessionId: docUpdates.actorSessionId,
        actorSessionName: docUpdates.actorSessionName,
      })
      .from(docUpdates)
      .where(
        and(
          eq(docUpdates.docId, docId),
          eq(docUpdates.epoch, epoch),
          throughSeq === undefined ? undefined : lte(docUpdates.seq, throughSeq),
        ),
      )
      .orderBy(desc(docUpdates.seq))
      .limit(scanCap + 1);
    const [state] = await this.db.drizzle
      .select({
        truncatedThrough: docLogState.truncatedThrough,
        truncatedSession: docLogState.truncatedSession,
        truncatedActorTimestamp: docLogState.truncatedActorTimestamp,
        truncatedWriter: {
          principalId: docLogState.truncatedPrincipalId,
          actorClientId: docLogState.truncatedActorClientId,
          actorConnectionType: docLogState.truncatedActorConnectionType,
          actorSessionId: docLogState.truncatedActorSessionId,
          actorSessionName: docLogState.truncatedActorSessionName,
        },
      })
      .from(docLogState)
      .where(and(eq(docLogState.docId, docId), eq(docLogState.epoch, epoch)))
      .limit(1);
    const capped = rows.length > scanCap;
    return {
      scanned: rows.slice(0, scanCap).map(logEntryOf),
      capFloor: capped ? logEntryOf(rows[scanCap]) : undefined,
      state,
    };
  }

  private async scanTimeline(docId: DocId, epoch: string): Promise<ScannedTimeline> {
    const { scanned, capFloor, state } = await this.scanLogRows(docId, epoch);
    const capped = capFloor !== undefined;
    const reachedTruncation =
      !capped && state !== undefined && state.truncatedThrough > EMPTY_LOG_HEAD;
    const floor: ScanFloor = capped
      ? { kind: 'row', row: capFloor }
      : reachedTruncation
        ? truncationFloor(state)
        : { kind: 'log-start' };
    const anchors = await this.loadPeriodAnchors(docId, epoch);
    return {
      ...groupEditingPeriods(scanned, floor, periodBoundaries(this.idleThresholdMs, anchors)),
      capped,
      rowsBelow: capped || reachedTruncation,
      anchors,
    };
  }

  private async loadPeriodAnchors(docId: DocId, epoch: string): Promise<PeriodAnchors> {
    const renames =
      this.lineage.renameEntries === 'listed'
        ? await this.db.transaction((tx) => listDocumentRenames(tx, docId, epoch), {
            mode: 'deferred',
          })
        : [];
    return { renames };
  }

  private async listTimeline(docId: DocId, epoch: string): Promise<ListedTimeline> {
    const { periods, horizon, capped, rowsBelow, anchors } = await this.scanTimeline(docId, epoch);
    const listed = horizon === null ? periods : [...periods, horizon];
    const merged = listed.map((period): MergedTimelineRow => ({ kind: 'wip', period }));
    const unlistedBaselines = new Set(
      rowsBelow
        ? merged.filter((row, i) => {
            const next = merged[i + 1];
            return next === undefined || shownSeq(next) !== baselineSeq(row);
          })
        : [],
    );
    const folded = await this.noOpServicePeriods(docId, epoch, merged);
    const visible = new Set(merged.filter((row) => !folded.has(row)));
    const anchored: AnchoredRow[] = anchors.renames
      .map((rename) => ({ kind: 'rename' as const, rename }))
      .sort((a, b) => compareHistoryPositions(historyPosition(a), historyPosition(b)));
    const rows: ListedRow[] = [];
    let next = 0;
    const listAnchoredAbove = (seq: number): void => {
      for (; next < anchored.length && anchoredSeq(anchored[next]) >= seq; next++) {
        const row = anchored[next];
        rows.push({ ...row, parentVersion: renameParentVersion(row.rename, epoch) });
      }
    };
    merged.forEach((row, i) => {
      listAnchoredAbove(shownSeq(row));
      if (!visible.has(row)) return;
      rows.push({
        kind: 'log',
        row,
        parentVersion: parentOf(row, merged[i + 1], epoch, unlistedBaselines.has(row)),
      });
    });
    listAnchoredAbove(Number.NEGATIVE_INFINITY);
    return { visible: rows, saturated: capped };
  }

  private async noOpServicePeriods(
    docId: DocId,
    epoch: string,
    merged: readonly MergedTimelineRow[],
  ): Promise<ReadonlySet<MergedTimelineRow>> {
    const candidates = merged.filter(
      (row, i): row is Extract<MergedTimelineRow, { readonly kind: 'wip' }> =>
        row.kind === 'wip' &&
        i < merged.length - 1 &&
        isServiceOnlyPeriod(row.period) &&
        baselineSeq(row) > EMPTY_LOG_HEAD,
    );
    const verdictKey = (row: (typeof candidates)[number]) =>
      [docId, epoch, baselineSeq(row), row.period.newestSeq].join('\u0000');
    const remembered = () => {
      const verdicts = new Map<string, boolean>();
      for (const row of candidates) {
        const key = verdictKey(row);
        const verdict = this.foldVerdicts.get(key);
        if (verdict !== undefined) verdicts.set(key, verdict);
      }
      return verdicts;
    };
    let verdicts = remembered();
    if (
      candidates.some((row) => !verdicts.has(verdictKey(row))) &&
      this.db.rebuildGuard?.check({ caller: 'history-read', docId, epoch }) === undefined
    ) {
      const read = await this.db.transaction(
        (tx) => {
          const known = remembered();
          const compared = compareSourceSpansInTransaction(
            tx,
            docId,
            epoch,
            candidates
              .filter((row) => !known.has(verdictKey(row)))
              .map((row) => ({
                key: verdictKey(row),
                from: baselineSeq(row),
                through: row.period.newestSeq,
              })),
          );
          for (const [{ key }, comparison] of compared) {
            const folds = comparison.ok && comparison.unchanged;
            known.set(key, folds);
            this.rememberFoldVerdict(key, folds);
          }
          return { known, compared };
        },
        { mode: 'deferred' },
      );
      verdicts = read.known;
      reportFoldVerdicts(docId, epoch, read.compared);
    }
    return new Set(candidates.filter((row) => verdicts.get(verdictKey(row)) === true));
  }

  private rememberFoldVerdict(key: string, folds: boolean): void {
    if (this.foldVerdicts.size >= this.foldVerdictLimit) {
      const oldest = this.foldVerdicts.keys().next();
      if (!oldest.done) this.foldVerdicts.delete(oldest.value);
    }
    this.foldVerdicts.set(key, folds);
  }

  private async historyDoc(target: HistoryDocTarget): Promise<HistoryDoc | undefined> {
    if (target.docId !== undefined) return this.registry.historyHolderById(target.docId);
    const name = target.doc;
    const live = this.registry.lookupForLoad(name);
    if (live) return { ...live, name };
    return this.registry.historyHolder(name);
  }

  async listHistory(request: HistoryListRequest): Promise<HistoryListing> {
    const readStart = performance.now();
    const lookup = await this.historyDoc(request);
    if (!lookup) {
      recordHistoryRead({ durationMs: performance.now() - readStart, saturated: false });
      return { entries: [], total: 0, hasMore: false, document: 'absent' };
    }
    const { id: docId, epoch } = lookup;

    const { visible, saturated } = await this.listTimeline(docId, epoch);
    const { after } = request;
    let start = request.offset;
    const hintedBoundary = visible[start - 1];
    if (
      after !== undefined &&
      (!hintedBoundary || compareHistoryPositions(historyPosition(hintedBoundary), after) !== 0)
    ) {
      const next = visible.findIndex(
        (row) => compareHistoryPositions(historyPosition(row), after) > 0,
      );
      start = next === -1 ? visible.length : next;
    }
    const pageEnd = start + request.limit;
    const page = visible.slice(start, pageEnd);
    const last = page.at(-1);
    const directory = await this.loadWriterDirectory(page.flatMap(listedWriters));
    const entries: TimelineEntry[] = page.map((listed) => {
      if (listed.kind === 'rename') {
        return toRenameEntry(listed.rename, listed.parentVersion, directory);
      }
      const { row, parentVersion } = listed;
      return toWipEntry(row.period, epoch, parentVersion, directory);
    });

    const hasMore = saturated || pageEnd < visible.length;
    recordHistoryRead({ durationMs: performance.now() - readStart, saturated });
    return {
      entries,
      total: visible.length,
      ...(hasMore && last !== undefined
        ? { continuation: { offset: start + page.length, after: historyPosition(last) } }
        : {}),
      hasMore,
    };
  }

  async readVersionContent(request: VersionContentRequest): Promise<VersionContentResult> {
    const lookup = await this.historyDoc(request);
    if (!lookup) return { ok: false, reason: 'not-found', document: 'absent' };
    const renameId = decodeRenameVersionId(request.version);
    if (renameId !== null) {
      return this.lineage.renameEntries === 'listed'
        ? this.readRenameContent(request, lookup, renameId)
        : { ok: false, reason: 'not-found' };
    }
    const position = decodeSqliteVersionId(request.version);
    if (!position) {
      return { ok: false, reason: 'not-found' };
    }
    const { id: docId } = lookup;
    const deadline = archivedReadDeadline();

    const doc = new Y.Doc();
    try {
      const read = await readLogVersion(
        this.db,
        this.archive,
        this.archivedReads,
        doc,
        docId,
        position,
        deadline,
      );
      if (!read.ok) return read;
      const timestamp = new Date(read.timestamp).toISOString();
      const entry =
        request.withEntry === true
          ? await this.logVersionEntry(docId, position, timestamp, {
              archivedRow: read.archivedRow,
              deadline,
            })
          : undefined;
      const base = {
        ok: true as const,
        version: request.version,
        content: doc.getText('source').toString(),
        timestamp,
        ...(entry === undefined ? {} : { entry }),
      };
      return read.rows > this.replayBound ? { ...base, saturated: true } : base;
    } finally {
      doc.destroy();
    }
  }

  private async logVersionEntry(
    docId: DocId,
    position: { readonly epoch: string; readonly seq: number },
    timestamp: string,
    replayed: { readonly archivedRow: ArchivedRowRecord | undefined; readonly deadline: number },
  ): Promise<TimelineEntry> {
    const { epoch, seq } = position;
    const { scanned, capFloor, state } = await this.scanLogRows(docId, epoch, seq);
    const boundaries = periodBoundaries(
      this.idleThresholdMs,
      await this.loadPeriodAnchors(docId, epoch),
    );
    const closedWithin = (rows: readonly LogEntryMeta[]) =>
      groupEditingPeriods(rows, { kind: 'unseen' }, boundaries).periods.length > 0;
    const lowest = scanned.at(-1)?.seq ?? seq + 1;
    const budget = Math.max(1, this.scanCeiling) - scanned.length;
    const prunedBelow =
      capFloor === undefined &&
      lowest - 1 > EMPTY_LOG_HEAD &&
      state !== undefined &&
      state.truncatedThrough >= lowest - 1;
    let rows: readonly LogEntryMeta[] = scanned;
    let floor: ScanFloor =
      capFloor === undefined ? { kind: 'log-start' } : { kind: 'row', row: capFloor };
    if (prunedBelow && (budget <= 0 || closedWithin(scanned))) {
      floor = { kind: 'unseen' };
    } else if (prunedBelow) {
      const archived = await readArchivedPeriodRows({
        db: this.db,
        archive: this.archive,
        reads: this.archivedReads,
        docId,
        epoch,
        through: lowest - 1,
        periodClosed: (archivedRows) => closedWithin([...scanned, ...archivedRows]),
        limit: budget,
        deadline: replayed.deadline,
      });
      if (!archived.ok) {
        reportCreditFallback(docId, position, archived);
        const cut =
          state !== undefined && state.truncatedThrough === seq
            ? truncationFloor(state)
            : undefined;
        const own: LogEntryMeta | undefined =
          scanned[0]?.seq === seq
            ? scanned[0]
            : replayed.archivedRow !== undefined
              ? archivedLogEntry(replayed.archivedRow)
              : cut?.kind === 'row'
                ? { ...cut.row, summary: null }
                : undefined;
        if (own === undefined) return unknownWriterEntry(epoch, seq, timestamp);
        const directory = await this.loadWriterDirectory([own.written]);
        return ownRowEntry(own, epoch, directory);
      }
      rows = [...scanned, ...archived.rows];
      floor = archived.floor;
    }
    const { periods, horizon } = groupEditingPeriods(rows, floor, boundaries);
    const period = periods[0] ?? horizon;
    if (period === undefined || period === null || period.newestSeq !== seq)
      return unknownWriterEntry(epoch, seq, timestamp);
    const directory = await this.loadWriterDirectory(
      period.contributors.map((contributor) => contributor.written),
    );
    return toWipEntry(period, epoch, baselineVersion(epoch, period.oldestSeq), directory);
  }

  private async readRenameContent(
    request: VersionContentRequest,
    lookup: HistoryDoc,
    eventId: string,
  ): Promise<VersionContentResult> {
    const rename = await this.db.transaction(
      (tx) => readDocumentRename(tx, eventId, lookup.id, lookup.epoch),
      { mode: 'deferred' },
    );
    if (!rename) return { ok: false, reason: 'not-found' };
    const renamed = {
      ok: true as const,
      version: request.version,
      timestamp: new Date(rename.timestamp).toISOString(),
      ...(request.withEntry === true
        ? {
            entry: toRenameEntry(
              rename,
              renameParentVersion(rename, lookup.epoch),
              await this.loadWriterDirectory([rename.written]),
            ),
          }
        : {}),
    };
    if (rename.atSeq === EMPTY_LOG_HEAD) return { ...renamed, content: '' };
    const doc = new Y.Doc();
    try {
      const read = await readLogVersion(this.db, this.archive, this.archivedReads, doc, lookup.id, {
        epoch: lookup.epoch,
        seq: rename.atSeq,
      });
      if (!read.ok) return read;
      const base = { ...renamed, content: doc.getText('source').toString() };
      return read.rows > this.replayBound ? { ...base, saturated: true } : base;
    } finally {
      doc.destroy();
    }
  }

  async recordArtifactVersion(input: {
    readonly subjectKey: string;
    readonly path: string;
    readonly createdBy: string;
    readonly onBehalfOf?: string;
    readonly files: readonly ArtifactTreeFile[];
  }): Promise<
    { ok: true; version: string; recorded: boolean } | { ok: false; reason: 'too-large' }
  > {
    const { db, fence } = this;
    if (!fence) throw new Error('recording an artifact version requires a write-enabled bundle');
    const brainId = this.artifactHistoryBrainId();
    const bytes = encodeArtifactTree(input.files);
    const recorded = await db.transaction((tx) => {
      fence.assertFenceTokenSync(tx);
      return writeArtifactVersion(tx, {
        bytes,
        brainId,
        subjectKey: input.subjectKey,
        path: input.path,
        createdBy: input.createdBy,
        ...(input.onBehalfOf === undefined ? {} : { onBehalfOf: input.onBehalfOf }),
      });
    });
    if ('refused' in recorded) return { ok: false, reason: recorded.refused };
    return {
      ok: true,
      version: encodeArtifactVersionId(recorded.captureId),
      recorded: recorded.recorded,
    };
  }

  async readArtifactVersionById(input: { readonly version: string }): Promise<
    | {
        readonly subjectKey: string;
        readonly path: string;
        readonly files: readonly DecodedArtifactTreeFile[];
      }
    | undefined
  > {
    const brainId = this.artifactHistoryBrainId();
    const captureId = decodeArtifactVersionId(input.version);
    if (captureId === null) return undefined;
    const read = await this.db.transaction(
      (tx) => readArtifactCaptureById(tx, { brainId, captureId }),
      { mode: 'deferred' },
    );
    if (read === undefined) return undefined;
    const { subjectKey, path } = read.metadata;
    return { subjectKey, path, files: decodeArtifactTree(read.bytes) };
  }

  async existingArtifactVersions(input: {
    readonly versions: readonly string[];
  }): Promise<ReadonlySet<string>> {
    const brainId = this.artifactHistoryBrainId();
    const captures = new Map<string, string>();
    for (const version of input.versions) {
      const captureId = decodeArtifactVersionId(version);
      if (captureId !== null) captures.set(captureId, version);
    }
    const found = await this.db.transaction(
      (tx) => existingArtifactCaptures(tx, { brainId, captureIds: [...captures.keys()] }),
      { mode: 'deferred' },
    );
    return new Set([...found].flatMap((captureId) => captures.get(captureId) ?? []));
  }

  async revertableSkills(
    lock: readonly { readonly name: string; readonly baselineRef?: string }[],
  ): Promise<ReadonlySet<string>> {
    const captured = await this.existingArtifactVersions({
      versions: lock.flatMap((entry) => entry.baselineRef ?? []),
    });
    return new Set(
      lock.flatMap(({ name, baselineRef }) =>
        baselineRef !== undefined && captured.has(baselineRef) ? [name] : [],
      ),
    );
  }

  private artifactHistoryBrainId(): string {
    return this.boundBrainId('artifact history');
  }

  private boundBrainId(purpose: string): string {
    const brainId = this.brainId;
    if (brainId === undefined) {
      throw new Error(`${purpose} requires a store bound to a brain`);
    }
    return brainId;
  }

  private async selectByIds<T>(
    ids: readonly string[],
    select: (batch: string[]) => Promise<T[]>,
  ): Promise<T[]> {
    const perQuery = this.db.maxBoundParameters;
    const rows: T[] = [];
    for (let start = 0; start < ids.length; start += perQuery) {
      rows.push(...(await select(ids.slice(start, start + perQuery))));
    }
    return rows;
  }

  private async loadWriterDirectory(
    writes: readonly (RecordedWrite | null)[],
  ): Promise<WriterDirectory> {
    const personIds = [
      ...new Set(writes.flatMap((written) => (written === null ? [] : [written.principalId]))),
    ];
    const people = await this.selectByIds(personIds, (batch) =>
      this.db.drizzle
        .select({
          principalId: principals.principalId,
          displayName: principals.displayName,
          displayEmail: principals.displayEmail,
        })
        .from(principals)
        .where(inArray(principals.principalId, batch)),
    );
    const users = new Map(
      people.map((r): [string, User] => [
        r.principalId,
        {
          userId: r.principalId,
          name: r.displayName ?? '',
          image: null,
          email: r.displayEmail ?? '',
        },
      ]),
    );
    const lookups = { personOf: (userId: string) => users.get(userId) };
    return (written) =>
      written === null
        ? UNKNOWN_CREDIT
        : presentCredit({ kind: 'attributed', write: written }, lookups);
  }
}
