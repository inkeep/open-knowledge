import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import type { ArchiveStore } from '../archive/archive.ts';
import { sha256Hex } from '../archive/archive.ts';
import { MemoryArchive } from '../archive/memory-archive.test-helper.ts';
import { OBJECT_MAX_UNCOMPRESSED_BYTES, objectKey } from '../archive/object-codec.ts';
import { GOLDEN_STORED_HEX } from '../archive/object-golden.test-helper.ts';
import { UNATTRIBUTED } from '../db/writer-attribution.ts';
import { copyAnchor } from './archive-anchor.ts';
import { applyArchiveRead, planArchiveRead, readArchivedRows } from './archive-read.ts';
import { sealArchive } from './archive-seal.ts';
import { writeReplayedKeyframe } from './keyframes.ts';
import {
  appendEdit,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';

let fixture: SealFixture;
let doc: SealDoc;
let texts: string[];

beforeEach(async () => {
  fixture = await openSealFixture();
  doc = await createSealDoc(fixture, storedDocumentPath('read.md'));
  texts = [''];
});

afterEach(() => {
  doc.source.destroy();
  fixture.close();
});

function randomText(length: number, seed: number): string {
  let state = seed;
  let text = '';
  for (let index = 0; index < length; index++) {
    state = (state * 1103515245 + 12345) >>> 0;
    text += String.fromCharCode(97 + ((state >>> 24) % 26));
  }
  return text;
}

async function edit(change: (text: Y.Text) => void): Promise<void> {
  await appendEdit(fixture, doc, (source) => change(source.getText('source')));
  texts.push(doc.source.getText('source').toString());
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
    });
    if (run.outcome !== 'committed') return;
  }
}

async function anchorAt(seq: number): Promise<void> {
  await fixture.db.transaction((tx) => {
    writeReplayedKeyframe(tx, doc.docId, doc.epoch, seq);
    tx.query(
      `INSERT INTO doc_prune_attempts (doc_id, epoch, through_seq, starts, unfinished_starts, started_at)
       VALUES (?, ?, ?, 1, 1, ?)
       ON CONFLICT (doc_id, epoch) DO UPDATE SET through_seq = excluded.through_seq, started_at = excluded.started_at`,
      [doc.docId, doc.epoch, seq, seq],
    );
  });
  const copied = await copyAnchor({
    db: fixture.db,
    archive: fixture.archive,
    attempt: {
      brainId: fixture.brainId,
      docId: doc.docId,
      epoch: doc.epoch,
      archiveTimeline: 'timeline',
      seq,
      plannedAt: seq,
    },
    inFlight: 3,
  });
  if (!copied.ok) throw new Error(`anchor ${seq} was not copied: ${copied.outcome}`);
}

async function readVersion(seq: number, archive: ArchiveStore = fixture.archive) {
  const planned = await fixture.db.transaction((tx) =>
    planArchiveRead(tx, doc.docId, doc.epoch, seq),
  );
  if (!planned.ok) return { planned };
  const into = new Y.Doc();
  try {
    const applied = await applyArchiveRead(archive, planned.plan, into);
    return { planned, applied, text: into.getText('source').toString() };
  } finally {
    into.destroy();
  }
}

async function writeHistory(): Promise<void> {
  for (let round = 1; round <= 6; round++) {
    await edit((text) => text.insert(text.length, randomText(200, round)));
  }
  await edit((text) => text.insert(0, randomText(OBJECT_MAX_UNCOMPRESSED_BYTES + 1000, 99)));
  for (let round = 8; round <= 12; round++) {
    await edit((text) => {
      text.delete(0, Math.min(500, text.length));
      text.insert(text.length, randomText(300, round));
    });
  }
}

