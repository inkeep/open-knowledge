import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import { type ArchiveStore, sha256Hex } from '../archive/archive.ts';
import {
  type ArchivedRowRecord,
  decodeObject,
  ObjectDecodeError,
  type ObjectHeader,
  parseRowsBody,
  singleChunk,
} from '../archive/object-codec.ts';
import type { BrainTransaction } from '../db/contract.ts';
import { CLOUD_LOAD_ORIGIN } from '../persistence/replay.ts';
import {
  ARCHIVED_READ_FETCHES_IN_FLIGHT,
  DEFAULT_ARCHIVED_READ_BUDGET_MS,
} from './archive-settings.ts';

export type ArchiveReader = Pick<ArchiveStore, 'get'>;

export interface ArchivedObjectRef {
  readonly key: string;
  readonly kind: 'rows' | 'fragment';
  readonly from: number;
  readonly through: number;
  readonly payloadType: 'keyframe' | 'row' | null;
  readonly fragmentIndex: number | null;
  readonly fragmentOffset: number | null;
  readonly payloadTotal: number | null;
  readonly sha256: string;
}

export interface ArchivedRowsObject extends ArchivedObjectRef {
  readonly kind: 'rows';
}

export interface ArchiveReadPlan {
  readonly docId: DocId;
  readonly epoch: string;
  readonly through: number;
  readonly anchorSeq: number;
  readonly anchor: readonly ArchivedObjectRef[];
  readonly objects: readonly ArchivedRowsObject[];
  readonly rowFragments: ReadonlyMap<number, readonly ArchivedObjectRef[]>;
}

export type ArchivedReadRefusal =
  | { readonly ok: false; readonly reason: 'unavailable'; readonly key: string | null }
  | {
      readonly ok: false;
      readonly reason: 'unreadable';
      readonly cause: 'gap';
      readonly firstMissingSeq: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'unreadable';
      readonly cause: 'digest';
      readonly problem: string;
      readonly key: string | null;
    };

export type ArchiveReadPlanned =
  | { readonly ok: true; readonly plan: ArchiveReadPlan }
  | ArchivedReadRefusal;

export type ArchiveReadApplied =
  | {
      readonly ok: true;
      readonly rows: number;
      readonly last: ArchivedRowRecord | undefined;
    }
  | ArchivedReadRefusal;

interface ReceiptRow {
  readonly object_key: string;
  readonly kind: 'rows' | 'fragment';
  readonly from_seq: number;
  readonly through_seq: number;
  readonly payload_type: 'keyframe' | 'row' | null;
  readonly fragment_index: number | null;
  readonly fragment_offset: number | null;
  readonly payload_total: number | null;
  readonly sha256: string;
}

const RECEIPT_COLUMNS =
  'object_key, kind, from_seq, through_seq, payload_type, fragment_index, fragment_offset, payload_total, sha256';

function refOf(row: ReceiptRow): ArchivedObjectRef {
  return {
    key: row.object_key,
    kind: row.kind,
    from: Number(row.from_seq),
    through: Number(row.through_seq),
    payloadType: row.payload_type,
    fragmentIndex: row.fragment_index === null ? null : Number(row.fragment_index),
    fragmentOffset: row.fragment_offset === null ? null : Number(row.fragment_offset),
    payloadTotal: row.payload_total === null ? null : Number(row.payload_total),
    sha256: row.sha256,
  };
}

function completeFragments(refs: readonly ArchivedObjectRef[]): boolean {
  return (
    refs.length > 0 &&
    refs.every((ref, index) => ref.fragmentIndex === index && ref.payloadTotal !== null)
  );
}

