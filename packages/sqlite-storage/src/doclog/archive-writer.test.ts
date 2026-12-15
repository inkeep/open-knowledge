import { randomUUID } from 'node:crypto';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  type ArchivedRowRecord,
  decodeObject,
  inflateObjectBody,
  OBJECT_MAX_UNCOMPRESSED_BYTES,
  objectKey,
  parseRowsBody,
  readObjectFrame,
} from '../archive/object-codec.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { PAYLOAD_CHUNK_BYTES } from '../db/storage-limits.ts';
import {
  stampedAttribution,
  stampWriterAttribution,
} from '../db/writer-attribution.test-helper.ts';
import { UNATTRIBUTED, WRITER_ATTRIBUTION_COLUMNS } from '../db/writer-attribution.ts';
import { insertKeyframe } from '../persistence/payloads.ts';
import { appendLogUpdates, type LogUpdate } from './append.ts';
import {
  type BuiltArchiveObject,
  buildPayloadFragments,
  buildRowObjects,
  DEFAULT_ARCHIVE_WRITER_SETTINGS,
} from './archive-writer.ts';
import { BufferMeter } from './payload-slices.ts';

const MIB = 1024 * 1024;

let db: NodeBrainDb;
const brain = randomUUID();
const docId = parseDocId(randomUUID());
const epoch = randomUUID();
const LINEAGE = { brainId: brain, docId, epoch, archiveTimeline: 'timeline-1' };

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Project']);
    tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
      docId,
      brain,
      'doc.md',
      epoch,
    ]);
  });
});

afterEach(() => {
  db.close();
});

function payloadOf(seed: number, size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  let state = seed * 2654435761;
  for (let index = 0; index < size; index++) {
    state = (state * 1103515245 + 12345) >>> 0;
    bytes[index] = state >>> 24;
  }
  return bytes;
}

function update(seq: number, size: number): LogUpdate {
  return {
    bytes: payloadOf(seq, size),
    principal: `person-${seq % 3}`,
    session: `session-${seq % 4}`,
    brainId: brain,
    actorTimestamp: 1_700_000_000_000 + seq,
    summary: seq === 3 ? 'rewrote the intro' : null,
  };
}

async function appendRows(sizes: readonly number[]): Promise<void> {
  await db.transaction((tx) =>
    appendLogUpdates(tx, {
      docId,
      epoch,
      updates: sizes.map((size, index) => update(index + 1, size)),
      maxBoundParameters: 999,
    }),
  );
}

async function collect(objects: AsyncIterable<BuiltArchiveObject>): Promise<BuiltArchiveObject[]> {
  const built: BuiltArchiveObject[] = [];
  for await (const object of objects) {
    built.push(object);
    object.release();
  }
  return built;
}

async function rowsOf(object: BuiltArchiveObject) {
  const frame = readObjectFrame(object.encoded.bytes);
  if (frame.header.kind !== 'rows') throw new Error('not a rows object');
  const rows: ArchivedRowRecord[] = [];
  const payloads: Uint8Array[] = [];
  let current: number[] = [];
  await parseRowsBody(
    { header: frame.header, formatMinor: frame.formatMinor },
    inflateObjectBody(frame),
    {
      onRow: (record) => {
        if (rows.length > 0) payloads.push(Uint8Array.from(current));
        rows.push(record);
        current = [];
      },
      onPayload: (slice) => {
        current.push(...slice);
      },
    },
  );
  if (rows.length > 0) payloads.push(Uint8Array.from(current));
  return { rows, payloads };
}

