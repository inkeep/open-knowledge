import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { ArchiveHeadResult, ArchiveStore } from '../archive/archive.ts';
import { pruneKeyframeBatch } from '../persistence/keyframe-retention.ts';
import { insertKeyframe } from '../persistence/payloads.ts';
import { appendLogUpdate } from './append.ts';
import {
  type ArchivePrunePassMode,
  pruneDueQuery,
  runArchivePrunePass,
} from './archive-prune-pass.ts';
import {
  DEFAULT_ARCHIVE_PRUNE_PASS_SETTINGS,
  DEFAULT_ARCHIVE_PRUNE_SETTINGS,
} from './archive-prune-settings.ts';
import { sealArchive } from './archive-seal.ts';
import { writeLogKeyframe } from './keyframes.ts';
import {
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';

const KIB = 1024;
const ROW = 64 * KIB;
const T0 = 1_000_000;
const DAY = 24 * 60 * 60 * 1000;

let fixture: SealFixture;
let heads: string[];
let headAnswer: (key: string, real: ArchiveHeadResult) => ArchiveHeadResult;
let archive: ArchiveStore;

beforeEach(async () => {
  fixture = await openSealFixture();
  heads = [];
  headAnswer = (_key, real) => real;
  archive = {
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
  fixture.close();
});

async function headSeq(doc: SealDoc): Promise<number> {
  return Number(
    (
      await fixture.db.query<{ head_seq: number }>(
        'SELECT head_seq FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
        [doc.docId, doc.epoch],
      )
    ).rows[0]?.head_seq ?? 0,
  );
}

async function appendRows(
  doc: SealDoc,
  count: number,
  keyframeEvery: number | null,
  rowBytes = ROW,
): Promise<void> {
  const head = await headSeq(doc);
  await fixture.db.transaction((tx) => {
    for (let seq = head + 1; seq <= head + count; seq++) {
      appendLogUpdate(tx, {
        docId: doc.docId,
        epoch: doc.epoch,
        bytes: new Uint8Array(rowBytes).fill(seq % 251),
        principal: 'person',
        session: 'session',
        brainId: fixture.brainId,
        actorTimestamp: seq,
        summary: null,
      });
      if (keyframeEvery !== null && seq % keyframeEvery === 0) {
        insertKeyframe(tx, {
          docId: doc.docId,
          epoch: doc.epoch,
          uptoSeq: seq,
          bytes: new Uint8Array(2 * KIB),
        });
      }
    }
  });
}

async function sealAll(doc: SealDoc): Promise<void> {
  for (;;) {
    const run = await sealArchive({
      db: fixture.db,
      archive: fixture.archive,
      leaseKey: fixture.brainId,
      docId: doc.docId,
      epoch: doc.epoch,
      now: () => T0,
    });
    if (run.outcome !== 'committed') return;
  }
}

function pass(mode: ArchivePrunePassMode, at = T0, budgetBytes?: number) {
  return runArchivePrunePass({
    db: fixture.db,
    archive,
    brainId: fixture.brainId,
    leaseKey: fixture.brainId,
    mode,
    now: () => at,
    settings: {
      ...DEFAULT_ARCHIVE_PRUNE_PASS_SETTINGS,
      prune: DEFAULT_ARCHIVE_PRUNE_SETTINGS,
      ...(budgetBytes === undefined ? {} : { budgetBytes }),
    },
  });
}

async function pruneDue(): Promise<number | null> {
  const query = pruneDueQuery();
  const due = (await fixture.db.query<{ due: number | null }>(query.due, [...query.params])).rows[0]
    ?.due;
  return due === null || due === undefined ? null : Number(due);
}

async function truncatedThrough(doc: SealDoc): Promise<number> {
  return Number(
    (
      await fixture.db.query<{ truncated_through: number }>(
        'SELECT truncated_through FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
        [doc.docId, doc.epoch],
      )
    ).rows[0]?.truncated_through,
  );
}

describe('the prune pass', () => {
  test('a document with few bytes but more than two blocks of rows is due, and the pass cuts one block of rows', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('many-small-edits.md'));
    await appendRows(doc, 20_500, 500, 16);
    await sealAll(doc);

    expect(await pruneDue()).not.toBeNull();
    expect((await pass('seal-and-prune')).prune).toMatchObject({
      outcome: 'ran',
      docId: doc.docId,
      run: { outcome: 'truncated', attempt: { cut: 10_000 }, rows: 10_000 },
    });
    expect(await truncatedThrough(doc)).toBe(10_000);
  });

  test('once a row cut leaves 20,000 small edits, retention keeps the cut, the first keyframe of each 10,000-row block and of each byte block above it, and the newest two', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('long-small-edits.md'));
    await appendRows(doc, 40_000, 500, 16);
    await sealAll(doc);

    for (;;) {
      const run = (await pass('seal-and-prune')).prune;
      if (run?.outcome !== 'ran' || run.run.outcome !== 'truncated') break;
    }
    const keyframes = async () =>
      (
        await fixture.db.query<{ upto_seq: number }>(
          'SELECT upto_seq FROM doc_keyframes WHERE doc_id = ? AND epoch = ? ORDER BY upto_seq',
          [doc.docId, doc.epoch],
        )
      ).rows.map((row) => Number(row.upto_seq));
    expect(await truncatedThrough(doc)).toBe(20_000);
    expect(await keyframes()).toHaveLength(41);

    while ((await pruneKeyframeBatch(fixture.db, doc)).deletedKeyframes > 0) {}

    expect(await keyframes()).toEqual([20_000, 30_000, 33_000, 39_500, 40_000]);
  });

  test('a seal that leaves a document prunable makes pruning due, and the next pass cuts it', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('idle.md'));
    await appendRows(doc, 40, 8);
    expect(await pruneDue()).toBeNull();

    await sealAll(doc);

    expect(await pruneDue()).not.toBeNull();
    expect((await pass('seal-and-prune')).prune).toMatchObject({
      outcome: 'ran',
      docId: doc.docId,
      run: { outcome: 'truncated', attempt: { cut: 8 } },
    });
    expect(await truncatedThrough(doc)).toBe(8);
  });

  test.each(['seal-only', 'seal-and-prune'] as const)(
    'in %s, a repeat pass with nothing due reads in one transaction and writes nothing',
    async (mode) => {
      const doc = await createSealDoc(fixture, storedDocumentPath('settled.md'));
      await appendRows(doc, 4, null);
      await sealAll(doc);
      await pass(mode);
      const transaction = fixture.db.transaction.bind(fixture.db);
      const modes: (string | undefined)[] = [];
      fixture.db.transaction = ((callback, options) => {
        modes.push(options?.mode);
        return transaction(callback, options);
      }) as typeof fixture.db.transaction;

      expect((await pass(mode)).prune).toEqual({ outcome: 'idle' });

      expect(modes).toEqual(['deferred']);
    },
  );

  test('a document parked after repeated errors wakes a day later, prunes once the archive answers, and the success resets its backoff', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('erroring.md'));
    await appendRows(doc, 40, 8);
    await sealAll(doc);
    headAnswer = () => {
      throw new Error('head: internal error');
    };
    let at = T0;
    let result = await pass('seal-and-prune', at);
    for (let tries = 0; tries < 10 && result.prune.outcome !== 'gave-up'; tries++) {
      at = result.dueAt ?? at;
      result = await pass('seal-and-prune', at);
    }
    expect(result.prune).toMatchObject({ outcome: 'gave-up', docId: doc.docId });
    const park = () =>
      fixture.db.query<{
        prune_parked: string | null;
        park_retry_at: number | null;
        park_repeats: number;
      }>(
        'SELECT prune_parked, park_retry_at, park_repeats FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
        [doc.docId, doc.epoch],
      );
    expect((await park()).rows[0]).toMatchObject({
      prune_parked: 'repeated-errors',
      park_retry_at: at + DAY,
      park_repeats: 1,
    });
    expect(await pruneDue()).toBe(at + DAY);

    headAnswer = (_key, real) => real;
    expect((await pass('seal-and-prune', at + DAY)).prune).toMatchObject({
      outcome: 'ran',
      run: { outcome: 'truncated' },
    });
    expect((await park()).rows[0]).toMatchObject({
      prune_parked: null,
      park_retry_at: null,
      park_repeats: 0,
    });
  });

  test('a document whose prune keeps dying before it finishes is held too large with an event, and a day later it prunes', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('dying.md'));
    await appendRows(doc, 40, 8);
    await sealAll(doc);
    for (let crash = 1; crash <= 3; crash++) {
      const { promise: recorded, resolve: reached } = Promise.withResolvers<void>();
      void runArchivePrunePass({
        db: fixture.db,
        archive,
        brainId: fixture.brainId,
        leaseKey: fixture.brainId,
        mode: 'seal-and-prune',
        now: () => T0 + crash,
        onStep: (step) => {
          if (step !== 'attempt-recorded') return;
          reached();
          return new Promise<never>(() => undefined);
        },
      });
      await recorded;
    }

    const held = await pass('seal-and-prune', T0 + 10);

    expect(held.prune).toMatchObject({
      outcome: 'ran',
      docId: doc.docId,
      run: { outcome: 'too-large', unfinishedStarts: 3 },
    });
    expect(fixture.eventsNamed('doclog.blocked')).toEqual([
      expect.objectContaining({ docId: doc.docId, cause: 'too-large', unfinishedStarts: 3 }),
    ]);
    expect(await truncatedThrough(doc)).toBe(0);
    expect(held.dueAt).toBe(T0 + 10 + DAY);
    expect((await pass('seal-and-prune', T0 + 10 + DAY - 1)).prune).toEqual({ outcome: 'idle' });

    expect((await pass('seal-and-prune', T0 + 10 + DAY)).prune).toMatchObject({
      outcome: 'ran',
      docId: doc.docId,
      run: { outcome: 'truncated' },
    });
    expect(await truncatedThrough(doc)).toBeGreaterThan(0);
  });

  test('a document woken from a repeated-errors park backs off when it next fails in a fresh shared run', async () => {
    const parked = await createSealDoc(fixture, storedDocumentPath('parked.md'));
    await appendRows(parked, 40, 8);
    await sealAll(parked);
    headAnswer = () => {
      throw new Error('head: internal error');
    };
    let at = T0;
    let result = await pass('seal-and-prune', at);
    for (let tries = 0; tries < 10 && result.prune.outcome !== 'gave-up'; tries++) {
      at = result.dueAt ?? at;
      result = await pass('seal-and-prune', at);
    }
    expect(result.prune).toMatchObject({ outcome: 'gave-up', docId: parked.docId });
    const wake = at + DAY;
    const other = await createSealDoc(fixture, storedDocumentPath('other.md'));
    await appendRows(other, 40, 8);
    await sealAll(other);
    expect((await pass('seal-and-prune', wake - 1)).prune).toMatchObject({
      outcome: 'backed-off',
      docId: other.docId,
    });

    expect((await pass('seal-and-prune', wake)).prune).toMatchObject({
      outcome: 'backed-off',
      docId: parked.docId,
    });
  });

  test('a pass counts the documents over 1.5 T or two row blocks that are waiting for a cuttable keyframe', async () => {
    const waiting = await createSealDoc(fixture, storedDocumentPath('waiting.md'));
    await appendRows(waiting, 40, null);
    await sealAll(waiting);

    const result = await pass('seal-and-prune');

    expect(result.prune).toEqual({ outcome: 'idle' });
    expect(result.waitingForKeyframe).toBe(1);
  });

  test('a refused prune puts its document off on the backoff instead of being due again at once', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('refused.md'));
    await appendRows(doc, 40, 8);
    await sealAll(doc);
    const refused = await runArchivePrunePass({
      db: fixture.db,
      archive,
      brainId: fixture.brainId,
      leaseKey: fixture.brainId,
      mode: 'seal-and-prune',
      now: () => T0,
      onStep: async (step) => {
        if (step === 'verified')
          await fixture.db.query(
            'DELETE FROM doc_keyframes WHERE doc_id = ? AND epoch = ? AND upto_seq = 8',
            [doc.docId, doc.epoch],
          );
      },
    });

    expect(refused.prune).toMatchObject({ outcome: 'ran', run: { outcome: 'refused' } });
    expect(await pruneDue()).toBeGreaterThan(T0);
    expect((await pass('seal-and-prune', T0 + 1)).prune).toEqual({ outcome: 'idle' });
    expect((await pass('seal-and-prune', (await pruneDue()) ?? T0)).prune).toMatchObject({
      outcome: 'ran',
      run: { outcome: 'truncated' },
    });
  });

  test('a prune refused again waits longer than the first refusal did', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('refused-twice.md'));
    await appendRows(doc, 40, 8);
    await sealAll(doc);
    const refuseAt = (at: number) =>
      runArchivePrunePass({
        db: fixture.db,
        archive,
        brainId: fixture.brainId,
        leaseKey: fixture.brainId,
        mode: 'seal-and-prune',
        now: () => at,
        onStep: async (step, attempt) => {
          if (step === 'verified')
            await fixture.db.query(
              'DELETE FROM doc_keyframes WHERE doc_id = ? AND epoch = ? AND upto_seq = ?',
              [doc.docId, doc.epoch, attempt.cut],
            );
        },
      });

    expect((await refuseAt(T0)).prune).toMatchObject({ run: { outcome: 'refused' } });
    const firstDue = (await pruneDue()) ?? T0;
    expect((await refuseAt(firstDue)).prune).toMatchObject({ run: { outcome: 'refused' } });
    const secondDue = (await pruneDue()) ?? firstDue;

    expect(secondDue - firstDue).toBeGreaterThan(firstDue - T0);
  });

  test('a document waiting for a keyframe is not due, and becomes due once one is written', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('waiting.md'));
    await appendRows(doc, 40, null);
    await sealAll(doc);
    const settled = await pass('seal-and-prune');
    expect(settled.prune).toEqual({ outcome: 'idle' });
    expect(settled.dueAt).toBeNull();

    await fixture.db.transaction((tx) =>
      writeLogKeyframe(tx, {
        docId: doc.docId,
        epoch: doc.epoch,
        uptoSeq: 8,
        bytes: new Uint8Array(2 * KIB),
      }),
    );

    expect(await pruneDue()).not.toBeNull();
  });

  test('an over-budget brain prunes its largest document first, cutting below T', async () => {
    const small = await createSealDoc(fixture, storedDocumentPath('small.md'));
    const large = await createSealDoc(fixture, storedDocumentPath('large.md'));
    await appendRows(small, 12, 4);
    await appendRows(large, 20, 4);
    await sealAll(small);
    await sealAll(large);

    expect((await pass('seal-and-prune', T0)).prune).toEqual({ outcome: 'idle' });
    expect((await pass('seal-and-prune', T0, 10 * ROW)).prune).toMatchObject({
      outcome: 'ran',
      docId: large.docId,
      run: { outcome: 'truncated' },
    });
  });

  test('an over-budget brain with nothing prunable reports it once per interval', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('unsealed.md'));
    await appendRows(doc, 4, null);

    const first = await pass('seal-and-prune', T0, ROW);
    const again = await pass('seal-and-prune', T0 + 1, ROW);

    expect(first.prune).toEqual({ outcome: 'over-budget', reported: true });
    expect(again.prune).toEqual({ outcome: 'over-budget', reported: false });
    expect(fixture.eventsNamed('doclog.prune-over-budget')).toHaveLength(1);
    expect(again.dueAt).toBe(T0 + DEFAULT_ARCHIVE_PRUNE_PASS_SETTINGS.reportIntervalMs);
  });

  test('in seal-only, the check and the dry run share one watermark, so each object is HEADed once', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('checked.md'));
    await appendRows(doc, 40, 8);
    await sealAll(doc);
    const rowObjects = (
      await fixture.db.query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM doc_archive_objects WHERE kind = 'rows' AND committed_at IS NOT NULL",
      )
    ).rows[0]?.n;

    const first = await pass('seal-only');
    const second = await pass('seal-only', T0 + 1);

    expect(first.prune).toMatchObject({ outcome: 'ran', run: { outcome: 'verified' } });
    expect(first.check).toMatchObject({ outcome: 'match', verifiedThrough: 40 });
    expect(fixture.eventsNamed('doclog.archive-check')).toEqual([
      expect.objectContaining({ outcome: 'match', through: 40, verifiedThrough: 40 }),
    ]);
    expect(second.check).toBeUndefined();
    expect(second.prune).toEqual({ outcome: 'idle' });
    expect(second.dueAt).toBeNull();
    expect(new Set(heads).size).toBe(heads.length);
    expect(heads.length).toBe(Number(rowObjects) + 1);
    expect(await truncatedThrough(doc)).toBe(0);
  });

  test('an archive that cannot answer backs the document off, and pruning is due again at its retry', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('flaky.md'));
    await appendRows(doc, 40, 8);
    await sealAll(doc);
    headAnswer = () => ({ ok: false, reason: 'unavailable' });

    const backedOff = await pass('seal-and-prune');

    expect(backedOff.prune).toMatchObject({ outcome: 'backed-off', cause: 'archive-unavailable' });
    if (backedOff.prune.outcome !== 'backed-off') throw new Error('unreachable');
    expect(backedOff.dueAt).toBe(backedOff.prune.backoff.retryAt);
    headAnswer = (_key, real) => real;
    expect((await pass('seal-and-prune', backedOff.prune.backoff.retryAt)).prune).toMatchObject({
      outcome: 'ran',
      run: { outcome: 'truncated' },
    });
  });

  test('a missing object parks the document and pruning stops being due for it', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('lost.md'));
    await appendRows(doc, 40, 8);
    await sealAll(doc);
    headAnswer = () => ({ ok: false, reason: 'not-found' });

    const parked = await pass('seal-and-prune');

    expect(parked.prune).toMatchObject({
      outcome: 'ran',
      run: { outcome: 'parked', cause: 'object-missing' },
    });
    expect(parked.dueAt).toBeNull();
  });

  test('under continuous rewrites, local history stays within 1.5 T plus a block and a row', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('rewritten.md'));
    let most = 0;
    for (let round = 0; round < 12; round++) {
      await appendRows(doc, 8, 8);
      await sealAll(doc);
      for (let prunes = 0; prunes < 4; prunes++) {
        const ran = await pass('seal-and-prune', T0 + round);
        if (ran.prune.outcome !== 'ran') break;
      }
      const live = Number(
        (
          await fixture.db.query<{ live_bytes: number }>(
            'SELECT live_bytes FROM doc_log_state WHERE doc_id = ?',
            [doc.docId],
          )
        ).rows[0]?.live_bytes,
      );
      most = Math.max(most, live);
    }

    expect(most).toBeLessThanOrEqual(1.5 * 1024 * KIB + 512 * KIB + ROW);
    expect(await truncatedThrough(doc)).toBeGreaterThan(0);
  });

  test('in seal-only, an unreachable archive while seals keep committing parks nothing, and every document checks once it recovers', async () => {
    const docs = [
      await createSealDoc(fixture, storedDocumentPath('a.md')),
      await createSealDoc(fixture, storedDocumentPath('b.md')),
      await createSealDoc(fixture, storedDocumentPath('c.md')),
    ];
    headAnswer = () => ({ ok: false, reason: 'unavailable' });
    let clock = T0;
    let backedOff = 0;
    for (let tick = 0; tick < 9; tick++) {
      const doc = docs[tick % docs.length];
      if (doc === undefined) throw new Error('no document');
      await appendRows(doc, 1, null);
      await sealAll(doc);
      const ran = await pass('seal-only', clock);
      if (ran.check?.outcome === 'backed-off') backedOff += 1;
      clock += 60_000;
    }
    expect(backedOff).toBeGreaterThan(2);

    headAnswer = (_key, real) => real;
    for (let tick = 0; tick < 40; tick++) {
      clock += 15 * 60_000;
      await pass('seal-only', clock);
    }

    const states = (
      await fixture.db.query<{
        verified_through: number;
        archived_through: number;
        prune_parked: string | null;
      }>(
        'SELECT verified_through, archived_through, prune_parked FROM doc_log_state ORDER BY doc_id',
      )
    ).rows;
    expect(states.map((state) => state.prune_parked)).toEqual([null, null, null]);
    expect(states.every((state) => state.verified_through === state.archived_through)).toBe(true);
  });

  test('an over-budget brain becomes due again when a seal archives a cut point', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('catching-up.md'));
    await appendRows(doc, 12, 4);
    expect((await pass('seal-and-prune', T0, ROW)).prune).toEqual({
      outcome: 'over-budget',
      reported: true,
    });
    expect(await pruneDue()).toBe(T0 + DEFAULT_ARCHIVE_PRUNE_PASS_SETTINGS.reportIntervalMs);

    await sealAll(doc);

    expect(await pruneDue()).toBe(1);
    expect((await pass('seal-and-prune', T0 + 1, ROW)).prune).toMatchObject({
      outcome: 'ran',
      run: { outcome: 'truncated' },
    });
  });
});