function readAnchor(
  tx: BrainTransaction,
  docId: string,
  epoch: string,
  through: number,
): { readonly seq: number; readonly fragments: readonly ArchivedObjectRef[] } {
  const anchors = tx.query<{ from_seq: number }>(
    `SELECT DISTINCT from_seq FROM doc_archive_objects
      WHERE doc_id = ? AND epoch = ? AND kind = 'fragment' AND payload_type = 'keyframe'
        AND committed_at IS NOT NULL AND from_seq <= ?
      ORDER BY from_seq DESC`,
    [docId, epoch, through],
  ).rows;
  for (const anchor of anchors) {
    const fragments = tx
      .query<ReceiptRow>(
        `SELECT ${RECEIPT_COLUMNS} FROM doc_archive_objects
          WHERE doc_id = ? AND epoch = ? AND kind = 'fragment' AND payload_type = 'keyframe'
            AND committed_at IS NOT NULL AND from_seq = ?
          ORDER BY fragment_index`,
        [docId, epoch, anchor.from_seq],
      )
      .rows.map(refOf);
    if (completeFragments(fragments)) return { seq: Number(anchor.from_seq), fragments };
  }
  return { seq: 0, fragments: [] };
}

export function archivedReadDeadline(): number {
  return Date.now() + DEFAULT_ARCHIVED_READ_BUDGET_MS;
}

export function pastArchivedReadDeadline(
  deadline: number,
  object: ArchivedObjectRef,
): ArchivedReadRefusal | undefined {
  return Date.now() >= deadline ? { ok: false, reason: 'unavailable', key: object.key } : undefined;
}

export function planArchivedRowsObject(
  tx: BrainTransaction,
  docId: string,
  epoch: string,
  seq: number,
): ArchivedRowsObject | undefined {
  const row = tx.query<ReceiptRow>(
    `SELECT ${RECEIPT_COLUMNS} FROM doc_archive_objects
      WHERE doc_id = ? AND epoch = ? AND kind = 'rows' AND committed_at IS NOT NULL
        AND from_seq <= ? AND through_seq >= ?
      ORDER BY from_seq DESC LIMIT 1`,
    [docId, epoch, seq, seq],
  ).rows[0];
  return row === undefined ? undefined : (refOf(row) as ArchivedRowsObject);
}

export function planArchiveRead(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  through: number,
): ArchiveReadPlanned {
  const anchor = readAnchor(tx, docId, epoch, through);
  const objects = tx
    .query<ReceiptRow>(
      `SELECT ${RECEIPT_COLUMNS} FROM doc_archive_objects
        WHERE doc_id = ? AND epoch = ? AND kind = 'rows' AND committed_at IS NOT NULL
          AND through_seq >= ? AND from_seq <= ?
        ORDER BY from_seq`,
      [docId, epoch, Math.min(anchor.seq + 1, through), through],
    )
    .rows.map(refOf) as ArchivedRowsObject[];
  let next = anchor.seq + 1;
  for (const object of objects) {
    if (object.from > next)
      return { ok: false, reason: 'unreadable', cause: 'gap', firstMissingSeq: next };
    next = object.through + 1;
  }
  if (next <= through)
    return { ok: false, reason: 'unreadable', cause: 'gap', firstMissingSeq: next };
  const fragments = tx
    .query<ReceiptRow>(
      `SELECT ${RECEIPT_COLUMNS} FROM doc_archive_objects
        WHERE doc_id = ? AND epoch = ? AND kind = 'fragment' AND payload_type = 'row'
          AND committed_at IS NOT NULL AND from_seq > ? AND from_seq <= ?
        ORDER BY from_seq, fragment_index`,
      [docId, epoch, anchor.seq, through],
    )
    .rows.map(refOf);
  const rowFragments = new Map<number, ArchivedObjectRef[]>();
  for (const fragment of fragments) {
    const list = rowFragments.get(fragment.from) ?? [];
    list.push(fragment);
    rowFragments.set(fragment.from, list);
  }
  return {
    ok: true,
    plan: {
      docId,
      epoch,
      through,
      anchorSeq: anchor.seq,
      anchor: anchor.fragments,
      objects,
      rowFragments,
    },
  };
}

