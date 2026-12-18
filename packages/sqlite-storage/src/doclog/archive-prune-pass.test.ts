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
  type ArchivePrunePassSettings,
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
const smallPage = {
  scanLimit: 2,
  prune: {
    ...DEFAULT_ARCHIVE_PRUNE_SETTINGS,
    window: { minTailBytes: 0, stateMultiple: 0.75, tailRows: 10 },
  },
};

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

function pass(
  mode: ArchivePrunePassMode,
  at = T0,
  budgetBytes?: number,
  settings: Partial<ArchivePrunePassSettings> = {},
) {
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
      ...settings,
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
  test.each([false, true])(
    'counts every sealed document without a keyframe and finds the next cut (over budget: %s)',
    async (overBudget) => {
      const count = overBudget ? 65 : 3;
      const budget = overBudget ? 1 : undefined;
      const settings = overBudget ? {} : smallPage;
      for (let i = 0; i < count; i++) {
        const doc = await createSealDoc(fixture, storedDocumentPath(`waiting-${i}.md`));
        await appendRows(doc, 5, null, KIB);
        await sealAll(doc);
      }

      const waiting = await pass('seal-and-prune', T0, budget, settings);
      expect(waiting.waitingForKeyframe).toBe(count);
      if (overBudget) {
        expect(waiting.prune).toEqual({ outcome: 'over-budget', reported: true });
        expect(fixture.eventsNamed('doclog.prune-over-budget')).toEqual([
          expect.objectContaining({ waitingForKeyframe: count }),
        ]);
      } else {
        expect(waiting.prune).toEqual({ outcome: 'idle' });
      }

      const ready = await createSealDoc(fixture, storedDocumentPath('ready.md'));
      await appendRows(ready, 4, 2, KIB);
      await sealAll(ready);
      const next = await pass('seal-and-prune', T0 + 1, budget, settings);
      expect(next.prune).toMatchObject({ docId: ready.docId, run: { outcome: 'truncated' } });
    },
  );

  test('over budget, a document pruned to its head is not counted as waiting for a keyframe', async () => {
    const drained = await createSealDoc(fixture, storedDocumentPath('drained.md'));
    await appendRows(drained, 4, 2, KIB);
    await sealAll(drained);
    expect((await pass('seal-and-prune', T0, 1)).prune).toMatchObject({
      docId: drained.docId,
      run: { outcome: 'truncated' },
    });
    expect(await truncatedThrough(drained)).toBe(await headSeq(drained));
    const waiting = await createSealDoc(fixture, storedDocumentPath('waiting.md'));
    await appendRows(waiting, 3, null, KIB);
    await sealAll(waiting);

    const next = await pass('seal-and-prune', T0 + 1, 1);

    expect(next.prune).toEqual({ outcome: 'over-budget', reported: true });
    expect(next.waitingForKeyframe).toBe(1);
  });

  test('a row-only cut survives a large byte window behind keyframes too close to the head', async () => {
    for (let i = 0; i < 3; i++) {
      const doc = await createSealDoc(fixture, storedDocumentPath(`close-${i}.md`));
      await appendRows(doc, 5, 5, KIB);
      await sealAll(doc);
    }
    const ready = await createSealDoc(fixture, storedDocumentPath('rows.md'));
    await appendRows(ready, 5, 2, 16);
    await sealAll(ready);

    const result = await pass('seal-and-prune', T0, undefined, {
      ...smallPage,
      prune: {
        ...smallPage.prune,
        window: { minTailBytes: 8 * KIB, stateMultiple: 1, tailRows: 2 },
      },
    });

    expect(result.prune).toMatchObject({ docId: ready.docId, run: { outcome: 'truncated' } });
    expect(result.waitingForKeyframe).toBe(3);
  });

  test('seal-only reaches the next dry run past already verified cuts', async () => {
    for (let i = 0; i < 3; i++) {
      const doc = await createSealDoc(fixture, storedDocumentPath(`verified-${i}.md`));
      await appendRows(doc, 6, 2, KIB);
      await sealAll(doc);
      expect((await pass('seal-only', T0, undefined, smallPage)).prune).toMatchObject({
        docId: doc.docId,
        run: { outcome: 'verified' },
      });
    }
    const ready = await createSealDoc(fixture, storedDocumentPath('unchecked.md'));
    await appendRows(ready, 4, 2, KIB);
    await sealAll(ready);

    const result = await pass('seal-only', T0, undefined, smallPage);
    expect(result.prune).toMatchObject({ docId: ready.docId, run: { outcome: 'verified' } });
    expect(result.check).toMatchObject({ docId: ready.docId, outcome: 'match' });
    expect(result.dueAt).toBeNull();
  });

  test('seal-only reaches every document of one size across a page boundary', async () => {
    const docs: string[] = [];
    for (let i = 0; i < 4; i++) {
      const doc = await createSealDoc(fixture, storedDocumentPath(`same-${i}.md`));
      await appendRows(doc, 6, 2, KIB);
      await sealAll(doc);
      docs.push(doc.docId);
    }

    const verified: unknown[] = [];
    for (let i = 0; i < docs.length; i++) {
      const result = await pass('seal-only', T0, undefined, smallPage);
      expect(result.prune).toMatchObject({ outcome: 'ran', run: { outcome: 'verified' } });
      verified.push('docId' in result.prune ? result.prune.docId : undefined);
    }

    expect(verified.toSorted()).toEqual(docs.toSorted());
  });

  test('over budget with only a backed-off cut, the pass waits for its retry without reporting', async () => {
    const doc = await createSealDoc(fixture, storedDocumentPath('deferred.md'));
    await appendRows(doc, 4, 2, KIB);
    await sealAll(doc);
    await fixture.db.query('UPDATE doc_log_state SET prune_retry_at = ? WHERE doc_id = ?', [
      T0 + 5,
      doc.docId,
    ]);

    const result = await pass('seal-and-prune', T0, 1);

    expect(result.prune).toEqual({ outcome: 'idle' });
    expect(result.dueAt).toBe(T0 + 5);
    expect(fixture.eventsNamed('doclog.prune-over-budget')).toHaveLength(0);
  });

  test.each([false, true])(
    'counts waiting documents on both sides of a ready cut (over budget: %s)',
    async (overBudget) => {
      const larger = overBudget ? 65 : 4;
      for (let i = 0; i <= larger; i++) {
        const pinned = await createSealDoc(fixture, storedDocumentPath(`pinned-${i}.md`));
        await appendRows(pinned, i === larger ? 4 : 6, 2, KIB);
        await sealAll(pinned);
        await fixture.db.query(
          "INSERT INTO search_jobs (doc_id, epoch, through_seq, generation, available_at) VALUES (?, ?, 1, 'g', 0)",
          [pinned.docId, pinned.epoch],
        );
      }
      const ready = await createSealDoc(fixture, storedDocumentPath('ready.md'));
      await appendRows(ready, 5, 2, KIB);
      await sealAll(ready);

      const result = overBudget
        ? await pass('seal-and-prune', T0, 1)
        : await pass('seal-and-prune', T0, undefined, smallPage);

      expect(result.prune).toMatchObject({ docId: ready.docId, run: { outcome: 'truncated' } });
      expect(result.waitingForKeyframe).toBe(larger + 1);
      expect(fixture.eventsNamed('doclog.prune-over-budget')).toHaveLength(0);
    },
  );

  test('ready work wins over larger backed-off documents and the earliest retry survives across pages', async () => {
    for (const delay of [5, 4, 3, 2, 1]) {
      const doc = await createSealDoc(fixture, storedDocumentPath(`retry-${delay}.md`));
      await appendRows(doc, 4 + delay, 2, KIB);
      await sealAll(doc);
      await fixture.db.query('UPDATE doc_log_state SET prune_retry_at = ? WHERE doc_id = ?', [
        T0 + delay,
        doc.docId,
      ]);
    }
    const ready = await createSealDoc(fixture, storedDocumentPath('ready.md'));
    await appendRows(ready, 4, 2, KIB);
    await sealAll(ready);

    const result = await pass('seal-and-prune', T0, undefined, smallPage);

    expect(result.prune).toMatchObject({ docId: ready.docId, run: { outcome: 'truncated' } });
    expect(result.dueAt).toBe(T0 + 1);
    expect(await pruneDue()).toBe(T0 + 1);
  });

  test('a larger usable retry survives a page of earlier retries with no cut', async () => {
    for (const delay of [1, 2]) {
      const doc = await createSealDoc(fixture, storedDocumentPath(`uncut-${delay}.md`));
      await appendRows(doc, 1, 1, 1000);
      await appendRows(doc, 2, null, 900);
      await sealAll(doc);
      await fixture.db.query('UPDATE doc_log_state SET prune_retry_at = ? WHERE doc_id = ?', [
        T0 + delay,
        doc.docId,
      ]);
    }
    const usable = await createSealDoc(fixture, storedDocumentPath('usable.md'));
    await appendRows(usable, 6, 2, KIB);
    await sealAll(usable);
    await fixture.db.query('UPDATE doc_log_state SET prune_retry_at = ? WHERE doc_id = ?', [
      T0 + 3,
      usable.docId,
    ]);

    const result = await pass('seal-and-prune', T0, undefined, smallPage);

    expect(result.prune).toEqual({ outcome: 'idle' });
    expect(result.dueAt).toBe(T0 + 3);
    expect(await pruneDue()).toBe(T0 + 3);
  });

  test.each([false, true])(
    'unsealed documents cannot hide a sealed cut (over budget: %s)',
    async (overBudget) => {
      for (let i = 0; i < 3; i++) {
        const doc = await createSealDoc(fixture, storedDocumentPath(`unsealed-${i}.md`));
        await appendRows(doc, 5, 2, KIB);
      }
      const ready = await createSealDoc(fixture, storedDocumentPath('sealed.md'));
      await appendRows(ready, 4, 2, KIB);
      await sealAll(ready);

      const result = await pass('seal-and-prune', T0, overBudget ? 1 : undefined, smallPage);

      expect(result.prune).toMatchObject({
        docId: ready.docId,
        run: { outcome: 'truncated' },
      });
      expect(result.waitingForKeyframe).toBe(3);
    },
  );

  test('a seal wakes and prunes a smaller document behind larger documents inside their own windows', async () => {
    for (let i = 0; i < 3; i++) {
      const large = await createSealDoc(fixture, storedDocumentPath(`large-${i}.md`));
      await appendRows(large, 32, null);
      await fixture.db.transaction((tx) =>
        insertKeyframe(tx, {
          docId: large.docId,
          epoch: large.epoch,
          uptoSeq: 8,
          bytes: new Uint8Array(512 * KIB),
        }),
      );
      await sealAll(large);
    }
    const ready = await createSealDoc(fixture, storedDocumentPath('ready.md'));
    await appendRows(ready, 28, 8);
    expect(await pruneDue()).toBeNull();
    await sealAll(ready);
    expect(await pruneDue()).toBe(1);

    const result = await pass('seal-and-prune', T0, undefined, { scanLimit: 2 });

    expect(result.prune).toMatchObject({
      outcome: 'ran',
      docId: ready.docId,
      run: { outcome: 'truncated' },
    });
    expect(await truncatedThrough(ready)).toBe(8);
  });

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
