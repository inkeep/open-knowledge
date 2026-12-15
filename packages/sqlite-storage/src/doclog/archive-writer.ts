import type { DocId } from '@inkeep/openknowledge-server/storage-core';
import {
  type ArchivedRowRecord,
  type EncodedObject,
  encodeObject,
  OBJECT_MAX_UNCOMPRESSED_BYTES,
  type ObjectIdentity,
  objectKey,
  RowsBodyBuilder,
} from '../archive/object-codec.ts';
import type { BrainDb } from '../db/contract.ts';
import type { ArchiveObjectKind, ArchivePayloadType } from '../db/schema.ts';
import {
  WRITER_ATTRIBUTION_SQL_COLUMNS,
  type WriterAttributionRow,
  writerAttributionOf,
} from '../db/writer-attribution.ts';
import type { BinaryKind } from '../persistence/payloads.ts';
import {
  type BufferMeter,
  type MeteredHold,
  PAYLOAD_SLICE_BYTES,
  payloadSliceCount,
  readPayloadSlice,
} from './payload-slices.ts';

export interface ArchiveWriterSettings {
  readonly packTargetBytes: number;
  readonly sliceBytes: number;
  readonly metadataPageRows: number;
}

export const DEFAULT_ARCHIVE_WRITER_SETTINGS: ArchiveWriterSettings = Object.freeze({
  packTargetBytes: OBJECT_MAX_UNCOMPRESSED_BYTES,
  sliceBytes: PAYLOAD_SLICE_BYTES,
  metadataPageRows: 256,
});

export interface ArchiveLineage {
  readonly brainId: string;
  readonly docId: DocId;
  readonly epoch: string;
  readonly archiveTimeline: string;
}

export interface ArchiveRowRange extends ArchiveLineage {
  readonly from: number;
  readonly through: number;
}

export interface ArchiveObjectReceipt {
  readonly kind: ArchiveObjectKind;
  readonly from: number;
  readonly through: number;
  readonly payloadType: ArchivePayloadType | null;
  readonly fragmentIndex: number | null;
  readonly fragmentOffset: number | null;
  readonly payloadTotal: number | null;
  readonly storedBytes: number;
  readonly uncompressedBytes: number;
  readonly sha256: string;
  readonly contentSha256: string;
}

export interface BuiltArchiveObject {
  readonly key: string;
  readonly encoded: EncodedObject;
  readonly receipt: ArchiveObjectReceipt;
  readonly rows: readonly SourceRow[];
  release(): void;
}

export interface SourceRow {
  readonly seq: number;
  readonly payloadLength: number;
  readonly inline: boolean;
}

export interface PayloadSource {
  readonly kind: BinaryKind;
  readonly seq: number;
}

interface RowMetadata extends WriterAttributionRow {
  readonly seq: number;
  readonly total_bytes: number;
  readonly session: string;
  readonly actor_timestamp: number;
  readonly summary: string | null;
}

const PAYLOAD_TYPE: Record<BinaryKind, ArchivePayloadType> = {
  update: 'row',
  keyframe: 'keyframe',
};

function identityLineage(lineage: ArchiveLineage) {
  return {
    project: lineage.brainId,
    doc: lineage.docId,
    epoch: lineage.epoch,
    archiveTimeline: lineage.archiveTimeline,
  };
}

async function sealBody(
  lineage: ArchiveLineage,
  identity: ObjectIdentity,
  body: Uint8Array,
  bodyHold: MeteredHold,
  meter: BufferMeter,
  rows: readonly SourceRow[],
  encode: ObjectEncoder,
): Promise<BuiltArchiveObject> {
  const encoded = await encode(identity, body);
  const hold = meter.hold(encoded.bytes.byteLength);
  bodyHold.release();
  const { header } = encoded;
  return {
    key: objectKey({ project: lineage.brainId, doc: lineage.docId }, encoded.sha256),
    encoded,
    rows,
    receipt: {
      kind: header.kind,
      from: header.kind === 'rows' ? header.from : header.payload.seq,
      through: header.kind === 'rows' ? header.through : header.payload.seq,
      payloadType: header.kind === 'fragment' ? header.payload.type : null,
      fragmentIndex: header.kind === 'fragment' ? header.index : null,
      fragmentOffset: header.kind === 'fragment' ? header.offset : null,
      payloadTotal: header.kind === 'fragment' ? header.total : null,
      storedBytes: encoded.bytes.byteLength,
      uncompressedBytes: header.uncompressedLength,
      sha256: encoded.sha256,
      contentSha256: header.contentSha256,
    },
    release: () => hold.release(),
  };
}

