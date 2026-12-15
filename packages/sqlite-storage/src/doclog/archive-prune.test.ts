import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { ArchiveHeadResult, ArchiveStore } from '../archive/archive.ts';
import { readBrainCopyLogPage } from '../brain-copy/source.ts';
import {
  attributionColumnsOf,
  stampedAttribution,
  stampedColumns,
  stampWriterAttribution,
} from '../db/writer-attribution.test-helper.ts';
import { type WriterAttributionRow, writerAttributionOf } from '../db/writer-attribution.ts';
import { insertKeyframe } from '../persistence/payloads.ts';
import { appendLogUpdate } from './append.ts';
import { type ArchivePruneOptions, type ArchivePruneRun, pruneArchive } from './archive-prune.ts';
import { DEFAULT_ARCHIVE_PRUNE_SETTINGS } from './archive-prune-settings.ts';
import { sealArchive } from './archive-seal.ts';
import { DEFAULT_HISTORY_WINDOW } from './history-window.ts';
import {
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';

const KIB = 1024;
const ROW = 64 * KIB;

let fixture: SealFixture;
let doc: SealDoc;
let headAnswer: (key: string, real: ArchiveHeadResult) => ArchiveHeadResult;
let archive: ArchiveStore;

beforeEach(async () => {
  fixture = await openSealFixture();
  doc = await createSealDoc(fixture, 'pruned');
  headAnswer = (_key, real) => real;
  archive = {
    state: 'on',
    put: (...args) => fixture.archive.put(...args),
    get: (...args) => fixture.archive.get(...args),
    head: async (key) => headAnswer(key, await fixture.archive.head(key)),
  };
});

afterEach(() => {
  doc.source.destroy();
  fixture.close();
});

async function appendRows(
  count: number,
  keyframesAt: readonly number[],
  rowBytes = ROW,
): Promise<void> {
  const head = Number(
    (
      await fixture.db.query<{ head_seq: number }>(
        'SELECT head_seq FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
        [doc.docId, doc.epoch],
      )
    ).rows[0]?.head_seq ?? 0,
  );
  await fixture.db.transaction((tx) => {
    for (let seq = head + 1; seq <= head + count; seq++) {
      appendLogUpdate(tx, {
        docId: doc.docId,
        epoch: doc.epoch,
        bytes: new Uint8Array(rowBytes).fill(seq % 251),
        principal: 'person',
        session: `session-${seq}`,
        brainId: fixture.brainId,
        actorTimestamp: 1_000 + seq,
        summary: null,
      });
      if (keyframesAt.includes(seq)) {
        insertKeyframe(tx, {
          docId: doc.docId,
          epoch: doc.epoch,
          uptoSeq: seq,
          bytes: new Uint8Array(2 * KIB).fill(seq),
        });
      }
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
    });
    if (run.outcome !== 'committed') return;
  }
}

function prune(overrides: Partial<ArchivePruneOptions> = {}): Promise<ArchivePruneRun> {
  return pruneArchive({
    db: fixture.db,
    archive,
    leaseKey: fixture.brainId,
    docId: doc.docId,
    epoch: doc.epoch,
    now: () => 5_000,
    ...overrides,
  });
}

async function local() {
  const state = (
    await fixture.db.query<{
      truncated_through: number;
      live_bytes: number;
      prune_parked: string | null;
      block_cause: string | null;
      truncated_session: string | null;
    }>(
      'SELECT truncated_through, live_bytes, prune_parked, block_cause, truncated_session FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
      [doc.docId, doc.epoch],
    )
  ).rows[0];
  const rows = (
    await fixture.db.query<{ n: number; first: number | null }>(
      'SELECT COUNT(*) AS n, MIN(seq) AS first FROM doc_updates WHERE doc_id = ?',
      [doc.docId],
    )
  ).rows[0];
  const keyframes = (
    await fixture.db.query<{ upto_seq: number }>(
      'SELECT upto_seq FROM doc_keyframes WHERE doc_id = ? ORDER BY upto_seq',
      [doc.docId],
    )
  ).rows.map((row) => Number(row.upto_seq));
  return {
    truncatedThrough: Number(state?.truncated_through),
    liveBytes: Number(state?.live_bytes),
    parked: state?.prune_parked ?? null,
    block: state?.block_cause ?? null,
    truncatedSession: state?.truncated_session ?? null,
    rows: Number(rows?.n),
    firstRow: rows?.first === null ? null : Number(rows?.first),
    keyframes,
  };
}

describe('the prune', () => {
  test('cuts at the newest block keyframe within one block of the last cut that leaves T bytes after it', async () => {
    await appendRows(40, [8, 16, 24, 32]);
    await sealAll();

    const first = await prune();

    expect(first).toMatchObject({
      outcome: 'truncated',
      attempt: { cut: 8 },
      rows: 8,
      bytes: 8 * ROW,
    });
    expect(await local()).toMatchObject({
      truncatedThrough: 8,
      rows: 32,
      firstRow: 9,
      keyframes: [8, 16, 24, 32],
      truncatedSession: 'session-8',
    });

    const second = await prune();
    expect(second).toMatchObject({ outcome: 'truncated', attempt: { cut: 16 }, keyframes: 1 });
    expect(await local()).toMatchObject({ truncatedThrough: 16, keyframes: [16, 24, 32] });

    expect(await prune()).toEqual({ outcome: 'idle', reason: 'nothing-prunable' });
  });

  test('a cut keeps the five writer fields in its boundary snapshot and in the archived rows a copy reads back', async () => {
    await appendRows(40, [8, 16, 24, 32]);
    await fixture.db.transaction((tx) => stampWriterAttribution(tx, 'doc_updates', 'seq'));
    await sealAll();

    expect(await prune()).toMatchObject({ outcome: 'truncated', attempt: { cut: 8 } });

    const [boundary] = (
      await fixture.db.query<WriterAttributionRow>(
        `SELECT truncated_principal_id AS principal_id, truncated_actor_client_id AS actor_client_id,
                truncated_actor_connection_type AS actor_connection_type,
                truncated_actor_session_id AS actor_session_id,
                truncated_actor_session_name AS actor_session_name
           FROM doc_log_state WHERE doc_id = ? AND epoch = ?`,
        [doc.docId, doc.epoch],
      )
    ).rows;
    if (boundary === undefined) throw new Error('no log state');
    expect(writerAttributionOf(boundary)).toEqual(stampedAttribution(8));
    const page = await readBrainCopyLogPage(fixture.db, fixture.archive, {
      docId: doc.docId,
      epoch: doc.epoch,
      fromSeq: 1,
      maxBytes: 64 * ROW,
    });
    expect(page.rows.map((row) => [row.seq, attributionColumnsOf(row)])).toEqual(
      Array.from({ length: 8 }, (_, index) => [index + 1, stampedColumns(index + 1)]),
    );
  });

  test('a truncated prune reports the objects it checked and the verification watermark, which covers whole objects past the cut', async () => {
    await appendRows(40, [8, 16, 24, 32]);
    await sealAll();

    await prune();

    expect(fixture.eventsNamed('doclog.prune')).toEqual([
      expect.objectContaining({
        outcome: 'truncated',
        through: 8,
        heads: expect.any(Number),
        verifiedThrough: 40,
      }),
    ]);
    expect(fixture.eventsNamed('doclog.prune')[0]?.heads).toBeGreaterThan(0);
  });

  test('a document within 1.5 T of local history is not pruned', async () => {
    await appendRows(24, [8, 16]);
    await sealAll();

    expect(await prune()).toEqual({ outcome: 'idle', reason: 'nothing-prunable' });
  });

  test('a document over 1.5 T with no cuttable keyframe waits for one, and says so', async () => {
    await appendRows(40, []);
    await sealAll();

    expect(await prune()).toEqual({ outcome: 'idle', reason: 'waiting-for-keyframe' });
  });

  test('a keyframe whose rows are not archived yet is not a cut', async () => {
    await appendRows(40, [8, 16, 24, 32]);

    expect(await prune()).toEqual({ outcome: 'idle', reason: 'waiting-for-keyframe' });
    expect(await local()).toMatchObject({ truncatedThrough: 0, rows: 40 });
  });

  test('a pending search job bounds the cut', async () => {
    await appendRows(40, [8, 16, 24, 32]);
    await sealAll();
    await fixture.db.query(
      "INSERT INTO search_jobs (doc_id, epoch, through_seq, generation, available_at) VALUES (?, ?, 5, 'g', 0)",
      [doc.docId, doc.epoch],
    );

    expect(await prune()).toEqual({ outcome: 'idle', reason: 'waiting-for-keyframe' });
  });

  test('a brain over budget may cut below T', async () => {
    await appendRows(20, [8, 16]);
    await sealAll();

    expect(await prune()).toEqual({ outcome: 'idle', reason: 'nothing-prunable' });
    expect(await prune({ overBudget: true })).toMatchObject({
      outcome: 'truncated',
      attempt: { cut: 8 },
    });
  });

  test('a dry run anchors and verifies the cut without deleting a row', async () => {
    await appendRows(40, [8, 16, 24, 32]);
    await sealAll();

    expect(await prune({ mode: 'dry-run' })).toMatchObject({
      outcome: 'verified',
      attempt: { cut: 8 },
    });
    expect(await local()).toMatchObject({ truncatedThrough: 0, rows: 40 });
  });

  test('a covering object missing from the archive parks the document and deletes nothing', async () => {
    await appendRows(40, [8, 16, 24, 32]);
    await sealAll();
    headAnswer = () => ({ ok: false, reason: 'not-found' });

    expect(await prune()).toMatchObject({ outcome: 'parked', cause: 'object-missing' });
    expect(await local()).toMatchObject({
      parked: 'object-missing',
      truncatedThrough: 0,
      rows: 40,
    });
  });

  test('an archive that cannot answer backs the prune off and deletes nothing', async () => {
    await appendRows(40, [8, 16, 24, 32]);
    await sealAll();
    headAnswer = () => ({ ok: false, reason: 'unavailable' });

    expect(await prune()).toMatchObject({ outcome: 'unavailable' });
    expect(await local()).toMatchObject({ parked: null, truncatedThrough: 0, rows: 40 });
  });

  test('a lease that moved before the commit refuses the prune and deletes nothing', async () => {
    await appendRows(40, [8, 16, 24, 32]);
    await sealAll();

    const run = await prune({
      onStep: async (step) => {
        if (step !== 'verified') return;
        await fixture.db.query(
          'INSERT INTO leases (lease_key, holder_id, fence_token, acquired_at, expires_at) VALUES (?, ?, 3, 0, 1)',
          [fixture.brainId, 'other'],
        );
      },
    });

    expect(run).toMatchObject({ outcome: 'refused', reason: 'fence-token' });
    expect(await local()).toMatchObject({ truncatedThrough: 0, rows: 40 });
  });

  test('rows written after the plan do not move the cut, and a document blocked meanwhile is not pruned', async () => {
    await appendRows(40, [8, 16, 24, 32]);
    await sealAll();

    const run = await prune({
      onStep: async (step) => {
        if (step !== 'verified') return;
        await fixture.db.query(
          "UPDATE doc_log_state SET block_cause = 'gap' WHERE doc_id = ? AND epoch = ?",
          [doc.docId, doc.epoch],
        );
      },
    });

    expect(run).toMatchObject({ outcome: 'refused', reason: 'blocked' });
    expect(await local()).toMatchObject({ truncatedThrough: 0, rows: 40 });
  });

  test('a cut deletes at most one block plus a row, even after a long idle history', async () => {
    await appendRows(120, [8, 16, 24, 32, 40, 48, 56, 64, 72, 80, 88, 96, 104, 112]);
    await sealAll();

    const deleted: number[] = [];
    for (;;) {
      const run = await prune();
      if (run.outcome !== 'truncated') break;
      deleted.push(run.bytes);
    }

    expect(deleted.length).toBeGreaterThan(1);
    expect(Math.max(...deleted)).toBeLessThanOrEqual(512 * KIB + ROW);
    expect((await local()).liveBytes).toBeLessThanOrEqual(1.5 * 1024 * KIB + 512 * KIB + ROW);
  });

  test('a document under 1.5 T but over two row blocks is cut one row block at a time, keeping a row block', async () => {
    await appendRows(40, [4, 8, 12, 16, 20, 24, 28, 32, 36], 16);
    await sealAll();
    const settings = {
      ...DEFAULT_ARCHIVE_PRUNE_SETTINGS,
      window: { ...DEFAULT_HISTORY_WINDOW, tailRows: 8 },
    };

    const cuts: number[] = [];
    for (;;) {
      const run = await prune({ settings });
      if (run.outcome !== 'truncated') {
        expect(run).toEqual({ outcome: 'idle', reason: 'nothing-prunable' });
        break;
      }
      cuts.push(run.attempt.cut);
    }

    expect(cuts).toEqual([8, 16, 24]);
    expect(await local()).toMatchObject({ truncatedThrough: 24, rows: 16, firstRow: 25 });
  });

  test('a row-heavy document whose keyframes are a block apart cuts at the oldest keyframe that keeps a row block', async () => {
    await appendRows(40, [12, 30], 16);
    await sealAll();

    const run = await prune({
      settings: {
        ...DEFAULT_ARCHIVE_PRUNE_SETTINGS,
        window: { ...DEFAULT_HISTORY_WINDOW, tailRows: 8 },
      },
    });

    expect(run).toMatchObject({ outcome: 'truncated', attempt: { cut: 12 }, rows: 12 });
  });
});
