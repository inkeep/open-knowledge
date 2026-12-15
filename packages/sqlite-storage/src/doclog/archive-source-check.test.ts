import { randomUUID } from 'node:crypto';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { encodeObject, OBJECT_MAX_UNCOMPRESSED_BYTES } from '../archive/object-codec.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { PAYLOAD_CHUNK_BYTES } from '../db/storage-limits.ts';
import { stampWriterAttribution } from '../db/writer-attribution.test-helper.ts';
import { WRITER_ATTRIBUTION_COLUMNS } from '../db/writer-attribution.ts';
import { insertKeyframe } from '../persistence/payloads.ts';
import { appendLogUpdates, type LogUpdate } from './append.ts';
import { ArchiveSourceChecker } from './archive-source-check.ts';
import {
  type ArchiveSource,
  type ArchiveWriterDeps,
  type BuiltArchiveObject,
  buildPayloadFragments,
  buildRowObjects,
  DEFAULT_ARCHIVE_WRITER_SETTINGS,
  type ObjectEncoder,
  sqliteArchiveSource,
} from './archive-writer.ts';
import { BufferMeter } from './payload-slices.ts';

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
    principal: 'person',
    session: 'session',
    brainId: brain,
    actorTimestamp: seq,
  };
}

const LARGE_ROW = OBJECT_MAX_UNCOMPRESSED_BYTES + 3 * PAYLOAD_CHUNK_BYTES + 9;
const SIZES = [100, 3 * PAYLOAD_CHUNK_BYTES + 17, LARGE_ROW, 50];

async function seedLog(): Promise<void> {
  await db.transaction((tx) =>
    appendLogUpdates(tx, {
      docId,
      epoch,
      updates: SIZES.map((size, index) => update(index + 1, size)),
      maxBoundParameters: 999,
    }),
  );
}

async function checkAll(deps: ArchiveWriterDeps = {}) {
  const checker = new ArchiveSourceChecker(db, { ...LINEAGE, from: 1, through: SIZES.length });
  const outcomes: { kind: string; ok: boolean }[] = [];
  for await (const object of buildRowObjects(
    db,
    { ...LINEAGE, from: 1, through: SIZES.length },
    new BufferMeter(),
    DEFAULT_ARCHIVE_WRITER_SETTINGS,
    deps,
  )) {
    const checked = await checker.check(object);
    outcomes.push({ kind: object.receipt.kind, ok: checked.ok });
    object.release();
    if (!checked.ok) return { outcomes, finished: checked };
  }
  return { outcomes, finished: checker.finish() };
}

async function collectObjects() {
  const objects = [];
  for await (const object of buildRowObjects(
    db,
    { ...LINEAGE, from: 1, through: SIZES.length },
    new BufferMeter(),
  )) {
    objects.push(object);
    object.release();
  }
  return objects;
}

function faultySource(fault: (payloadSeq: number, index: number) => number): ArchiveSource {
  const real = sqliteArchiveSource(db);
  return {
    readSlice: (lineage, payload, index) =>
      real.readSlice(lineage, payload, fault(payload.seq, index)),
  };
}