export interface ArchiveSource {
  readSlice(lineage: ArchiveLineage, payload: PayloadSource, index: number): Promise<Uint8Array>;
}

export type ObjectEncoder = (identity: ObjectIdentity, body: Uint8Array) => Promise<EncodedObject>;

export interface ArchiveWriterDeps {
  readonly source?: ArchiveSource;
  readonly encode?: ObjectEncoder;
}

export function sqliteArchiveSource(db: Pick<BrainDb, 'transaction'>): ArchiveSource {
  return {
    readSlice: (lineage, payload, index) =>
      db.transaction(
        (tx) =>
          readPayloadSlice(
            tx,
            payload.kind,
            { docId: lineage.docId, epoch: lineage.epoch, seq: payload.seq },
            index,
          ),
        { mode: 'deferred' },
      ),
  };
}

async function* rowMetadata(
  db: Pick<BrainDb, 'transaction'>,
  range: ArchiveRowRange,
  pageRows: number,
): AsyncGenerator<RowMetadata> {
  for (let next = range.from; next <= range.through; ) {
    const page = await db.transaction(
      (tx) =>
        tx.query<RowMetadata>(
          `SELECT seq, total_bytes, session, actor_timestamp, summary, ${WRITER_ATTRIBUTION_SQL_COLUMNS}
            FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq >= ? AND seq <= ? ORDER BY seq LIMIT ?`,
          [range.docId, range.epoch, next, range.through, pageRows],
        ).rows,
      { mode: 'deferred' },
    );
    for (const row of page) {
      if (Number(row.seq) !== next) {
        throw new ArchiveSourceGapError(range.docId, range.epoch, next);
      }
      yield row;
      next += 1;
    }
    if (page.length === 0) throw new ArchiveSourceGapError(range.docId, range.epoch, next);
  }
}

export class ArchiveSourceGapError extends Error {
  readonly firstMissingSeq: number;

  constructor(docId: string, epoch: string, firstMissingSeq: number) {
    super(`document ${docId} epoch ${epoch} has no row at seq ${firstMissingSeq}`);
    this.name = 'ArchiveSourceGapError';
    this.firstMissingSeq = firstMissingSeq;
  }
}

function recordOf(row: RowMetadata, inline: boolean): ArchivedRowRecord {
  return {
    seq: Number(row.seq),
    session: row.session,
    actorTimestamp: Number(row.actor_timestamp),
    summary: row.summary,
    attribution: writerAttributionOf(row),
    payloadLength: Number(row.total_bytes),
    inline,
  };
}

interface OpenRowsObject {
  readonly builder: RowsBodyBuilder;
  readonly hold: MeteredHold;
  readonly from: number;
  through: number;
  readonly rows: SourceRow[];
}

