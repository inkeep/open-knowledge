import {
  type GroupedWrite,
  SERVICE_WRITER_ID,
  writeGroupKey,
} from '@inkeep/openknowledge-core/utils/identity';
import { isOwnEntrySession } from '@inkeep/openknowledge-server/storage-runtime';
import { isResidualEchoSession } from '../writer-sessions.ts';

export interface WriterColumns {
  readonly principalId: string | null;
  readonly actorClientId: string | null;
  readonly actorConnectionType: string | null;
  readonly actorSessionId: string | null;
  readonly actorSessionName: string | null;
}

export type RecordedWrite = GroupedWrite;

export interface LogEntryMeta {
  readonly seq: number;
  readonly session: string;
  readonly written: RecordedWrite | null;
  readonly actorTimestamp: number;
  readonly summary: string | null;
}

type ScanFloorRow = Pick<LogEntryMeta, 'seq' | 'session' | 'actorTimestamp' | 'written'>;

export type ScanFloor =
  | { readonly kind: 'log-start' }
  | { readonly kind: 'row'; readonly row: ScanFloorRow }
  | { readonly kind: 'unseen' };

export interface PeriodContributor {
  readonly key: string;
  readonly written: RecordedWrite | null;
  readonly summaries: readonly string[];
}

export interface EditingPeriod {
  readonly newestSeq: number;
  readonly oldestSeq: number;
  readonly newestTimestamp: number;
  readonly oldestTimestamp: number;
  readonly rowCount: number;
  readonly contributors: readonly [PeriodContributor, ...PeriodContributor[]];
}

export interface PeriodBoundaries {
  readonly idleMs: number;
  readonly closesAt: ReadonlySet<number>;
}

export interface GroupedWindow {
  readonly periods: readonly EditingPeriod[];
  readonly horizon: EditingPeriod | null;
}

export const CLOUD_IDLE_THRESHOLD_MS = 60_000;

export function recordedWriteOf(columns: WriterColumns): RecordedWrite | null {
  const { principalId } = columns;
  if (principalId === null) return null;
  return {
    principalId,
    actorClientId: columns.actorClientId,
    actorConnectionType: columns.actorConnectionType,
    actorSessionId: columns.actorSessionId,
    actorSessionName: columns.actorSessionName,
  };
}

function isServiceWrite(written: RecordedWrite | null): boolean {
  return written?.principalId === SERVICE_WRITER_ID;
}

export function isEchoEntry(entry: Pick<LogEntryMeta, 'written' | 'session'>): boolean {
  return isServiceWrite(entry.written) && isResidualEchoSession(entry.session);
}

function continuesPeriod(
  periodOldest: Pick<LogEntryMeta, 'session' | 'actorTimestamp'>,
  row: Pick<LogEntryMeta, 'session' | 'actorTimestamp'>,
  boundaries: PeriodBoundaries,
): boolean {
  return (
    !isOwnEntrySession(periodOldest.session) &&
    !isOwnEntrySession(row.session) &&
    periodOldest.actorTimestamp - row.actorTimestamp <= boundaries.idleMs
  );
}

export function echoJoinsBelow(
  newer: Pick<LogEntryMeta, 'actorTimestamp'>,
  older: Pick<LogEntryMeta, 'seq' | 'actorTimestamp'>,
  boundaries: PeriodBoundaries,
): boolean {
  return (
    !boundaries.closesAt.has(older.seq) &&
    newer.actorTimestamp - older.actorTimestamp <= boundaries.idleMs
  );
}

type WriterRow = Pick<LogEntryMeta, 'written'>;

const UNKNOWN_CONTRIBUTOR_KEY = 'unknown';

function contributorKey({ written }: WriterRow): string {
  return written === null ? UNKNOWN_CONTRIBUTOR_KEY : writeGroupKey(written);
}

class ContributorBuilder {
  readonly key: string;
  private readonly written: RecordedWrite | null;
  private readonly summariesNewestFirst: string[] = [];

  constructor(newest: WriterRow) {
    this.key = contributorKey(newest);
    this.written = newest.written;
  }

  credit(summary: string | null): void {
    if (summary !== null) this.summariesNewestFirst.push(summary);
  }

  finish(): PeriodContributor {
    return {
      key: this.key,
      written: this.written,
      summaries: [...this.summariesNewestFirst].reverse(),
    };
  }
}

class PeriodBuilder {
  private readonly contributors = new Map<string, ContributorBuilder>();
  private readonly newestSeq: number;
  private readonly newestTimestamp: number;
  private oldestSeq: number;
  private oldestTimestamp: number;
  private rowCount = 0;

  constructor(newest: Pick<LogEntryMeta, 'seq' | 'actorTimestamp'>) {
    this.newestSeq = newest.seq;
    this.newestTimestamp = newest.actorTimestamp;
    this.oldestSeq = newest.seq;
    this.oldestTimestamp = newest.actorTimestamp;
  }

  absorb(row: LogEntryMeta, credited = !isEchoEntry(row)): void {
    this.oldestSeq = row.seq;
    this.oldestTimestamp = row.actorTimestamp;
    this.rowCount += 1;
    if (credited) this.credit(row, row.summary);
  }