type Fetched =
  | {
      readonly ok: true;
      readonly header: ObjectHeader;
      readonly formatMinor: number;
      readonly body: Uint8Array;
    }
  | ArchivedReadRefusal;

function digestRefusal(ref: ArchivedObjectRef, problem: string): ArchivedReadRefusal {
  return { ok: false, reason: 'unreadable', cause: 'digest', problem, key: ref.key };
}

async function fetchObject(
  archive: ArchiveReader,
  lineage: Pick<ArchiveReadPlan, 'docId' | 'epoch'>,
  ref: ArchivedObjectRef,
  deadline: number,
): Promise<Fetched> {
  if (Date.now() >= deadline) return { ok: false, reason: 'unavailable', key: ref.key };
  const got = await archive.get(ref.key);
  if (!got.ok) {
    return got.reason === 'unavailable'
      ? { ok: false, reason: 'unavailable', key: ref.key }
      : digestRefusal(ref, 'the archive holds no object at its key');
  }
  if ((await sha256Hex(got.bytes)) !== ref.sha256) {
    return digestRefusal(ref, 'the object does not match the checksum recorded at upload');
  }
  let decoded: Awaited<ReturnType<typeof decodeObject>>;
  try {
    decoded = await decodeObject(got.bytes);
  } catch (error) {
    if (!(error instanceof ObjectDecodeError)) throw error;
    return digestRefusal(ref, `the object does not decode (${error.message})`);
  }
  const { header } = decoded;
  if (header.doc !== lineage.docId || header.epoch !== lineage.epoch) {
    return digestRefusal(ref, 'the object belongs to another document lineage');
  }
  const matches =
    header.kind === 'rows'
      ? ref.kind === 'rows' && header.from === ref.from && header.through === ref.through
      : ref.kind === 'fragment' &&
        header.payload.type === ref.payloadType &&
        header.payload.seq === ref.from &&
        header.index === ref.fragmentIndex &&
        header.offset === ref.fragmentOffset &&
        header.total === ref.payloadTotal;
  if (!matches)
    return digestRefusal(ref, 'the object holds another range than its committed record');
  return { ok: true, header, formatMinor: decoded.formatMinor, body: decoded.body };
}

function windowedFetch(
  archive: ArchiveReader,
  lineage: Pick<ArchiveReadPlan, 'docId' | 'epoch'>,
  refs: readonly ArchivedObjectRef[],
  deadline: number,
  inFlight: number,
): Array<() => Promise<Fetched>> {
  const started = new Map<number, Promise<Fetched>>();
  const start = (index: number) => {
    const ref = refs[index];
    if (ref === undefined || started.has(index)) return;
    started.set(index, fetchObject(archive, lineage, ref, deadline));
  };
  return refs.map((_ref, index) => () => {
    for (let ahead = index; ahead < Math.min(refs.length, index + inFlight); ahead++) start(ahead);
    const fetched = started.get(index);
    if (fetched === undefined) throw new Error('an archived fetch was not started');
    started.delete(index);
    return fetched;
  });
}

export async function assemblePayload(
  archive: ArchiveReader,
  plan: Pick<ArchiveReadPlan, 'docId' | 'epoch'>,
  fragments: readonly ArchivedObjectRef[],
  deadline: number,
): Promise<{ readonly ok: true; readonly bytes: Uint8Array } | ArchivedReadRefusal> {
  const first = fragments[0];
  if (first === undefined || first.payloadTotal === null) {
    return {
      ok: false,
      reason: 'unreadable',
      cause: 'digest',
      problem: 'a payload has no fragments',
      key: null,
    };
  }
  const bytes = new Uint8Array(first.payloadTotal);
  let filled = 0;
  for (const next of windowedFetch(
    archive,
    plan,
    fragments,
    deadline,
    ARCHIVED_READ_FETCHES_IN_FLIGHT,
  )) {
    const fetched = await next();
    if (!fetched.ok) return fetched;
    if (fetched.header.kind !== 'fragment' || fetched.header.offset !== filled) {
      return {
        ok: false,
        reason: 'unreadable',
        cause: 'digest',
        problem: 'a payload fragment is out of place',
        key: null,
      };
    }
    bytes.set(fetched.body, filled);
    filled += fetched.body.byteLength;
  }
  if (filled !== bytes.byteLength) {
    return {
      ok: false,
      reason: 'unreadable',
      cause: 'digest',
      problem: 'a payload is missing a fragment',
      key: null,
    };
  }
  return { ok: true, bytes };
}

