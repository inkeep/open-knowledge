import {
  type ArchivedRowRecord,
  inflateObjectBody,
  ObjectDecodeError,
  type ObjectFrame,
  parseRowsBody,
  readObjectFrame,
} from '../archive/object-codec.ts';
import type { BrainDb } from '../db/contract.ts';
import type { ArchivePayloadType } from '../db/schema.ts';
import {
  sameWriterAttribution,
  WRITER_ATTRIBUTION_SQL_COLUMNS,
  type WriterAttributionRow,
  writerAttributionOf,
} from '../db/writer-attribution.ts';
import type { BinaryKind } from '../persistence/payloads.ts';
import type {
  ArchiveLineage,
  ArchiveRowRange,
  BuiltArchiveObject,
  PayloadSource,
} from './archive-writer.ts';
import { PAYLOAD_SLICE_BYTES, payloadSliceCount, readPayloadSlice } from './payload-slices.ts';

export type SourceCheck = { readonly ok: true } | { readonly ok: false; readonly problem: string };

const PASSED: SourceCheck = Object.freeze({ ok: true });

class SourceMismatch extends Error {}

interface SourceRowMetadata extends WriterAttributionRow {
  readonly seq: number;
  readonly total_bytes: number;
  readonly session: string;
  readonly actor_timestamp: number;
  readonly summary: string | null;
}

interface ExpectedPayload {
  readonly total: number;
  nextIndex: number;
  nextOffset: number;
}

const KIND_OF_TYPE: Record<ArchivePayloadType, BinaryKind> = {
  row: 'update',
  keyframe: 'keyframe',
};

function payloadKey(kind: BinaryKind, seq: number): string {
  return `${kind}:${seq}`;
}

class SourceComparer {
  private readonly db: Pick<BrainDb, 'transaction'>;
  private readonly lineage: ArchiveLineage;
  private readonly payload: PayloadSource;
  private sliceIndex = -1;
  private slice: Uint8Array = new Uint8Array(0);

  constructor(db: Pick<BrainDb, 'transaction'>, lineage: ArchiveLineage, payload: PayloadSource) {
    this.db = db;
    this.lineage = lineage;
    this.payload = payload;
  }

  async compare(chunk: Uint8Array, offset: number): Promise<void> {
    let position = 0;
    while (position < chunk.byteLength) {
      const at = offset + position;
      const index = Math.floor(at / PAYLOAD_SLICE_BYTES);
      if (index !== this.sliceIndex) {
        this.slice = await this.db.transaction(
          (tx) =>
            readPayloadSlice(
              tx,
              this.payload.kind,
              { docId: this.lineage.docId, epoch: this.lineage.epoch, seq: this.payload.seq },
              index,
            ),
          { mode: 'deferred' },
        );
        this.sliceIndex = index;
      }
      const within = at - index * PAYLOAD_SLICE_BYTES;
      const run = Math.min(chunk.byteLength - position, this.slice.byteLength - within);
      if (run <= 0) {
        throw new SourceMismatch(
          `${this.payload.kind} ${this.payload.seq} holds no byte at offset ${at}`,
        );
      }
      for (let step = 0; step < run; step++) {
        if (chunk[position + step] !== this.slice[within + step]) {
          throw new SourceMismatch(
            `${this.payload.kind} ${this.payload.seq} differs from its source at offset ${at + step}`,
          );
        }
      }
      position += run;
    }
  }
}

export class ArchiveSourceChecker {
  private readonly db: Pick<BrainDb, 'transaction'>;
  private readonly lineage: ArchiveLineage;
  private readonly through: number | undefined;
  private nextRow: number | undefined;
  private readonly payloads = new Map<string, ExpectedPayload>();

  constructor(db: Pick<BrainDb, 'transaction'>, scope: ArchiveLineage | ArchiveRowRange) {
    this.db = db;
    this.lineage = scope;
    this.nextRow = 'from' in scope ? scope.from : undefined;
    this.through = 'through' in scope ? scope.through : undefined;
  }

  async expectPayload(payload: PayloadSource): Promise<void> {
    const count = await this.db.transaction(
      (tx) =>
        payloadSliceCount(tx, payload.kind, {
          docId: this.lineage.docId,
          epoch: this.lineage.epoch,
          seq: payload.seq,
        }),
      { mode: 'deferred' },
    );
    this.payloads.set(payloadKey(payload.kind, payload.seq), {
      total: count.totalBytes,
      nextIndex: 0,
      nextOffset: 0,
    });
  }