describe('the write-time source check', () => {
  test('passes every object an honest writer builds, and the attempt as a whole', async () => {
    await seedLog();

    const result = await checkAll();

    expect(result.outcomes).toEqual([
      { kind: 'rows', ok: true },
      { kind: 'fragment', ok: true },
      { kind: 'fragment', ok: true },
    ]);
    expect(result.finished).toEqual({ ok: true });
  });

  test('passes rows whose five writer fields the objects carry', async () => {
    await seedLog();
    await db.transaction((tx) => stampWriterAttribution(tx, 'doc_updates', 'seq'));

    const result = await checkAll();

    expect(result.outcomes[0]).toEqual({ kind: 'rows', ok: true });
    expect(result.finished).toEqual({ ok: true });
  });

  test.each(WRITER_ATTRIBUTION_COLUMNS)(
    'refuses a rows object whose %s differs from the stored row',
    async (column) => {
      await seedLog();
      await db.transaction((tx) => stampWriterAttribution(tx, 'doc_updates', 'seq'));
      const checker = new ArchiveSourceChecker(db, { ...LINEAGE, from: 1, through: SIZES.length });
      const [rows] = await collectObjects();
      if (rows === undefined) throw new Error('no rows object');
      await db.transaction((tx) =>
        tx.query(`UPDATE doc_updates SET ${column} = NULL WHERE seq = 1`),
      );

      expect(await checker.check(rows)).toMatchObject({ ok: false });
    },
  );

  test('refuses a payload that dropped a slice', async () => {
    await seedLog();

    const real = sqliteArchiveSource(db);
    const dropping: ArchiveSource = {
      readSlice: async (lineage, payload, index) =>
        payload.seq === 2 && index === 1
          ? new Uint8Array(0)
          : real.readSlice(lineage, payload, index),
    };

    const result = await checkAll({ source: dropping });

    expect(result.finished).toMatchObject({ ok: false });
  });

  test('refuses a fragment written from the wrong resume offset', async () => {
    await seedLog();

    const result = await checkAll({
      source: faultySource((seq, index) => (seq === 3 && index === 16 ? 15 : index)),
    });

    expect(result.outcomes.at(-1)).toEqual({ kind: 'fragment', ok: false });
    expect(result.finished).toMatchObject({ ok: false });
  });

  test('refuses an object whose compressed body is damaged', async () => {
    await seedLog();
    const damaging: ObjectEncoder = async (identity, body) => {
      const encoded = await encodeObject(identity, body);
      const bytes = encoded.bytes.slice();
      bytes[bytes.byteLength - 20] = (bytes[bytes.byteLength - 20] ?? 0) ^ 0xff;
      return { ...encoded, bytes };
    };

    const result = await checkAll({ encode: damaging });

    expect(result.outcomes[0]).toEqual({ kind: 'rows', ok: false });
  });

  test('refuses an equal-length swap of two slices within a payload', async () => {
    await seedLog();

    const result = await checkAll({
      source: faultySource((seq, index) => (seq === 2 && index < 2 ? 1 - index : index)),
    });

    expect(result.outcomes[0]).toEqual({ kind: 'rows', ok: false });
  });

  test('refuses an attempt that stops before its last row', async () => {
    await seedLog();
    const checker = new ArchiveSourceChecker(db, { ...LINEAGE, from: 1, through: SIZES.length });
    const objects: BuiltArchiveObject[] = [];
    for await (const object of buildRowObjects(
      db,
      { ...LINEAGE, from: 1, through: 2 },
      new BufferMeter(),
    )) {
      objects.push(object);
    }

    for (const object of objects) expect(await checker.check(object)).toEqual({ ok: true });
    expect(checker.finish()).toMatchObject({ ok: false });
  });

  test('checks a keyframe anchor against the stored keyframe', async () => {
    await seedLog();
    const keyframe = payloadOf(77, OBJECT_MAX_UNCOMPRESSED_BYTES + 5);
    await db.transaction((tx) => insertKeyframe(tx, { docId, epoch, uptoSeq: 4, bytes: keyframe }));
    const checker = new ArchiveSourceChecker(db, LINEAGE);
    await checker.expectPayload({ kind: 'keyframe', seq: 4 });

    for await (const object of buildPayloadFragments(
      db,
      LINEAGE,
      { kind: 'keyframe', seq: 4 },
      new BufferMeter(),
    )) {
      expect(await checker.check(object)).toEqual({ ok: true });
    }
    expect(checker.finish()).toEqual({ ok: true });
  });

  test('refuses a fragment for a payload it does not expect', async () => {
    await seedLog();
    await db.transaction((tx) =>
      insertKeyframe(tx, { docId, epoch, uptoSeq: 4, bytes: payloadOf(5, 100) }),
    );
    const checker = new ArchiveSourceChecker(db, LINEAGE);

    for await (const object of buildPayloadFragments(
      db,
      LINEAGE,
      { kind: 'keyframe', seq: 4 },
      new BufferMeter(),
    )) {
      expect(await checker.check(object)).toMatchObject({ ok: false });
    }
  });
});