function applyUpdates(into: Y.Doc, payloads: Iterable<Uint8Array>): void {
  Y.transact(
    into,
    () => {
      for (const payload of payloads) Y.applyUpdate(into, payload, CLOUD_LOAD_ORIGIN);
    },
    CLOUD_LOAD_ORIGIN,
    false,
  );
}

export async function readArchivedRows(
  archive: ArchiveReader,
  lineage: Pick<ArchiveReadPlan, 'docId' | 'epoch'>,
  object: ArchivedRowsObject,
  deadline = archivedReadDeadline(),
): Promise<
  | {
      readonly ok: true;
      readonly rows: readonly {
        readonly record: ArchivedRowRecord;
        readonly payload: Uint8Array | null;
      }[];
    }
  | ArchivedReadRefusal
> {
  const fetched = await fetchObject(archive, lineage, object, deadline);
  if (!fetched.ok) return fetched;
  const { header } = fetched;
  if (header.kind !== 'rows') return digestRefusal(object, 'the object is not a rows object');
  const rows: { record: ArchivedRowRecord; payload: Uint8Array | null }[] = [];
  let current: { record: ArchivedRowRecord; payload: Uint8Array | null } | undefined;
  try {
    await parseRowsBody({ header, formatMinor: fetched.formatMinor }, singleChunk(fetched.body), {
      onRow: (record) => {
        current = { record, payload: record.inline ? new Uint8Array(record.payloadLength) : null };
        rows.push(current);
      },
      onPayload: (slice, offset) => {
        current?.payload?.set(slice, offset);
      },
    });
  } catch (error) {
    if (!(error instanceof ObjectDecodeError)) throw error;
    return digestRefusal(object, `the rows do not parse (${error.message})`);
  }
  return { ok: true, rows };
}

export async function applyArchiveRead(
  archive: ArchiveReader,
  plan: ArchiveReadPlan,
  into: Y.Doc,
  suffix: readonly Uint8Array[] = [],
  deadline = archivedReadDeadline(),
): Promise<ArchiveReadApplied> {
  if (plan.anchor.length > 0) {
    const anchor = await assemblePayload(archive, plan, plan.anchor, deadline);
    if (!anchor.ok) return anchor;
    applyUpdates(into, [anchor.bytes]);
  }
  let rows = 0;
  let last: ArchivedRowRecord | undefined;
  for (const object of plan.objects) {
    const read = await readArchivedRows(archive, plan, object, deadline);
    if (!read.ok) return read;
    const payloads: Uint8Array[] = [];
    for (const { record, payload } of read.rows) {
      if (record.seq === plan.through) last = record;
      if (record.seq <= plan.anchorSeq || record.seq > plan.through) continue;
      if (payload !== null) {
        payloads.push(payload);
      } else {
        const fragments = plan.rowFragments.get(record.seq) ?? [];
        const assembled = await assemblePayload(archive, plan, fragments, deadline);
        if (!assembled.ok) return assembled;
        if (assembled.bytes.byteLength !== record.payloadLength) {
          return digestRefusal(object, `row ${record.seq} reassembles to the wrong length`);
        }
        payloads.push(assembled.bytes);
      }
    }
    applyUpdates(into, payloads);
    rows += payloads.length;
  }
  applyUpdates(into, suffix);
  return {
    ok: true,
    rows: rows + suffix.length,
    last,
  };
}