  async check(object: BuiltArchiveObject): Promise<SourceCheck> {
    try {
      const frame = readObjectFrame(object.encoded.bytes);
      this.checkLineage(frame);
      if (frame.header.kind === 'rows') await this.checkRows(frame);
      else await this.checkFragment(frame);
      return PASSED;
    } catch (error) {
      if (error instanceof SourceMismatch || error instanceof ObjectDecodeError) {
        return { ok: false, problem: `${object.key}: ${error.message}` };
      }
      throw error;
    }
  }

  finish(): SourceCheck {
    if (this.through !== undefined && this.nextRow !== this.through + 1) {
      return {
        ok: false,
        problem: `the objects cover rows through ${(this.nextRow ?? 1) - 1}, not ${this.through}`,
      };
    }
    for (const [key, payload] of this.payloads) {
      if (payload.nextOffset !== payload.total) {
        return {
          ok: false,
          problem: `${key} is archived through byte ${payload.nextOffset} of ${payload.total}`,
        };
      }
    }
    return PASSED;
  }

  private checkLineage(frame: ObjectFrame): void {
    const { header } = frame;
    if (
      header.project !== this.lineage.brainId ||
      header.doc !== this.lineage.docId ||
      header.epoch !== this.lineage.epoch ||
      header.archiveTimeline !== this.lineage.archiveTimeline
    ) {
      throw new SourceMismatch('the object names another document lineage');
    }
  }

  private async checkRows(frame: ObjectFrame): Promise<void> {
    const { header } = frame;
    if (header.kind !== 'rows') return;
    if (this.nextRow === undefined || header.from !== this.nextRow) {
      throw new SourceMismatch(
        `rows ${header.from}-${header.through} do not follow ${this.nextRow}`,
      );
    }
    if (this.through !== undefined && header.through > this.through) {
      throw new SourceMismatch(`rows run past the attempt's last row ${this.through}`);
    }
    const sources = await this.db.transaction(
      (tx) =>
        tx.query<SourceRowMetadata>(
          `SELECT seq, total_bytes, session, actor_timestamp, summary, ${WRITER_ATTRIBUTION_SQL_COLUMNS}
            FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq >= ? AND seq <= ? ORDER BY seq`,
          [this.lineage.docId, this.lineage.epoch, header.from, header.through],
        ).rows,
      { mode: 'deferred' },
    );
    let comparer: SourceComparer | undefined;
    await parseRowsBody({ header, formatMinor: frame.formatMinor }, inflateObjectBody(frame), {
      onRow: (record) => {
        const source = sources[record.seq - header.from];
        if (source === undefined || Number(source.seq) !== record.seq) {
          throw new SourceMismatch(`row ${record.seq} has no stored source`);
        }
        compareAttribution(record, source);
        comparer = record.inline
          ? new SourceComparer(this.db, this.lineage, { kind: 'update', seq: record.seq })
          : undefined;
        if (!record.inline) {
          this.payloads.set(payloadKey('update', record.seq), {
            total: record.payloadLength,
            nextIndex: 0,
            nextOffset: 0,
          });
        }
      },
      onPayload: async (slice, offset) => {
        if (comparer === undefined) throw new SourceMismatch('a payload byte has no row');
        await comparer.compare(slice, offset);
      },
    });
    this.nextRow = header.through + 1;
  }

  private async checkFragment(frame: ObjectFrame): Promise<void> {
    const { header } = frame;
    if (header.kind !== 'fragment') return;
    const kind = KIND_OF_TYPE[header.payload.type];
    const key = payloadKey(kind, header.payload.seq);
    const expected = this.payloads.get(key);
    if (expected === undefined) throw new SourceMismatch(`${key} was not expected`);
    if (
      header.index !== expected.nextIndex ||
      header.offset !== expected.nextOffset ||
      header.total !== expected.total
    ) {
      throw new SourceMismatch(
        `${key} fragment ${header.index} at ${header.offset} of ${header.total} does not follow ${expected.nextOffset} of ${expected.total}`,
      );
    }
    const comparer = new SourceComparer(this.db, this.lineage, {
      kind,
      seq: header.payload.seq,
    });
    let position = header.offset;
    for await (const chunk of inflateObjectBody(frame)) {
      await comparer.compare(chunk, position);
      position += chunk.byteLength;
    }
    expected.nextIndex += 1;
    expected.nextOffset = position;
  }
}

function compareAttribution(record: ArchivedRowRecord, source: SourceRowMetadata): void {
  const same =
    record.payloadLength === Number(source.total_bytes) &&
    record.session === source.session &&
    record.actorTimestamp === Number(source.actor_timestamp) &&
    record.summary === source.summary &&
    sameWriterAttribution(record.attribution, writerAttributionOf(source));
  if (!same) throw new SourceMismatch(`row ${record.seq} does not match its stored row`);
}