  credit(writer: WriterRow, summary: string | null): void {
    const key = contributorKey(writer);
    const existing = this.contributors.get(key);
    if (existing !== undefined) {
      existing.credit(summary);
      return;
    }
    const opened = new ContributorBuilder(writer);
    opened.credit(summary);
    this.contributors.set(key, opened);
  }

  finish(): EditingPeriod {
    const [first, ...rest] = [...this.contributors.values()].map((c) => c.finish());
    return {
      newestSeq: this.newestSeq,
      oldestSeq: this.oldestSeq,
      newestTimestamp: this.newestTimestamp,
      oldestTimestamp: this.oldestTimestamp,
      rowCount: this.rowCount,
      contributors: [first, ...rest],
    };
  }
}

function openPeriod(rowsNewestFirst: readonly LogEntryMeta[]): PeriodBuilder {
  const builder = new PeriodBuilder(rowsNewestFirst[0]);
  for (const row of rowsNewestFirst) builder.absorb(row);
  return builder;
}

function servicePeriods(
  orphansNewestFirst: readonly LogEntryMeta[],
  boundaries: PeriodBoundaries,
): EditingPeriod[] {
  const periods: EditingPeriod[] = [];
  let chain: { readonly builder: PeriodBuilder; oldest: LogEntryMeta } | null = null;
  for (const echo of orphansNewestFirst) {
    if (chain !== null && echoJoinsBelow(chain.oldest, echo, boundaries)) {
      chain.builder.absorb(echo, true);
      chain.oldest = echo;
      continue;
    }
    if (chain !== null) periods.push(chain.builder.finish());
    const builder = new PeriodBuilder(echo);
    builder.absorb(echo, true);
    chain = { builder, oldest: echo };
  }
  if (chain !== null) periods.push(chain.builder.finish());
  return periods;
}

function splitPending(
  pendingNewestFirst: readonly LogEntryMeta[],
  older: Pick<LogEntryMeta, 'seq' | 'actorTimestamp'>,
  boundaries: PeriodBoundaries,
): { readonly attached: readonly LogEntryMeta[]; readonly orphans: readonly LogEntryMeta[] } {
  let prev = older;
  let attachedCount = 0;
  for (let i = pendingNewestFirst.length - 1; i >= 0; i -= 1) {
    const echo = pendingNewestFirst[i];
    if (!echoJoinsBelow(echo, prev, boundaries)) break;
    prev = echo;
    attachedCount += 1;
  }
  const split = pendingNewestFirst.length - attachedCount;
  return { attached: pendingNewestFirst.slice(split), orphans: pendingNewestFirst.slice(0, split) };
}

interface OpenPeriod {
  readonly builder: PeriodBuilder;
  oldestReal: LogEntryMeta;
}

function closeInto(out: EditingPeriod[], open: OpenPeriod | null): null {
  if (open !== null) out.push(open.builder.finish());
  return null;
}

export function groupEditingPeriods(
  rows: readonly LogEntryMeta[],
  floor: ScanFloor,
  boundaries: PeriodBoundaries,
): GroupedWindow {
  const out: EditingPeriod[] = [];
  let open: OpenPeriod | null = null;
  let pending: LogEntryMeta[] = [];

  for (const row of rows) {
    if (boundaries.closesAt.has(row.seq)) {
      open = closeInto(out, open);
      out.push(...servicePeriods(pending, boundaries));
      pending = [];
    }
    if (isEchoEntry(row)) {
      pending.push(row);
      continue;
    }
    if (open !== null && continuesPeriod(open.oldestReal, row, boundaries)) {
      for (const echo of pending) open.builder.absorb(echo);
      open.builder.absorb(row);
      open.oldestReal = row;
      pending = [];
      continue;
    }
    open = closeInto(out, open);
    const { attached, orphans } = splitPending(pending, row, boundaries);
    out.push(...servicePeriods(orphans, boundaries));
    open = { builder: openPeriod([...attached, row]), oldestReal: row };
    pending = [];
  }

  const bottom = rows.at(-1);
  if (bottom === undefined) return { periods: out, horizon: null };
  if (floor.kind === 'log-start' || boundaries.closesAt.has(bottom.seq - 1)) {
    open = closeInto(out, open);
    out.push(...servicePeriods(pending, boundaries));
    return { periods: out, horizon: null };
  }
  const below = floor.kind === 'row' && floor.row.seq === bottom.seq - 1 ? floor.row : undefined;
  if (below === undefined) {
    return { periods: out, horizon: open === null ? null : open.builder.finish() };
  }
  if (open !== null && continuesPeriod(open.oldestReal, below, boundaries)) {
    if (!isEchoEntry(below)) for (const echo of pending) open.builder.absorb(echo);
    return { periods: out, horizon: open.builder.finish() };
  }
  open = closeInto(out, open);
  if (isEchoEntry(below)) return { periods: out, horizon: null };
  const { attached, orphans } = splitPending(pending, below, boundaries);
  out.push(...servicePeriods(orphans, boundaries));
  if (attached.length === 0) return { periods: out, horizon: null };
  const horizon = openPeriod(attached);
  horizon.credit(below, null);
  return { periods: out, horizon: horizon.finish() };
}

export function isServiceOnlyPeriod(period: EditingPeriod): boolean {
  return period.contributors.every((contributor) => isServiceWrite(contributor.written));
}

export interface MergedTimelineRow {
  readonly kind: 'wip';
  readonly period: EditingPeriod;
}