describe('the archive writer', () => {
  test('carries the five writer fields of every row, set or not', async () => {
    await appendRows([10, 20, 30]);
    await db.transaction((tx) => {
      stampWriterAttribution(tx, 'doc_updates', 'seq');
      tx.query(
        'UPDATE doc_updates SET actor_client_id = NULL, actor_session_name = NULL WHERE seq = 2',
      );
      tx.query(
        `UPDATE doc_updates SET ${WRITER_ATTRIBUTION_COLUMNS.map((column) => `${column} = NULL`).join(', ')} WHERE seq = 3`,
      );
    });

    const [object] = await collect(
      buildRowObjects(db, { ...LINEAGE, from: 1, through: 3 }, new BufferMeter()),
    );
    if (object === undefined) throw new Error('no object');
    const read = await rowsOf(object);

    expect(read.rows.map((row) => row.attribution)).toEqual([
      stampedAttribution(1),
      { ...stampedAttribution(2), actorClientId: null, actorSessionName: null },
      UNATTRIBUTED,
    ]);
  });

  test('packs small rows into one rows object', async () => {
    await appendRows([10, 20, 30, 40]);

    const built = await collect(
      buildRowObjects(db, { ...LINEAGE, from: 1, through: 4 }, new BufferMeter()),
    );

    expect(built).toHaveLength(1);
    const [object] = built;
    if (object === undefined) throw new Error('no object');
    expect(object.receipt).toMatchObject({ kind: 'rows', from: 1, through: 4 });
    expect(object.key).toBe(objectKey({ project: brain, doc: docId }, object.encoded.sha256));
    const read = await rowsOf(object);
    expect(read.rows.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
    expect(read.rows[2]).toEqual({
      seq: 3,
      session: 'session-3',
      actorTimestamp: 1_700_000_000_003,
      summary: 'rewrote the intro',
      attribution: UNATTRIBUTED,
      payloadLength: 30,
      inline: true,
    });
    expect(read.payloads).toEqual(
      [1, 2, 3, 4].map((seq, index) => payloadOf(seq, [10, 20, 30, 40][index] ?? 0)),
    );
  });

  test('a row over the object cap is stored as fragments of at most 8 MiB, recorded in its rows object without a payload', async () => {
    const large = OBJECT_MAX_UNCOMPRESSED_BYTES + 3 * PAYLOAD_CHUNK_BYTES + 7;
    await appendRows([100, large, 200]);

    const built = await collect(
      buildRowObjects(db, { ...LINEAGE, from: 1, through: 3 }, new BufferMeter()),
    );

    expect(built.map((object) => object.receipt)).toEqual([
      expect.objectContaining({ kind: 'rows', from: 1, through: 3 }),
      expect.objectContaining({
        kind: 'fragment',
        from: 2,
        through: 2,
        payloadType: 'row',
        fragmentIndex: 0,
        fragmentOffset: 0,
        payloadTotal: large,
        uncompressedBytes: OBJECT_MAX_UNCOMPRESSED_BYTES,
      }),
      expect.objectContaining({
        kind: 'fragment',
        from: 2,
        through: 2,
        payloadType: 'row',
        fragmentIndex: 1,
        fragmentOffset: OBJECT_MAX_UNCOMPRESSED_BYTES,
        payloadTotal: large,
        uncompressedBytes: large - OBJECT_MAX_UNCOMPRESSED_BYTES,
      }),
    ]);
    const [rows, ...fragments] = built;
    if (rows === undefined) throw new Error('no rows object');
    const read = await rowsOf(rows);
    expect(read.rows.map((row) => [row.seq, row.inline, row.payloadLength])).toEqual([
      [1, true, 100],
      [2, false, large],
      [3, true, 200],
    ]);
    const decoded = await Promise.all(
      fragments.map(async (fragment) => (await decodeObject(fragment.encoded.bytes)).body),
    );
    expect(Buffer.concat(decoded).equals(Buffer.from(payloadOf(2, large)))).toBe(true);
  });

  test('rows that do not fit the pack target start a new object, and every object stays within the cap', async () => {
    await appendRows([3 * MIB, 3 * MIB, 3 * MIB, 3 * MIB]);

    const built = await collect(
      buildRowObjects(db, { ...LINEAGE, from: 1, through: 4 }, new BufferMeter()),
    );

    expect(built.map((object) => [object.receipt.from, object.receipt.through])).toEqual([
      [1, 2],
      [3, 4],
    ]);
    for (const object of built) {
      expect(object.receipt.uncompressedBytes).toBeLessThanOrEqual(OBJECT_MAX_UNCOMPRESSED_BYTES);
    }
  });

  test('building the same rows twice produces the same objects', async () => {
    await appendRows([500, 600 * 1024, 70]);
    const range = { ...LINEAGE, from: 1, through: 3 };

    const first = await collect(buildRowObjects(db, range, new BufferMeter()));
    const second = await collect(buildRowObjects(db, range, new BufferMeter()));

    expect(second.map((object) => object.key)).toEqual(first.map((object) => object.key));
  });

  test('a stored keyframe is copied as payload fragments that reassemble to its bytes', async () => {
    const keyframe = payloadOf(99, OBJECT_MAX_UNCOMPRESSED_BYTES + 11);
    await appendRows([10]);
    await db.transaction((tx) => insertKeyframe(tx, { docId, epoch, uptoSeq: 1, bytes: keyframe }));

    const built = await collect(
      buildPayloadFragments(db, LINEAGE, { kind: 'keyframe', seq: 1 }, new BufferMeter()),
    );

    expect(built.map((object) => object.receipt)).toEqual([
      expect.objectContaining({
        kind: 'fragment',
        payloadType: 'keyframe',
        from: 1,
        fragmentIndex: 0,
      }),
      expect.objectContaining({
        kind: 'fragment',
        payloadType: 'keyframe',
        from: 1,
        fragmentIndex: 1,
      }),
    ]);
    const decoded = await Promise.all(
      built.map(async (object) => (await decodeObject(object.encoded.bytes)).body),
    );
    expect(Buffer.concat(decoded).equals(Buffer.from(keyframe))).toBe(true);
  });

  test('buffers held at once stay within one object, its compressed copy and one source slice', async () => {
    const large = 2 * OBJECT_MAX_UNCOMPRESSED_BYTES + 5;
    await appendRows([large, 4 * MIB, 4 * MIB]);
    const meter = new BufferMeter();

    await collect(buildRowObjects(db, { ...LINEAGE, from: 1, through: 3 }, meter));

    expect(meter.peak).toBeLessThanOrEqual(
      2 * OBJECT_MAX_UNCOMPRESSED_BYTES + DEFAULT_ARCHIVE_WRITER_SETTINGS.sliceBytes + 64 * 1024,
    );
    expect(meter.live).toBe(0);
  });
});
