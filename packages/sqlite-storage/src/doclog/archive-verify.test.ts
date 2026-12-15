import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { ArchiveHeadResult, ArchiveStore } from '../archive/archive.ts';
import { OBJECT_MAX_UNCOMPRESSED_BYTES } from '../archive/object-codec.ts';
import { insertKeyframe } from '../persistence/payloads.ts';
import { appendLogUpdate } from './append.ts';
import { copyAnchor } from './archive-anchor.ts';
import { DEFAULT_ARCHIVE_SEAL_SETTINGS, sealArchive } from './archive-seal.ts';
import { verifyCoverage } from './archive-verify.ts';
import {
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';

const MIB = 1024 * 1024;

let fixture: SealFixture;
let doc: SealDoc;
let heads: string[];
let headAnswer: (key: string, real: ArchiveHeadResult) => ArchiveHeadResult;
let counting: ArchiveStore;

function payloadOf(seed: number, size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  let state = seed * 2654435761;
  for (let index = 0; index < size; index++) {
    state = (state * 1103515245 + 12345) >>> 0;
    bytes[index] = state >>> 24;
  }
  return bytes;
}

beforeEach(async () => {
  fixture = await openSealFixture();
  doc = await createSealDoc(fixture, storedDocumentPath('verified.md'));
  heads = [];
  headAnswer = (_key, real) => real;
  counting = {
    state: 'on',
    put: (...args) => fixture.archive.put(...args),
    get: (...args) => fixture.archive.get(...args),
    head: async (key) => {
      heads.push(key);
      return headAnswer(key, await fixture.archive.head(key));
    },
  };
});

afterEach(() => {
  doc.source.destroy();
  fixture.close();
});

async function appendRows(sizes: readonly number[]): Promise<void> {
  await fixture.db.transaction((tx) => {
    for (const size of sizes) {
      appendLogUpdate(tx, {
        docId: doc.docId,
        epoch: doc.epoch,
        bytes: payloadOf(size, size),
        principal: 'person',
        session: 'session',
        brainId: fixture.brainId,
        actorTimestamp: 1,
        summary: null,
      });
    }
  });
}

async function sealAll(): Promise<void> {
  for (;;) {
    const run = await sealArchive({
      db: fixture.db,
      archive: fixture.archive,
      leaseKey: fixture.brainId,
      docId: doc.docId,
      epoch: doc.epoch,
      now: () => 1,
      settings: { ...DEFAULT_ARCHIVE_SEAL_SETTINGS, maxAttemptBytes: 6 * MIB },
    });
    if (run.outcome !== 'committed') return;
  }
}

function verify(through: number, anchorSeq?: number) {
  return verifyCoverage(fixture.db, counting, {
    docId: doc.docId,
    epoch: doc.epoch,
    through,
    ...(anchorSeq === undefined ? {} : { anchorSeq }),
  });
}

async function watermark(): Promise<number> {
  const row = (
    await fixture.db.query<{ verified_through: number }>(
      'SELECT verified_through FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
      [doc.docId, doc.epoch],
    )
  ).rows[0];
  return Number(row?.verified_through);
}

describe('verifying archived coverage before a prune', () => {
  test('HEADs each covering object once and advances one watermark', async () => {
    await appendRows([5 * MIB, 5 * MIB, OBJECT_MAX_UNCOMPRESSED_BYTES + 100, 10]);
    await sealAll();
    const objects = fixture.archive.keys().length;

    expect(await verify(4)).toEqual({ ok: true, verifiedThrough: 4, heads: objects });
    expect(new Set(heads).size).toBe(objects);
    expect(await watermark()).toBe(4);
    expect(await verify(4)).toEqual({ ok: true, verifiedThrough: 4, heads: 0 });
  });

  test('a later check resumes after the watermark without re-checking an object', async () => {
    await appendRows([5 * MIB, 5 * MIB, 5 * MIB]);
    await sealAll();

    const first = await verify(1);
    const second = await verify(3);

    expect(first).toMatchObject({ ok: true, verifiedThrough: 1, heads: 1 });
    expect(second).toMatchObject({ ok: true, verifiedThrough: 3, heads: 2 });
    expect(new Set(heads).size).toBe(heads.length);
  });

  test('a missing object stops the check where it is, and nothing past it counts as verified', async () => {
    await appendRows([5 * MIB, 5 * MIB, 5 * MIB]);
    await sealAll();
    let checks = 0;
    headAnswer = (_key, real) => {
      checks += 1;
      return checks === 2 ? { ok: false, reason: 'not-found' } : real;
    };

    expect(await verify(3)).toMatchObject({ ok: false, outcome: 'missing' });
    expect(await watermark()).toBe(1);
  });

  test('an object whose checksum differs from its receipt is a mismatch', async () => {
    await appendRows([10, 20]);
    await sealAll();
    headAnswer = (_key, real) => (real.ok ? { ...real, sha256: '0'.repeat(64) } : real);

    expect(await verify(2)).toMatchObject({ ok: false, outcome: 'mismatch' });
    expect(await watermark()).toBe(0);
  });

  test('an unreachable archive stops the check, and the retry picks up where it stopped', async () => {
    await appendRows([5 * MIB, 5 * MIB, 5 * MIB]);
    await sealAll();
    let checks = 0;
    headAnswer = (_key, real) => {
      checks += 1;
      return checks === 2 ? { ok: false, reason: 'unavailable' } : real;
    };

    expect(await verify(3)).toMatchObject({ ok: false, outcome: 'unavailable' });
    expect(await verify(3)).toMatchObject({ ok: true, verifiedThrough: 3, heads: 2 });
  });

  test('rows a seal has not committed cannot be verified', async () => {
    await appendRows([10, 20]);
    await sealAll();
    await appendRows([30]);

    expect(await verify(3)).toMatchObject({ ok: false, outcome: 'missing' });
  });

  test("the cut keyframe's anchor fragments are checked once", async () => {
    await appendRows([10, 20]);
    await sealAll();
    await fixture.db.transaction((tx) => {
      insertKeyframe(tx, {
        docId: doc.docId,
        epoch: doc.epoch,
        uptoSeq: 2,
        bytes: payloadOf(3, OBJECT_MAX_UNCOMPRESSED_BYTES + 1),
      });
      tx.query(
        'INSERT INTO doc_prune_attempts (doc_id, epoch, through_seq, starts, unfinished_starts, started_at) VALUES (?, ?, 2, 1, 1, 5)',
        [doc.docId, doc.epoch],
      );
    });
    await copyAnchor({
      db: fixture.db,
      archive: fixture.archive,
      attempt: {
        brainId: fixture.brainId,
        docId: doc.docId,
        epoch: doc.epoch,
        archiveTimeline: 'timeline',
        seq: 2,
        plannedAt: 5,
      },
      inFlight: 3,
    });

    expect(await verify(2, 2)).toEqual({ ok: true, verifiedThrough: 2, heads: 3 });
    expect(await verify(2, 2)).toEqual({ ok: true, verifiedThrough: 2, heads: 0 });
  });
});