describe('reading archived versions', () => {
  test('every version reads back from empty or its nearest anchor, matching the text it had', async () => {
    await writeHistory();
    await sealAll();
    await anchorAt(4);
    await anchorAt(9);

    for (let seq = 1; seq <= 12; seq++) {
      const read = await readVersion(seq);
      expect(read.applied).toMatchObject({ ok: true });
      expect(read.text).toBe(texts[seq]);
    }
  });

  test('a read starts from the nearest anchor at or below the version', async () => {
    await writeHistory();
    await sealAll();
    await anchorAt(4);
    await anchorAt(9);

    const at = async (seq: number) => {
      const read = await readVersion(seq);
      return read.planned.ok ? read.planned.plan.anchorSeq : undefined;
    };
    expect([await at(3), await at(4), await at(8), await at(9), await at(12)]).toEqual([
      0, 4, 4, 9, 9,
    ]);
  });

  test('a version whose rows were never archived is a gap', async () => {
    await writeHistory();

    expect((await readVersion(3)).planned).toEqual({
      ok: false,
      reason: 'unreadable',
      cause: 'gap',
      firstMissingSeq: 1,
    });
  });

  test('a rows object sealed in format 1.0, before the writer fields, reads back with none', async () => {
    const stored = Uint8Array.from(Buffer.from(GOLDEN_STORED_HEX, 'hex'));
    const sha256 = await sha256Hex(stored);
    const key = objectKey({ project: 'proj-1', doc: 'doc-1' }, sha256);
    const archive = new MemoryArchive();
    expect(await archive.put(key, stored, {})).toEqual({ ok: true });

    const read = await readArchivedRows(
      archive,
      { docId: parseDocId('doc-1'), epoch: 'epoch-1' },
      {
        key,
        kind: 'rows',
        from: 1,
        through: 2,
        payloadType: null,
        fragmentIndex: null,
        fragmentOffset: null,
        payloadTotal: null,
        sha256,
      },
    );

    if (!read.ok) throw new Error(JSON.stringify(read));
    expect(
      read.rows.map(({ record, payload }) => [
        record.seq,
        record.session,
        record.attribution,
        [...(payload ?? [])],
      ]),
    ).toEqual([
      [1, 'session-1', UNATTRIBUTED, [1, 2, 3]],
      [2, 'session-2', UNATTRIBUTED, [4, 5]],
    ]);
  });

  test('an object whose bytes differ from the checksum recorded at upload is refused', async () => {
    await writeHistory();
    await sealAll();
    const tampering: ArchiveStore = {
      state: 'on',
      put: (...args) => fixture.archive.put(...args),
      head: (key) => fixture.archive.head(key),
      get: async (key, range) => {
        const got = await fixture.archive.get(key, range);
        if (!got.ok) return got;
        const bytes = got.bytes.slice();
        bytes[bytes.byteLength - 1] = (bytes[bytes.byteLength - 1] ?? 0) ^ 1;
        return { ...got, bytes };
      },
    };

    expect((await readVersion(3, tampering)).applied).toMatchObject({
      ok: false,
      reason: 'unreadable',
      cause: 'digest',
    });
  });

  test('an archive that cannot answer makes the read unavailable', async () => {
    await writeHistory();
    await sealAll();
    const down: ArchiveStore = {
      state: 'on',
      put: (...args) => fixture.archive.put(...args),
      head: (key) => fixture.archive.head(key),
      get: async () => ({ ok: false, reason: 'unavailable' }),
    };

    expect((await readVersion(3, down)).applied).toMatchObject({
      ok: false,
      reason: 'unavailable',
    });
  });

  test('a read keeps at most three requests in flight', async () => {
    await writeHistory();
    await sealAll();
    await anchorAt(4);
    let inFlight = 0;
    let most = 0;
    const counting: ArchiveStore = {
      state: 'on',
      put: (...args) => fixture.archive.put(...args),
      head: (key) => fixture.archive.head(key),
      get: async (key, range) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        const got = await fixture.archive.get(key, range);
        inFlight -= 1;
        return got;
      },
    };

    expect((await readVersion(8, counting)).text).toBe(texts[8]);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(3);
  });
});
