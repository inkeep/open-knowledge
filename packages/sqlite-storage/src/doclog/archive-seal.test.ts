import { createHash } from 'node:crypto';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { ArchiveStore } from '../archive/archive.ts';
import { FaultInjectingArchive } from '../archive/fault-injecting-archive.ts';
import { MemoryArchive } from '../archive/memory-archive.test-helper.ts';
import {
  encodeObject,
  OBJECT_KEY_PREFIX,
  OBJECT_MAX_UNCOMPRESSED_BYTES,
} from '../archive/object-codec.ts';
import { PAYLOAD_CHUNK_BYTES } from '../db/storage-limits.ts';
import { appendLogUpdate } from './append.ts';
import {
  type ArchiveSealOptions,
  type ArchiveSealRun,
  DEFAULT_ARCHIVE_SEAL_SETTINGS,
  sealArchive,
} from './archive-seal.ts';
import { type ObjectEncoder, sqliteArchiveSource } from './archive-writer.ts';
import { BufferMeter } from './payload-slices.ts';
import {
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';

const MIB = 1024 * 1024;

let fixture: SealFixture;
let doc: SealDoc;

beforeEach(async () => {
  fixture = await openSealFixture();
  doc = await createSealDoc(fixture, storedDocumentPath('large.md'));
});

afterEach(() => {
  doc.source.destroy();
  fixture.close();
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

async function appendRows(sizes: readonly number[]): Promise<void> {
  const head = await logState();
  await fixture.db.transaction((tx) => {
    for (const [index, size] of sizes.entries()) {
      appendLogUpdate(tx, {
        docId: doc.docId,
        epoch: doc.epoch,
        bytes: payloadOf(head.headSeq + index + 1, size),
        principal: 'person',
        session: 'session-1',
        brainId: fixture.brainId,
        actorTimestamp: 1_000 + index,
        summary: null,
      });
    }
  });
}

async function logState() {
  const row = (
    await fixture.db.query<{
      head_seq: number;
      archived_through: number;
      block_cause: string | null;
    }>(
      'SELECT head_seq, archived_through, block_cause FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
      [doc.docId, doc.epoch],
    )
  ).rows[0];
  return {
    headSeq: Number(row?.head_seq ?? 0),
    archivedThrough: Number(row?.archived_through ?? 0),
    block: row?.block_cause ?? null,
  };
}

async function receipts(committed: boolean) {
  return (
    await fixture.db.query<{
      object_key: string;
      kind: string;
      from_seq: number;
      through_seq: number;
    }>(
      `SELECT object_key, kind, from_seq, through_seq FROM doc_archive_objects
        WHERE doc_id = ? AND committed_at IS ${committed ? 'NOT ' : ''}NULL ORDER BY kind DESC, from_seq, fragment_index`,
      [doc.docId],
    )
  ).rows;
}

function storedBlock(chunk: Uint8Array, last: boolean): Uint8Array {
  const block = new Uint8Array(5 + chunk.byteLength);
  block[0] = last ? 1 : 0;
  new DataView(block.buffer).setUint16(1, chunk.byteLength, true);
  new DataView(block.buffer).setUint16(3, ~chunk.byteLength & 0xffff, true);
  block.set(chunk, 5);
  return block;
}

const encodedAsStoredBlocks: ObjectEncoder = async (identity, body) => {
  const encoded = await encodeObject(identity, body);
  const headerBytes = new DataView(encoded.bytes.buffer, encoded.bytes.byteOffset).getUint32(
    8,
    true,
  );
  const prefix = encoded.bytes.subarray(0, 12 + headerBytes);
  const half = Math.ceil(body.byteLength / 2);
  const first = storedBlock(body.subarray(0, half), false);
  const second = storedBlock(body.subarray(half), true);
  const bytes = new Uint8Array(prefix.byteLength + first.byteLength + second.byteLength);
  bytes.set(prefix);
  bytes.set(first, prefix.byteLength);
  bytes.set(second, prefix.byteLength + first.byteLength);
  return { ...encoded, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
};

function seal(overrides: Partial<ArchiveSealOptions> = {}): Promise<ArchiveSealRun> {
  return sealArchive({
    db: fixture.db,
    archive: fixture.archive,
    leaseKey: fixture.brainId,
    docId: doc.docId,
    epoch: doc.epoch,
    now: () => 50_000,
    ...overrides,
  });
}

describe('the seal', () => {
  test('archives a document whose stored state is over 8 MiB, with no state limit', async () => {
    await appendRows([4 * MIB, 4 * MIB, 4 * MIB, 100]);

    const run = await seal();

    expect(run).toMatchObject({ outcome: 'committed', attempt: { from: 1, through: 4 } });
    expect(await logState()).toMatchObject({ archivedThrough: 4, block: null });
    expect(fixture.archive.keys().every((key) => key.startsWith(OBJECT_KEY_PREFIX))).toBe(true);
    expect(await receipts(true)).toHaveLength(fixture.archive.keys().length);
    expect(fixture.eventsNamed('doclog.seal')).toEqual([
      expect.objectContaining({ outcome: 'committed', objects: fixture.archive.keys().length }),
    ]);
  });

  test('archives a long history across several passes', async () => {
    await appendRows(Array.from({ length: 10 }, () => 5 * MIB));

    const first = await seal();
    const afterFirst = await logState();
    const second = await seal();
    const third = await seal();

    expect(first.outcome).toBe('committed');
    expect(afterFirst.archivedThrough).toBeGreaterThan(0);
    expect(afterFirst.archivedThrough).toBeLessThan(10);
    expect([second.outcome, third.outcome]).toContain('committed');
    expect((await logState()).archivedThrough).toBe(10);
  });

  test('an object already stored at its content key is adopted', async () => {
    await appendRows([100, 200]);
    const first = new MemoryArchive();
    await seal({ archive: first });
    const [key] = first.keys();
    const stored = key === undefined ? undefined : await first.get(key);
    if (key === undefined || stored === undefined || !stored.ok) throw new Error('no object');
    await fixture.db.query(
      'UPDATE doc_log_state SET archived_through = 0 WHERE doc_id = ? AND epoch = ?',
      [doc.docId, doc.epoch],
    );
    await fixture.db.query('DELETE FROM doc_archive_objects');
    await fixture.archive.put(key, stored.bytes, {}, { sha256: stored.sha256 ?? undefined });

    const run = await seal();

    expect(run).toMatchObject({ outcome: 'committed', totals: { adopted: 1 } });
  });

  test('a put that lands after reporting a timeout is adopted, not assumed stopped', async () => {
    await appendRows([100]);
    const archive = new FaultInjectingArchive(fixture.archive);
    archive.landNextPutThenTimeOut();

    const run = await seal({ archive });

    expect(run).toMatchObject({ outcome: 'committed', totals: { adopted: 1 } });
    expect(await logState()).toMatchObject({ archivedThrough: 1 });
  });

  test('an unreachable archive backs off, commits nothing and leaves staged receipts invisible', async () => {
    await appendRows([100, OBJECT_MAX_UNCOMPRESSED_BYTES + 10]);
    const archive = new FaultInjectingArchive(fixture.archive);
    const failing: ArchiveStore = {
      state: 'on',
      put: async (key, bytes, metadata, options) =>
        key === fixture.archive.keys()[0] || fixture.archive.keys().length > 0
          ? { ok: false, reason: 'unavailable' }
          : archive.put(key, bytes, metadata, options),
      head: (key) => archive.head(key),
      get: (key, range) => archive.get(key, range),
    };

    const run = await seal({ archive: failing });

    expect(run).toEqual({ outcome: 'backoff' });
    expect(await logState()).toMatchObject({ archivedThrough: 0, block: null });
    expect(await receipts(true)).toEqual([]);
    expect(await receipts(false)).toHaveLength(1);
  });

  test('a retry that cannot add up the receipts a crashed seal left is refused as incomplete, and the next seal starts the attempt again and commits', async () => {
    await appendRows([1000]);

    const crashed = await seal({
      onStep: (step) => {
        if (step === 'uploaded') throw new Error('process died before commit');
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(crashed).toEqual(new Error('process died before commit'));

    const retried = await seal({ deps: { encode: encodedAsStoredBlocks } });

    expect(retried).toEqual({
      outcome: 'incomplete',
      shortfall: { check: 'staged-rows', expected: 1, staged: 2 },
    });
    expect(await logState()).toMatchObject({ archivedThrough: 0, block: null });
    expect(fixture.eventsNamed('doclog.seal').at(-1)).toMatchObject({
      outcome: 'incomplete',
      failedCheck: 'staged-rows',
      expected: 1,
      staged: 2,
    });

    const next = await seal();

    expect(next).toMatchObject({ outcome: 'committed', attempt: { from: 1, through: 1 } });
    expect(await logState()).toMatchObject({ archivedThrough: 1, block: null });
    expect(await receipts(false)).toEqual([]);
  });

  test('a seal whose lease moved before commit is fenced out', async () => {
    await appendRows([100]);

    const run = await seal({
      onStep: async (step) => {
        if (step !== 'uploaded') return;
        await fixture.db.query(
          'INSERT INTO leases (lease_key, holder_id, fence_token, acquired_at, expires_at) VALUES (?, ?, 7, 0, 1)',
          [fixture.brainId, 'other-holder'],
        );
      },
    });

    expect(run).toEqual({ outcome: 'fence-rejected' });
    expect(await logState()).toMatchObject({ archivedThrough: 0 });
    expect(await receipts(true)).toEqual([]);
  });

  test.each([
    {
      change: 'the document is deleted',
      sql: 'UPDATE docs SET deleted_at = 1 WHERE doc_id = ?',
      outcome: 'deleted-during-seal',
    },
    {
      change: 'the epoch moves',
      sql: "UPDATE docs SET current_epoch = 'moved' WHERE doc_id = ?",
      outcome: 'fence-rejected',
    },
  ] as const)('a seal during whose upload $change commits nothing', async ({ sql, outcome }) => {
    await appendRows([100]);

    const run = await seal({
      onStep: async (step) => {
        if (step === 'uploaded') await fixture.db.query(sql, [doc.docId]);
      },
    });

    expect(run).toEqual({ outcome });
    expect(await logState()).toMatchObject({ archivedThrough: 0 });
    expect(await receipts(true)).toEqual([]);
  });

  test('an object that fails its source check blocks the document verify-failed and is never uploaded', async () => {
    await appendRows([3 * PAYLOAD_CHUNK_BYTES]);
    const real = sqliteArchiveSource(fixture.db);

    const run = await seal({
      deps: {
        source: {
          readSlice: (lineage, payload, index) =>
            real.readSlice(lineage, payload, index === 0 ? 1 : index === 1 ? 0 : index),
        },
      },
    });

    expect(run).toMatchObject({ outcome: 'verify-failed' });
    expect(await logState()).toMatchObject({ archivedThrough: 0, block: 'verify-failed' });
    expect(fixture.archive.keys()).toEqual([]);
    expect(fixture.eventsNamed('doclog.blocked')).toEqual([
      expect.objectContaining({ cause: 'verify-failed' }),
    ]);
  });

  test('a damaged compressed object blocks the document verify-failed and is never uploaded', async () => {
    await appendRows([1000]);

    const run = await seal({
      deps: {
        encode: async (identity, body) => {
          const encoded = await encodeObject(identity, body);
          const bytes = encoded.bytes.slice();
          bytes[bytes.byteLength - 5] = (bytes[bytes.byteLength - 5] ?? 0) ^ 0x55;
          return { ...encoded, bytes };
        },
      },
    });

    expect(run).toMatchObject({ outcome: 'verify-failed' });
    expect(fixture.archive.keys()).toEqual([]);
  });

  test('buffers stay within three objects in flight plus one source slice', async () => {
    await appendRows([2 * OBJECT_MAX_UNCOMPRESSED_BYTES + 5, 6 * MIB, 6 * MIB, 6 * MIB]);
    const meter = new BufferMeter();

    await seal({
      meter,
      settings: { ...DEFAULT_ARCHIVE_SEAL_SETTINGS, maxAttemptBytes: 64 * MIB },
    });

    expect((await logState()).archivedThrough).toBe(4);
    expect(meter.peak).toBeLessThanOrEqual(
      3 * (2 * OBJECT_MAX_UNCOMPRESSED_BYTES) + PAYLOAD_CHUNK_BYTES,
    );
    expect(meter.live).toBe(0);
  });

  test('a source read that throws mid-seal waits for every started upload to land', async () => {
    await appendRows([6 * MIB, 6 * MIB, 6 * MIB, 6 * MIB]);
    const real = sqliteArchiveSource(fixture.db);
    const checkThrew = Promise.withResolvers<void>();
    const reads = new Map<string, number>();
    let started = 0;
    let landed = 0;
    const held: ArchiveStore = {
      state: 'on',
      put: async (key, bytes, metadata, options) => {
        started += 1;
        await checkThrew.promise;
        await new Promise((resolve) => setTimeout(resolve, 20));
        const result = await fixture.archive.put(key, bytes, metadata, options);
        landed += 1;
        return result;
      },
      head: (key) => fixture.archive.head(key),
      get: (key, range) => fixture.archive.get(key, range),
    };

    const failure = await seal({
      archive: held,
      settings: { ...DEFAULT_ARCHIVE_SEAL_SETTINGS, maxAttemptBytes: 64 * MIB },
      deps: {
        source: {
          readSlice: async (lineage, payload, index) => {
            const read = `${payload.kind}:${payload.seq}:${index}`;
            const count = (reads.get(read) ?? 0) + 1;
            reads.set(read, count);
            if (payload.seq === 3 && index === 0 && count === 1) {
              checkThrew.resolve();
              throw new Error('source read failed');
            }
            return real.readSlice(lineage, payload, index);
          },
        },
      },
    }).then(
      () => undefined,
      (error: unknown) => ({ error, started, landed }),
    );

    expect(failure).toMatchObject({ error: new Error('source read failed') });
    expect(failure?.started).toBeGreaterThan(0);
    expect(failure?.landed).toBe(failure?.started);
  });

  test('keeps at most three uploads in flight', async () => {
    await appendRows([6 * MIB, 6 * MIB, 6 * MIB, 6 * MIB, 6 * MIB]);
    let inFlight = 0;
    let most = 0;
    const firstThree = Promise.withResolvers<void>();
    const fallback = setTimeout(firstThree.resolve, 5_000);
    const counting: ArchiveStore = {
      state: 'on',
      put: async (key, bytes, metadata, options) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        if (inFlight === 3) firstThree.resolve();
        await firstThree.promise;
        inFlight -= 1;
        return fixture.archive.put(key, bytes, metadata, options);
      },
      head: (key) => fixture.archive.head(key),
      get: (key, range) => fixture.archive.get(key, range),
    };

    await seal({
      archive: counting,
      settings: { ...DEFAULT_ARCHIVE_SEAL_SETTINGS, maxAttemptBytes: 64 * MIB },
    });

    clearTimeout(fallback);
    expect(most).toBe(3);
  });
});
