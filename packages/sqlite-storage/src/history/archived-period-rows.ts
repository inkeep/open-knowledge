import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';
import type { Archive } from '../archive/archive.ts';
import type { ArchivedRowRecord } from '../archive/object-codec.ts';
import type { BrainDb } from '../db/open.ts';
import {
  type ArchivedReadRefusal,
  planArchivedRowsObject,
  readArchivedRows,
} from '../doclog/archive-read.ts';
import type { ArchivedReadGate, ArchivedReadsSaturated } from '../doclog/archived-reads.ts';
import { type LogEntryMeta, recordedWriteOf, type ScanFloor } from './timeline-grouping.ts';

export interface ArchivedPeriodRowsRequest {
  readonly db: BrainDb;
  readonly archive: Archive;
  readonly reads: ArchivedReadGate;
  readonly docId: DocId;
  readonly epoch: string;
  readonly through: number;
  readonly periodClosed: (archivedNewestFirst: readonly LogEntryMeta[]) => boolean;
  readonly limit: number;
  readonly deadline: number;
}

export type ArchivedPeriodRows =
  | {
      readonly ok: true;
      readonly rows: readonly LogEntryMeta[];
      readonly floor: ScanFloor;
    }
  | ArchivedReadRefusal
  | ArchivedReadsSaturated;

export function archivedLogEntry(record: ArchivedRowRecord): LogEntryMeta {
  return {
    seq: record.seq,
    written: recordedWriteOf(record.attribution),
    session: record.session,
    actorTimestamp: record.actorTimestamp,
    summary: record.summary,
  };
}

export async function readArchivedPeriodRows(
  request: ArchivedPeriodRowsRequest,
): Promise<ArchivedPeriodRows> {
  const { db, archive, reads, docId, epoch } = request;
  if (archive.state !== 'on') return { ok: false, reason: 'unavailable', key: null };
  return reads.admit(async (): Promise<ArchivedPeriodRows> => {
    const { deadline } = request;
    const rows: LogEntryMeta[] = [];
    let below = request.through;
    while (below >= 1 && rows.length <= request.limit && !request.periodClosed(rows)) {
      const from = below;
      const object = await db.transaction((tx) => planArchivedRowsObject(tx, docId, epoch, from), {
        mode: 'deferred',
      });
      if (object === undefined)
        return { ok: false, reason: 'unreadable', cause: 'gap', firstMissingSeq: from };
      const read = await readArchivedRows(archive, { docId, epoch }, object, deadline);
      if (!read.ok) return read;
      rows.push(
        ...read.rows
          .map(({ record }) => record)
          .filter((record) => record.seq <= from)
          .sort((a, b) => b.seq - a.seq)
          .map(archivedLogEntry),
      );
      below = object.from - 1;
    }
    const beyond = rows[request.limit];
    const floor: ScanFloor =
      beyond !== undefined
        ? { kind: 'row', row: beyond }
        : below < 1
          ? { kind: 'log-start' }
          : { kind: 'unseen' };
    return { ok: true, rows: rows.slice(0, request.limit), floor };
  });
}
