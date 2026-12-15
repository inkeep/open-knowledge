import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { sha256Hex } from '../archive/archive.ts';
import { FaultInjectingArchive } from '../archive/fault-injecting-archive.ts';
import {
  decodeObject,
  encodeObject,
  OBJECT_FORMAT_MINOR,
  OBJECT_MAX_UNCOMPRESSED_BYTES,
} from '../archive/object-codec.ts';
import { PAYLOAD_CHUNK_BYTES } from '../db/storage-limits.ts';
import { insertKeyframe } from '../persistence/payloads.ts';
import { appendLogUpdate } from './append.ts';
import { type AnchorAttempt, copyAnchor, hasCommittedAnchor } from './archive-anchor.ts';
import { type ObjectEncoder, sqliteArchiveSource } from './archive-writer.ts';
import {
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';

let fixture: SealFixture;
let doc: SealDoc;
let attempt: AnchorAttempt;

function payloadOf(seed: number, size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  let state = seed * 2654435761;
  for (let index = 0; index < size; index++) {
    state = (state * 1103515245 + 12345) >>> 0;
    bytes[index] = state >>> 24;
  }
  return bytes;
}

const KEYFRAME = payloadOf(9, OBJECT_MAX_UNCOMPRESSED_BYTES + 3 * PAYLOAD_CHUNK_BYTES + 1);

beforeEach(async () => {
  fixture = await openSealFixture();
  doc = await createSealDoc(fixture, storedDocumentPath('anchored.md'));
  await fixture.db.transaction((tx) => {
    for (let seq = 1; seq <= 3; seq++) {
      appendLogUpdate(tx, {
        docId: doc.docId,
        epoch: doc.epoch,
        bytes: payloadOf(seq, 10),
        principal: 'person',
        session: 'session',
        brainId: fixture.brainId,
        actorTimestamp: seq,
        summary: null,
      });
    }
    insertKeyframe(tx, { docId: doc.docId, epoch: doc.epoch, uptoSeq: 3, bytes: KEYFRAME });
    tx.query(
      'INSERT INTO doc_prune_attempts (doc_id, epoch, through_seq, starts, unfinished_starts, started_at) VALUES (?, ?, 3, 1, 1, 77)',
      [doc.docId, doc.epoch],
    );
  });
  attempt = {
    brainId: fixture.brainId,
    docId: doc.docId,
    epoch: doc.epoch,
    archiveTimeline: 'timeline-1',
    seq: 3,
    plannedAt: 77,
  };
});

afterEach(() => {
  doc.source.destroy();
  fixture.close();
});

function anchored(): Promise<boolean> {
  return fixture.db.transaction((tx) => hasCommittedAnchor(tx, doc.docId, doc.epoch, 3));
}

describe('copying a cut keyframe as an anchor', () => {
  test('stores the keyframe as fragments that reassemble to its bytes, and commits them', async () => {
    const copied = await copyAnchor({
      db: fixture.db,
      archive: fixture.archive,
      attempt,
      inFlight: 3,
    });

    expect(copied).toEqual({ ok: true, objects: 2, adopted: 0 });
    expect(await anchored()).toBe(true);
    const bodies: Uint8Array[] = [];
    for (const key of fixture.archive.keys()) {
      const stored = await fixture.archive.get(key);
      if (!stored.ok) throw new Error(`missing ${key}`);
      const decoded = await decodeObject(stored.bytes);
      if (decoded.header.kind !== 'fragment') throw new Error('not a fragment');
      bodies[decoded.header.index] = decoded.body;
    }
    expect(Buffer.concat(bodies).equals(Buffer.from(KEYFRAME))).toBe(true);
  });

  test('a retry after an unreachable archive adopts what already landed and commits once', async () => {
    const archive = new FaultInjectingArchive(fixture.archive);
    let puts = 0;
    const flaky = {
      ...archive,
      state: 'on' as const,
      put: async (...args: Parameters<typeof archive.put>) => {
        puts += 1;
        return puts === 2
          ? { ok: false as const, reason: 'unavailable' as const }
          : archive.put(...args);
      },
      head: (key: string) => archive.head(key),
      get: (key: string) => archive.get(key),
    };

    expect(await copyAnchor({ db: fixture.db, archive: flaky, attempt, inFlight: 1 })).toEqual({
      ok: false,
      outcome: 'backoff',
    });
    expect(await anchored()).toBe(false);

    expect(
      await copyAnchor({ db: fixture.db, archive: fixture.archive, attempt, inFlight: 3 }),
    ).toEqual({
      ok: true,
      objects: 2,
      adopted: 1,
    });
    expect(await anchored()).toBe(true);
  });

  test('an anchor left half-staged by an interrupted attempt commits under the attempt that copies it next', async () => {
    let puts = 0;
    const flaky = {
      state: 'on' as const,
      put: async (...args: Parameters<typeof fixture.archive.put>) => {
        puts += 1;
        return puts === 2
          ? { ok: false as const, reason: 'unavailable' as const }
          : fixture.archive.put(...args);
      },
      head: async (key: string) =>
        puts === 2
          ? { ok: false as const, reason: 'unavailable' as const }
          : fixture.archive.head(key),
      get: (key: string) => fixture.archive.get(key),
    };
    expect(await copyAnchor({ db: fixture.db, archive: flaky, attempt, inFlight: 1 })).toEqual({
      ok: false,
      outcome: 'backoff',
    });
    await fixture.db.query(
      'UPDATE doc_prune_attempts SET started_at = 99 WHERE doc_id = ? AND epoch = ?',
      [doc.docId, doc.epoch],
    );

    expect(
      await copyAnchor({
        db: fixture.db,
        archive: fixture.archive,
        attempt: { ...attempt, plannedAt: 99 },
        inFlight: 3,
      }),
    ).toMatchObject({ ok: true, objects: 2 });
    expect(await anchored()).toBe(true);
  });

  test('a retry whose fragments encode to other keys than an interrupted copy staged commits only its own', async () => {
    let puts = 0;
    const interrupted = {
      state: 'on' as const,
      put: async (...args: Parameters<typeof fixture.archive.put>) => {
        puts += 1;
        return puts === 2
          ? { ok: false as const, reason: 'unavailable' as const }
          : fixture.archive.put(...args);
      },
      head: async (key: string) =>
        puts === 2
          ? { ok: false as const, reason: 'unavailable' as const }
          : fixture.archive.head(key),
      get: (key: string) => fixture.archive.get(key),
    };
    const earlierFormat: ObjectEncoder = async (identity, body) => {
      const encoded = await encodeObject(identity, body);
      const bytes = encoded.bytes.slice();
      new DataView(bytes.buffer).setUint16(6, OBJECT_FORMAT_MINOR + 1, true);
      return { ...encoded, bytes, sha256: await sha256Hex(bytes) };
    };
    expect(
      await copyAnchor({
        db: fixture.db,
        archive: interrupted,
        attempt,
        inFlight: 1,
        deps: { encode: earlierFormat },
      }),
    ).toEqual({ ok: false, outcome: 'backoff' });

    expect(
      await copyAnchor({ db: fixture.db, archive: fixture.archive, attempt, inFlight: 3 }),
    ).toMatchObject({ ok: true, objects: 2 });
    expect(await anchored()).toBe(true);
  });

  test('an anchor whose copy differs from the stored keyframe is never uploaded or committed', async () => {
    const real = sqliteArchiveSource(fixture.db);

    const copied = await copyAnchor({
      db: fixture.db,
      archive: fixture.archive,
      attempt,
      inFlight: 3,
      deps: {
        source: {
          readSlice: (lineage, payload, index) =>
            real.readSlice(lineage, payload, index === 1 ? 2 : index === 2 ? 1 : index),
        },
      },
    });

    expect(copied).toMatchObject({ ok: false, outcome: 'verify-failed' });
    expect(fixture.archive.keys()).toEqual([]);
    expect(await anchored()).toBe(false);
  });

  test('an anchor whose prune attempt was re-planned is not committed', async () => {
    const copied = await copyAnchor({
      db: fixture.db,
      archive: fixture.archive,
      attempt: { ...attempt, plannedAt: 76 },
      inFlight: 3,
    });

    expect(copied).toEqual({ ok: false, outcome: 'stale' });
    expect(await anchored()).toBe(false);
  });
});