export async function* buildRowObjects(
  db: Pick<BrainDb, 'transaction'>,
  range: ArchiveRowRange,
  meter: BufferMeter,
  settings: ArchiveWriterSettings = DEFAULT_ARCHIVE_WRITER_SETTINGS,
  deps: ArchiveWriterDeps = {},
): AsyncGenerator<BuiltArchiveObject> {
  const source = deps.source ?? sqliteArchiveSource(db);
  const encode = deps.encode ?? encodeObject;
  const packTarget = Math.min(settings.packTargetBytes, OBJECT_MAX_UNCOMPRESSED_BYTES);
  let open: OpenRowsObject | undefined;
  let fragmented: number[] = [];
  async function* flush(): AsyncGenerator<BuiltArchiveObject> {
    if (open === undefined) return;
    const closing = open;
    open = undefined;
    const body = closing.builder.finish();
    yield await sealBody(
      range,
      { ...identityLineage(range), kind: 'rows', from: closing.from, through: closing.through },
      body,
      closing.hold,
      meter,
      closing.rows,
      encode,
    );
    const pending = fragmented;
    fragmented = [];
    for (const seq of pending) {
      yield* buildPayloadFragments(db, range, { kind: 'update', seq }, meter, settings, deps);
    }
  }
  for await (const row of rowMetadata(db, range, settings.metadataPageRows)) {
    const inlineBytes = RowsBodyBuilder.recordBytes(recordOf(row, true), true);
    const inline = inlineBytes <= OBJECT_MAX_UNCOMPRESSED_BYTES;
    const size = inline ? inlineBytes : RowsBodyBuilder.recordBytes(recordOf(row, false), false);
    if (open !== undefined && open.builder.byteLength + size > packTarget) yield* flush();
    if (open === undefined) {
      const builder = new RowsBodyBuilder(OBJECT_MAX_UNCOMPRESSED_BYTES);
      open = {
        builder,
        hold: meter.hold(builder.allocatedBytes),
        from: Number(row.seq),
        through: Number(row.seq),
        rows: [],
      };
    }
    const current: OpenRowsObject = open;
    current.builder.beginRow(recordOf(row, inline));
    if (inline) {
      const slices = Math.max(1, Math.ceil(Number(row.total_bytes) / settings.sliceBytes));
      for (let index = 0; index < slices; index++) {
        const slice = await source.readSlice(
          range,
          { kind: 'update', seq: Number(row.seq) },
          index,
        );
        const sliceHold = meter.hold(slice.byteLength);
        current.builder.appendPayload(slice);
        current.hold.resize(current.builder.allocatedBytes);
        sliceHold.release();
      }
    } else {
      fragmented.push(Number(row.seq));
    }
    current.hold.resize(current.builder.allocatedBytes);
    current.through = Number(row.seq);
    current.rows.push({ seq: Number(row.seq), payloadLength: Number(row.total_bytes), inline });
  }
  yield* flush();
}

export async function* buildPayloadFragments(
  db: Pick<BrainDb, 'transaction'>,
  lineage: ArchiveLineage,
  payload: PayloadSource,
  meter: BufferMeter,
  settings: ArchiveWriterSettings = DEFAULT_ARCHIVE_WRITER_SETTINGS,
  deps: ArchiveWriterDeps = {},
): AsyncGenerator<BuiltArchiveObject> {
  const source = deps.source ?? sqliteArchiveSource(db);
  const encode = deps.encode ?? encodeObject;
  const { totalBytes } = await db.transaction(
    (tx) =>
      payloadSliceCount(tx, payload.kind, {
        docId: lineage.docId,
        epoch: lineage.epoch,
        seq: payload.seq,
      }),
    { mode: 'deferred' },
  );
  const fragmentBytes =
    OBJECT_MAX_UNCOMPRESSED_BYTES - (OBJECT_MAX_UNCOMPRESSED_BYTES % settings.sliceBytes);
  const fragments = Math.max(1, Math.ceil(totalBytes / fragmentBytes));
  for (let index = 0; index < fragments; index++) {
    const offset = index * fragmentBytes;
    const length = Math.min(fragmentBytes, totalBytes - offset);
    const body = new Uint8Array(length);
    const bodyHold = meter.hold(length);
    for (let filled = 0; filled < length; ) {
      const slice = await source.readSlice(
        lineage,
        payload,
        Math.floor((offset + filled) / settings.sliceBytes),
      );
      const sliceHold = meter.hold(slice.byteLength);
      body.set(slice.subarray(0, length - filled), filled);
      filled += Math.min(slice.byteLength, length - filled);
      sliceHold.release();
    }
    yield await sealBody(
      lineage,
      {
        ...identityLineage(lineage),
        kind: 'fragment',
        payload: { type: PAYLOAD_TYPE[payload.kind], seq: payload.seq },
        index,
        offset,
        length,
        total: totalBytes,
      },
      body,
      bodyHold,
      meter,
      [],
      encode,
    );
  }
}
