import { randomUUID } from 'node:crypto';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { PAYLOAD_CHUNK_BYTES } from '../db/storage-limits.ts';
import { insertKeyframe, StoredPayloadIntegrityError } from '../persistence/payloads.ts';
import { BufferMeter, payloadSliceCount, readPayloadSlice } from './payload-slices.ts';

let db: NodeBrainDb;
const brain = randomUUID();
const docId = parseDocId(randomUUID());
const epoch = randomUUID();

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

function patterned(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index++) bytes[index] = (index * 7 + 3) % 256;
  return bytes;
}

describe('payload slices', () => {
  test('a chunked payload reads back in order, one slice of at most a chunk at a time', async () => {
    const payload = patterned(2 * PAYLOAD_CHUNK_BYTES + 1234);
    await db.transaction((tx) => insertKeyframe(tx, { docId, epoch, uptoSeq: 4, bytes: payload }));
    const key = { docId, epoch, seq: 4 };

    const count = await db.transaction((tx) => payloadSliceCount(tx, 'keyframe', key));
    const slices: Uint8Array[] = [];
    for (let index = 0; index < count.slices; index++) {
      slices.push(await db.transaction((tx) => readPayloadSlice(tx, 'keyframe', key, index)));
    }

    expect(count).toEqual({ slices: 3, totalBytes: payload.byteLength });
    expect(slices.map((slice) => slice.byteLength)).toEqual([
      PAYLOAD_CHUNK_BYTES,
      PAYLOAD_CHUNK_BYTES,
      1234,
    ]);
    expect(Buffer.concat(slices)).toEqual(Buffer.from(payload));
  });

  test('a missing chunk is refused as an integrity fault', async () => {
    await db.transaction((tx) =>
      insertKeyframe(tx, { docId, epoch, uptoSeq: 4, bytes: patterned(PAYLOAD_CHUNK_BYTES + 5) }),
    );
    await db.query('DELETE FROM doc_keyframe_chunks WHERE upto_seq = 4');

    await expect(
      db.transaction((tx) => readPayloadSlice(tx, 'keyframe', { docId, epoch, seq: 4 }, 1)),
    ).rejects.toThrow(StoredPayloadIntegrityError);
  });

  test('a slice past the end is refused', async () => {
    await db.transaction((tx) =>
      insertKeyframe(tx, { docId, epoch, uptoSeq: 4, bytes: patterned(10) }),
    );

    await expect(
      db.transaction((tx) => readPayloadSlice(tx, 'keyframe', { docId, epoch, seq: 4 }, 1)),
    ).rejects.toThrow(RangeError);
  });
});

describe('the buffer meter', () => {
  test('tracks the live bytes and their peak', () => {
    const meter = new BufferMeter();
    const first = meter.hold(100);
    const second = meter.hold(50);
    first.release();
    const third = meter.hold(20);

    expect(meter.live).toBe(70);
    expect(meter.peak).toBe(150);
    second.release();
    third.release();
    expect(meter.live).toBe(0);
  });

  test('releasing a hold twice counts it once', () => {
    const meter = new BufferMeter();
    const hold = meter.hold(30);
    hold.release();
    hold.release();

    expect(meter.live).toBe(0);
  });

  test('a hold can grow as its buffer grows', () => {
    const meter = new BufferMeter();
    const hold = meter.hold(10);
    hold.resize(40);

    expect(meter.live).toBe(40);
    expect(meter.peak).toBe(40);
  });
});
