import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocMutationAttribution } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_UNAVAILABLE, type ArchiveStore } from '../archive/archive.ts';
import { FaultInjectingArchive } from '../archive/fault-injecting-archive.ts';
import { SqliteLease } from '../lease/lease.ts';
import { StaleLineageAppendError } from '../persistence/append.ts';
import { DEFAULT_SEAL_THRESHOLDS, type SealThresholds } from './archive-settings.ts';
import { LOG_BLOCKED_EVENT } from './blocked.ts';
import { blockLog, readLogBlock } from './log-state.ts';
import { suspendLogPending } from './pending.ts';
import {
  appendEdit,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';
import {
  readNextSealDue,
  runSealPass,
  SEAL_FAILED_EVENT,
  type SealPass,
  type SealPassOptions,
} from './seal-pass.ts';
import { applySealThresholds } from './seal-thresholds.ts';

const T0 = Date.UTC(2026, 9, 13, 9, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const KIB = 1024;
const MIB = 1024 * KIB;
const ATTRIBUTION: DocMutationAttribution = {
  actor: 'agent-seal',
  session: 'session-seal',
  summary: undefined,
};

let fixture: SealFixture;

beforeEach(async () => {
  fixture = await openSealFixture();
});

afterEach(() => {
  fixture.close();
});

async function edited(
  name: DocumentPath,
  edits: readonly (readonly [chars: number, at: number])[],
) {
  const doc = await createSealDoc(fixture, name);
  await editAgain(doc, edits);
  return doc;
}

async function editAgain(doc: SealDoc, edits: readonly (readonly [chars: number, at: number])[]) {
  for (const [chars, at] of edits) {
    await appendEdit(
      fixture,
      doc,
      (source) => {
        const text = source.getText('source');
        text.insert(text.length, 'x'.repeat(chars));
      },
      { at },
    );
  }
}

function passAt(at: number, options: Partial<SealPassOptions> = {}): Promise<SealPass> {
  return runSealPass({
    db: fixture.db,
    archive: fixture.archive,
    brainId: fixture.brainId,
    leaseKey: fixture.brainId,
    now: () => at,
    ...options,
  });
}

function nextDue(): Promise<number | null> {
  return nextDueUnder(DEFAULT_SEAL_THRESHOLDS);
}

async function sealState(doc: Pick<SealDoc, 'docId' | 'epoch'>) {
  return fixture.db.transaction((tx) => {
    const state = tx.query<{ head_seq: number; archived_through: number }>(
      'SELECT head_seq, archived_through FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
      [doc.docId, doc.epoch],
    ).rows[0];
    const attempts = tx.query<{ starts: number; unfinished_starts: number }>(
      'SELECT starts, unfinished_starts FROM doc_seal_attempts WHERE doc_id = ? AND epoch = ?',
      [doc.docId, doc.epoch],
    ).rows;
    return {
      head: Number(state?.head_seq),
      archivedThrough: Number(state?.archived_through),
      attempts: attempts.map((row) => ({
        starts: Number(row.starts),
        unfinished: Number(row.unfinished_starts),
      })),
    };
  });
}

function retryOf(doc: Pick<SealDoc, 'docId' | 'epoch'>) {
  return fixture.db.transaction((tx) => {
    const row = tx.query<{ seal_failures: number; seal_retry_at: number | null }>(
      'SELECT seal_failures, seal_retry_at FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
      [doc.docId, doc.epoch],
    ).rows[0];
    return row === undefined || row.seal_retry_at === null
      ? null
      : { failures: Number(row.seal_failures), retryAt: Number(row.seal_retry_at) };
  });
}

function runFieldsOf(event: Record<string, unknown>) {
  const { runFailures, runDocuments, pacedUntil, counted } = event;
  return { runFailures, runDocuments, pacedUntil, counted };
}

function outcomeOf(pass: SealPass): string {
  return pass.outcome === 'ran' ? `ran:${pass.run.outcome}` : pass.outcome;
}

describe('a live document is sealed by the first pass at or after the moment a trigger makes it due', () => {
  test.each([
    ['about 1 MiB pending', [[MIB + KIB, T0]], T0],
    ['60 s idle with at least 64 KiB pending', [[70 * KIB, T0]], T0 + MINUTE],
    ['the oldest pending row 24 h old, whatever its size', [[16, T0]], T0 + DAY],
    [
      'the oldest pending row 24 h old while edits keep arriving',
      [
        [16, T0],
        [16, T0 + DAY - 30_000],
      ],
      T0 + DAY,
    ],
  ] as const)('%s', async (_trigger, edits, dueAt) => {
    const doc = await edited(storedDocumentPath('notes.md'), edits);

    expect(await nextDue()).toBe(dueAt);
    expect(outcomeOf(await passAt(dueAt - 1))).toBe('idle');
    expect((await sealState(doc)).archivedThrough).toBe(0);

    expect(outcomeOf(await passAt(dueAt))).toBe('ran:committed');
    expect(await sealState(doc)).toEqual({
      head: edits.length,
      archivedThrough: edits.length,
      attempts: [],
    });
    expect(await nextDue()).toBeNull();
  });
});

test('an oversized write session leaves the page writable and its edits sealable', async ({
  onTestFinished,
}) => {
  const doc = await edited(storedDocumentPath('notes.md'), [[16, T0]]);
  onTestFinished(() => doc.source.destroy());
  const before = Y.encodeStateVector(doc.source);
  doc.source.getText('source').insert(0, 'Next edit\n');
  const bytes = Y.encodeStateAsUpdate(doc.source, before);
  const append = (session: string, policy: 'fail-fast' | 'retain') =>
    fixture.appender.append(
      {
        epoch: doc.epoch,
        bytes,
        metadata: {
          actor: 'person',
          session,
          workspace: fixture.brainId,
          doc: doc.docId,
          timestamp: T0 + 1,
          summary: undefined,
        },
      },
      policy,
    );
  await expect(append(`tab-${'x'.repeat(70 * KIB)}`, 'fail-fast')).rejects.toThrow(/session/i);
  await expect(append('é'.repeat(513), 'retain')).rejects.toThrow(/session/i);
  await expect(append('é'.repeat(512), 'retain')).resolves.toMatchObject({ lastSeq: 2 });
  const recent = await fixture.db.query(
    'SELECT session FROM recent_writes WHERE doc_id = ? ORDER BY actor_timestamp',
    [doc.docId],
  );
  expect(recent.rows).toEqual([{ session: 'session-seal' }, { session: 'é'.repeat(512) }]);
  expect(outcomeOf(await passAt(T0 + DAY))).toBe('ran:committed');
  expect(await sealState(doc)).toMatchObject({ head: 2, archivedThrough: 2 });
});

test('passes run at each next due time seal every live, unblocked document within 24 h of its oldest pending row, one document per pass', async () => {
  const quiet = await edited(storedDocumentPath('quiet.md'), [[40, T0]]);
  const busy = await edited(storedDocumentPath('busy.md'), [
    [30 * KIB, T0 + 5 * MINUTE],
    [40 * KIB, T0 + 6 * MINUTE],
  ]);
  const late = await edited(storedDocumentPath('late.md'), [
    [10, T0 + 3 * 60 * MINUTE],
    [10, T0 + 20 * 60 * MINUTE],
  ]);
  const large = await edited(storedDocumentPath('large.md'), [[MIB + 1, T0 + 9 * 60 * MINUTE]]);
  const blocked = await edited(storedDocumentPath('blocked.md'), [[16, T0]]);
  await fixture.db.transaction((tx) => blockLog(tx, blocked.docId, blocked.epoch, 'gap'));
  const deleted = await edited(storedDocumentPath('deleted.md'), [[16, T0]]);
  expect(
    (
      await fixture.registry.delete({
        scope: 'doc',
        path: storedDocumentPath('deleted.md'),
        attribution: ATTRIBUTION,
      })
    ).ok,
  ).toBe(true);
  await expect(editAgain(deleted, [[16, T0 + 1]])).rejects.toBeInstanceOf(StaleLineageAppendError);

  const sealedAt = new Map<string, number>();
  let clock = T0;
  for (let passes = 0; passes < 20; passes++) {
    const due = await nextDue();
    if (due === null) break;
    clock = Math.max(clock, due);
    const pass = await passAt(clock);
    if (pass.outcome !== 'ran') throw new Error(`pass at ${clock} ended ${pass.outcome}`);
    expect(pass.run.outcome).toBe('committed');
    expect(sealedAt.has(pass.docId)).toBe(false);
    sealedAt.set(pass.docId, clock);
  }

  expect(await nextDue()).toBeNull();
  expect(Object.fromEntries(sealedAt)).toEqual({
    [busy.docId]: T0 + 7 * MINUTE,
    [large.docId]: T0 + 9 * 60 * MINUTE,
    [quiet.docId]: T0 + DAY,
    [late.docId]: T0 + 3 * 60 * MINUTE + DAY,
  });
  for (const doc of [quiet, busy, late, large]) {
    const state = await sealState(doc);
    expect(state.archivedThrough).toBe(state.head);
  }
  for (const doc of [blocked, deleted]) {
    expect(await sealState(doc)).toMatchObject({ archivedThrough: 0, attempts: [] });
  }
});

describe('while the archive is unavailable', () => {
  test('a pass records a growing backoff for the document instead of throwing, the next due time waits for it, and the first commit clears it', async () => {
    const doc = await edited(storedDocumentPath('notes.md'), [[MIB + 1, T0]]);
    const archive = new FaultInjectingArchive(fixture.archive);
    archive.failNext(8);

    const first = await passAt(T0, { archive });
    expect(first).toEqual({
      outcome: 'backed-off',
      docId: doc.docId,
      epoch: doc.epoch,
      cause: 'archive-unavailable',
      backoff: { failures: 1, retryAt: T0 + 30_000 },
    });
    expect(await nextDue()).toBe(T0 + 30_000);
    expect(await passAt(T0 + 29_999, { archive })).toEqual({ outcome: 'idle' });

    const retries: number[] = [];
    let clock = T0 + 30_000;
    for (let failure = 2; failure <= 4; failure++) {
      const pass = await passAt(clock, { archive });
      if (pass.outcome !== 'backed-off') throw new Error(`expected a backoff, got ${pass.outcome}`);
      retries.push(pass.backoff.retryAt - clock);
      clock = pass.backoff.retryAt;
    }
    expect(retries).toEqual([60_000, 120_000, 240_000]);
    expect((await sealState(doc)).attempts).toEqual([{ starts: 4, unfinished: 0 }]);

    expect(outcomeOf(await passAt(clock, { archive }))).toBe('ran:committed');
    expect(await retryOf(doc)).toBeNull();
    expect(await nextDue()).toBeNull();
    expect(await readBlock(doc)).toBeNull();
  });

  test('the backoff stops growing at its ceiling', async () => {
    await edited(storedDocumentPath('notes.md'), [[MIB + 1, T0]]);
    const archive = new FaultInjectingArchive(fixture.archive);
    archive.failNext(Number.MAX_SAFE_INTEGER);
    const backoffSettings = { initialMs: 1_000, maxMs: 5_000 };

    const delays: number[] = [];
    let clock = T0;
    for (let failure = 0; failure < 6; failure++) {
      const pass = await passAt(clock, { archive, backoff: backoffSettings });
      if (pass.outcome !== 'backed-off') throw new Error(`expected a backoff, got ${pass.outcome}`);
      delays.push(pass.backoff.retryAt - clock);
      clock = pass.backoff.retryAt;
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 5_000, 5_000, 5_000]);
  });
});

function refusingPuts(doc: Pick<SealDoc, 'docId'>, answers?: ('throw' | 'unavailable')[]) {
  const archive: ArchiveStore = {
    state: 'on',
    put: async (key, bytes, metadata) => {
      const answer = key.includes(doc.docId)
        ? answers === undefined
          ? 'throw'
          : answers.shift()
        : undefined;
      if (answer === 'unavailable') return ARCHIVE_UNAVAILABLE;
      if (answer === 'throw') {
        throw Object.assign(new Error('put: Access denied (10002)'), { code: 10002 });
      }
      return fixture.archive.put(key, bytes, metadata);
    },
    head: (key) => fixture.archive.head(key),
    get: (key, range) => fixture.archive.get(key, range),
  };
  return archive;
}

test('a seal that throws backs off with an event instead of escaping the pass, and does not count toward too large', async () => {
  const doc = await edited(storedDocumentPath('notes.md'), [[MIB + 1, T0]]);
  const refusing = refusingPuts(doc);

  let clock = T0;
  for (let failure = 1; failure <= 2; failure++) {
    const pass = await passAt(clock, { archive: refusing });
    expect(pass).toMatchObject({ outcome: 'backed-off', cause: 'seal-error', errors: failure });
    if (pass.outcome !== 'backed-off') throw new Error('unreachable');
    expect(pass.backoff.failures).toBe(failure);
    clock = pass.backoff.retryAt;
  }
  expect(fixture.eventsNamed(SEAL_FAILED_EVENT)).toHaveLength(2);
  expect(fixture.eventsNamed(SEAL_FAILED_EVENT)[0]).toMatchObject({
    docId: doc.docId,
    epoch: doc.epoch,
    errors: 1,
    failures: 1,
    retryAt: T0 + 30_000,
  });
  expect(fixture.eventsNamed(SEAL_FAILED_EVENT).map(runFieldsOf)).toEqual([
    { runFailures: 1, runDocuments: 1, pacedUntil: null, counted: true },
    { runFailures: 2, runDocuments: 1, pacedUntil: null, counted: true },
  ]);
  expect((await sealState(doc)).attempts).toEqual([{ starts: 2, unfinished: 0 }]);

  expect(outcomeOf(await passAt(clock))).toBe('ran:committed');
  expect(await retryOf(doc)).toBeNull();
  expect(await readBlock(doc)).toBeNull();

  await editAgain(doc, [[MIB + 1, clock]]);
  expect(await passAt(clock, { archive: refusing })).toMatchObject({
    outcome: 'backed-off',
    cause: 'seal-error',
    errors: 1,
  });
});

test('a seal error is logged with its own cause even when recording it fails too', async () => {
  const doc = await edited(storedDocumentPath('notes.md'), [[MIB + 1, T0]]);
  let sealThrew = false;
  const throwing: ArchiveStore = {
    ...refusingPuts(doc),
    put: async () => {
      sealThrew = true;
      throw Object.assign(new Error('put: Access denied (10002)'), { code: 10002 });
    },
  };
  const transaction = fixture.db.transaction.bind(fixture.db);
  const spy = vi
    .spyOn(fixture.db, 'transaction')
    .mockImplementation(((fn: never, options: never) =>
      sealThrew
        ? Promise.reject(new Error('database is locked'))
        : transaction(fn, options)) as typeof fixture.db.transaction);

  await expect(passAt(T0, { archive: throwing })).rejects.toThrow('database is locked');
  spy.mockRestore();

  expect(fixture.eventsNamed(SEAL_FAILED_EVENT)).toEqual([
    expect.objectContaining({
      docId: doc.docId,
      err: expect.objectContaining({ message: 'put: Access denied (10002)' }),
      bookkeepingErr: expect.objectContaining({ message: 'database is locked' }),
    }),
  ]);
});

test('a document the archive keeps answering unavailable never holds the next due document back, and is never given up on', async () => {
  const failing = await edited(storedDocumentPath('stuck.md'), [[MIB + 1, T0]]);
  const other = await edited(storedDocumentPath('other.md'), [[MIB + 1, T0 + MINUTE]]);
  const archive = refusingPuts(failing, Array<'unavailable'>(20).fill('unavailable'));

  const passes: string[] = [];
  let clock = T0 + MINUTE;
  for (let pass = 0; pass < 5; pass++) {
    const due = await nextDue();
    if (due === null) throw new Error('nothing is due');
    clock = Math.max(clock, due);
    const result = await passAt(clock, { archive });
    const name = 'docId' in result ? (result.docId === failing.docId ? 'stuck' : 'other') : 'none';
    passes.push(`${name}:${outcomeOf(result)}`);
  }

  expect(passes).toEqual([
    'stuck:backed-off',
    'other:ran:committed',
    'stuck:backed-off',
    'stuck:backed-off',
    'stuck:backed-off',
  ]);
  const sealed = await sealState(other);
  expect(sealed.archivedThrough).toBe(sealed.head);
  expect(await readBlock(failing)).toBeNull();
  expect(fixture.eventsNamed(LOG_BLOCKED_EVENT)).toEqual([]);
});

test('a lone document the archive keeps answering unavailable is named at error level from its third answer in a row, is never given up on, and seals once the archive answers', async () => {
  const doc = await edited(storedDocumentPath('stuck.md'), [[MIB + 1, T0]]);
  let unavailable = true;
  const archive: ArchiveStore = {
    state: 'on',
    put: async (key, bytes, metadata) =>
      unavailable ? ARCHIVE_UNAVAILABLE : fixture.archive.put(key, bytes, metadata),
    head: (key) => fixture.archive.head(key),
    get: (key, range) => fixture.archive.get(key, range),
  };

  const answeredAt: number[] = [];
  let clock = T0;
  for (let pass = 0; pass < 6; pass++) {
    const due = await nextDue();
    if (due === null) throw new Error('nothing is due');
    clock = Math.max(clock, due);
    expect(await passAt(clock, { archive })).toMatchObject({
      outcome: 'backed-off',
      docId: doc.docId,
      cause: 'archive-unavailable',
      backoff: { failures: pass + 1 },
    });
    answeredAt.push(clock);
  }

  expect(answeredAt[2]).toBe(T0 + 90_000);
  expect(
    fixture.errorsNamed(SEAL_FAILED_EVENT).map(({ docId, cause, failures }) => ({
      docId,
      cause,
      failures,
    })),
  ).toEqual(
    [3, 4, 5, 6].map((failures) => ({
      docId: doc.docId,
      cause: 'archive-unavailable',
      failures,
    })),
  );
  expect(fixture.errorsNamed(SEAL_FAILED_EVENT).map(runFieldsOf)).toEqual(
    [3, 4, 5, 6].map((runFailures) => ({
      runFailures,
      runDocuments: 1,
      pacedUntil: null,
      counted: false,
    })),
  );
  expect(await readBlock(doc)).toBeNull();
  expect(fixture.eventsNamed(LOG_BLOCKED_EVENT)).toEqual([]);

  unavailable = false;
  clock = Math.max(clock, (await nextDue()) ?? clock);
  expect(outcomeOf(await passAt(clock, { archive }))).toBe('ran:committed');
  expect(await retryOf(doc)).toBeNull();
  expect(await nextDue()).toBeNull();
});

const SMALL_THRESHOLDS = { pendingBytes: 1, idleMs: MINUTE, idleMinBytes: 1, maxWaitMs: DAY };

function nextDueUnder(thresholds: SealThresholds): Promise<number | null> {
  return fixture.db.transaction((tx) => {
    applySealThresholds(tx, thresholds);
    return readNextSealDue(tx);
  });
}

test('a healthy document behind more failing documents than any fetch bound seals after one try of each, even when their retries come due first', async () => {
  const failing: string[] = [];
  for (let index = 0; index < 70; index++) {
    failing.push(
      (await edited(storedDocumentPath(`failing-${index}.md`), [[16, T0 + index]])).docId,
    );
  }
  const healthy = await edited(storedDocumentPath('healthy.md'), [[16, T0 + 100]]);
  const archive: ArchiveStore = {
    state: 'on',
    put: async (key, bytes, metadata) =>
      failing.some((docId) => key.includes(docId))
        ? ARCHIVE_UNAVAILABLE
        : fixture.archive.put(key, bytes, metadata),
    head: (key) => fixture.archive.head(key),
    get: (key, range) => fixture.archive.get(key, range),
  };

  const SLOW_ANSWER_MS = 20_000;
  let clock = T0 + 100;
  let sealedAfter: number | undefined;
  for (let pass = 1; pass <= 200 && sealedAfter === undefined; pass++) {
    clock = Math.max(clock, (await nextDueUnder(SMALL_THRESHOLDS)) ?? clock);
    const result = await passAt(clock, { archive, thresholds: SMALL_THRESHOLDS });
    if (result.outcome === 'ran' && result.docId === healthy.docId) sealedAfter = pass;
    clock += SLOW_ANSWER_MS;
  }

  expect(sealedAfter).toBe(71);
  const sealed = await sealState(healthy);
  expect(sealed.archivedThrough).toBe(sealed.head);
});

test('a seeded partial outage across always-due documents gives none of them up, and every one seals once the archive answers', async () => {
  const docs = new Map<string, SealDoc>();
  for (let index = 0; index < 6; index++) {
    const doc = await edited(storedDocumentPath(`doc-${index}.md`), [[16, T0 + index]]);
    docs.set(doc.docId, doc);
  }
  const random = mulberry32(0x0ff1ce);
  let outage = true;
  const fails = () => outage && random() < 0.3;
  const archive: ArchiveStore = {
    state: 'on',
    put: async (key, bytes, metadata) =>
      fails() ? ARCHIVE_UNAVAILABLE : fixture.archive.put(key, bytes, metadata),
    head: async (key) => (fails() ? ARCHIVE_UNAVAILABLE : fixture.archive.head(key)),
    get: (key, range) => fixture.archive.get(key, range),
  };

  let clock = T0 + 10;
  let outages = 0;
  let commits = 0;
  for (let pass = 0; pass < 120; pass++) {
    clock = Math.max(clock, (await nextDueUnder(SMALL_THRESHOLDS)) ?? clock);
    const result = await passAt(clock, { archive, thresholds: SMALL_THRESHOLDS });
    if (result.outcome === 'backed-off') outages += 1;
    if (result.outcome !== 'ran') continue;
    commits += 1;
    const doc = docs.get(result.docId);
    if (doc !== undefined) await editAgain(doc, [[16, clock]]);
  }
  expect(outages).toBeGreaterThan(10);
  expect(commits).toBeGreaterThan(10);

  outage = false;
  for (let pass = 0; pass < 40; pass++) {
    const due = await nextDueUnder(SMALL_THRESHOLDS);
    if (due === null) break;
    clock = Math.max(clock, due);
    await passAt(clock, { archive, thresholds: SMALL_THRESHOLDS });
  }

  expect(await nextDueUnder(SMALL_THRESHOLDS)).toBeNull();
  for (const doc of docs.values()) {
    expect(await readBlock(doc)).toBeNull();
    const sealed = await sealState(doc);
    expect(sealed.archivedThrough).toBe(sealed.head);
  }
  expect(fixture.eventsNamed(LOG_BLOCKED_EVENT)).toEqual([]);
});

test('a brain-wide outage gives no document up, and every due document seals once the archive answers', async () => {
  const first = await edited(storedDocumentPath('first.md'), [[MIB + 1, T0]]);
  const second = await edited(storedDocumentPath('second.md'), [[MIB + 1, T0]]);
  const archive = new FaultInjectingArchive(fixture.archive);
  archive.failNext(12);

  let clock = T0;
  for (let pass = 0; pass < 14; pass++) {
    const due = await nextDue();
    if (due === null) break;
    clock = Math.max(clock, due);
    await passAt(clock, { archive });
  }

  expect(await nextDue()).toBeNull();
  expect(await readBlock(first)).toBeNull();
  expect(await readBlock(second)).toBeNull();
  for (const doc of [first, second]) {
    const sealed = await sealState(doc);
    expect(sealed.archivedThrough).toBe(sealed.head);
    expect(await retryOf(doc)).toBeNull();
  }
});

test('a document whose seal throws every time is given up on after repeated errors, and the document pending after it seals meanwhile', async () => {
  const failing = await edited(storedDocumentPath('failing.md'), [[MIB + 1, T0]]);
  const waiting = await edited(storedDocumentPath('waiting.md'), [[MIB + 1, T0 + MINUTE]]);
  const archive = refusingPuts(failing);

  const passes: string[] = [];
  let clock = T0 + MINUTE;
  for (let pass = 0; pass < 4; pass++) {
    const result = await passAt(clock, { archive });
    const name =
      'docId' in result ? (result.docId === failing.docId ? 'failing' : 'waiting') : 'none';
    passes.push(`${name}:${outcomeOf(result)}`);
    if (result.outcome === 'backed-off') clock = result.backoff.retryAt;
  }

  expect(passes).toEqual([
    'failing:backed-off',
    'waiting:ran:committed',
    'failing:backed-off',
    'failing:gave-up',
  ]);
  expect(await readBlock(failing)).toBe('repeated-errors');
  expect((await sealState(failing)).attempts).toEqual([{ starts: 3, unfinished: 0 }]);
  const sealed = await sealState(waiting);
  expect(sealed.archivedThrough).toBe(sealed.head);
  expect(fixture.eventsNamed(SEAL_FAILED_EVENT).map((event) => event.errors)).toEqual([1, 2, 3]);
  expect(fixture.eventsNamed(SEAL_FAILED_EVENT)[2]).toMatchObject({
    docId: failing.docId,
    blockCause: 'repeated-errors',
  });
  expect(fixture.eventsNamed(SEAL_FAILED_EVENT).map(runFieldsOf)).toEqual([
    { runFailures: 1, runDocuments: 1, pacedUntil: null, counted: true },
    { runFailures: 1, runDocuments: 1, pacedUntil: null, counted: true },
    { runFailures: 2, runDocuments: 1, pacedUntil: null, counted: true },
  ]);
  expect(fixture.eventsNamed(LOG_BLOCKED_EVENT)).toEqual([
    expect.objectContaining({ docId: failing.docId, cause: 'repeated-errors', errors: 3 }),
  ]);
});

test('a document that seals starts its error count again, so only consecutive errors give it up', async () => {
  const doc = await edited(storedDocumentPath('flaky.md'), [[MIB + 1, T0]]);
  const answers: ('throw' | 'unavailable')[] = ['throw', 'throw'];
  const archive = refusingPuts(doc, answers);

  const passes: string[] = [];
  let clock = T0;
  const pass = async () => {
    const result = await passAt(clock, { archive });
    if (result.outcome === 'backed-off') {
      passes.push(result.cause === 'seal-error' ? `error ${result.errors}` : result.cause);
      clock = result.backoff.retryAt;
    } else passes.push(outcomeOf(result));
  };
  for (let attempt = 0; attempt < 3; attempt++) await pass();
  await editAgain(doc, [[MIB + 1, clock]]);
  answers.push('throw', 'throw', 'throw');
  for (let attempt = 0; attempt < 3; attempt++) await pass();

  expect(passes).toEqual(['error 1', 'error 2', 'ran:committed', 'error 1', 'error 2', 'gave-up']);
  expect(await readBlock(doc)).toBe('repeated-errors');
});

test('a document whose seal keeps committing incomplete receipts backs off and is then given up on', async () => {
  const doc = await edited(storedDocumentPath('short.md'), [[MIB + 1, T0]]);
  const strayReceipt = () =>
    fixture.db.transaction((tx) => {
      tx.query(
        `INSERT OR IGNORE INTO doc_archive_objects (doc_id, epoch, object_key, archive_timeline,
           attempt_planned_at, kind, from_seq, through_seq, payload_type, fragment_index, fragment_offset,
           payload_total, stored_bytes, uncompressed_bytes, sha256, content_sha256)
         SELECT doc_id, epoch, object_key || '-stray', archive_timeline, attempt_planned_at, kind, from_seq,
           through_seq, payload_type, fragment_index, fragment_offset, payload_total, stored_bytes,
           uncompressed_bytes, sha256, content_sha256
           FROM doc_archive_objects
          WHERE doc_id = ? AND epoch = ? AND committed_at IS NULL AND kind = 'rows'
          LIMIT 1`,
        [doc.docId, doc.epoch],
      );
    });

  const passes: string[] = [];
  const retryAts: number[] = [];
  let clock = T0;
  for (let pass = 0; pass < 3; pass++) {
    const result = await passAt(clock, {
      onStep: async (step) => {
        if (step === 'uploaded') await strayReceipt();
      },
    });
    if (result.outcome === 'backed-off') {
      passes.push(`${result.cause} ${'errors' in result ? result.errors : ''}`);
      clock = result.backoff.retryAt;
      retryAts.push(clock);
    } else passes.push(outcomeOf(result));
  }

  expect(passes).toEqual(['seal-incomplete 1', 'seal-incomplete 2', 'gave-up']);
  expect(await readBlock(doc)).toBe('repeated-errors');
  const { head } = await sealState(doc);
  const shortfall = { failedCheck: 'staged-rows', expected: head, staged: 2 * head };
  const failed = fixture.eventsNamed(SEAL_FAILED_EVENT);
  expect(failed.map(runFieldsOf)).toEqual([
    { runFailures: 1, runDocuments: 1, pacedUntil: null, counted: true },
    { runFailures: 2, runDocuments: 1, pacedUntil: null, counted: true },
    { runFailures: 3, runDocuments: 1, pacedUntil: null, counted: true },
  ]);
  expect(failed).toEqual([
    expect.objectContaining({
      docId: doc.docId,
      epoch: doc.epoch,
      errors: 1,
      failures: 1,
      retryAt: retryAts[0],
      ...shortfall,
    }),
    expect.objectContaining({
      docId: doc.docId,
      epoch: doc.epoch,
      errors: 2,
      failures: 2,
      retryAt: retryAts[1],
      ...shortfall,
    }),
    expect.objectContaining({
      docId: doc.docId,
      epoch: doc.epoch,
      errors: 3,
      blockCause: 'repeated-errors',
      ...shortfall,
    }),
  ]);
  expect(fixture.eventsNamed(LOG_BLOCKED_EVENT)).toEqual([
    expect.objectContaining({ docId: doc.docId, cause: 'repeated-errors', errors: 3 }),
  ]);
});

test('seals fenced out at commit do not count toward too large', async () => {
  const doc = await edited(storedDocumentPath('notes.md'), [[MIB + 1, T0]]);
  const archive = new FaultInjectingArchive(fixture.archive);
  const lease = new SqliteLease({
    db: fixture.db,
    leaseKey: fixture.brainId,
    holderId: fixture.brainId,
    ttlMs: 30_000,
  });
  await lease.acquire();

  for (let fenced = 0; fenced < 4; fenced++) {
    const held = archive.holdNextPut();
    const pass = passAt(T0 + fenced, { archive });
    await held.arrived;
    await lease.acquire();
    held.release();
    expect(outcomeOf(await pass)).toBe('ran:fence-rejected');
  }
  expect((await sealState(doc)).attempts).toEqual([{ starts: 4, unfinished: 0 }]);

  expect(await passAt(T0 + 10, { archive })).toMatchObject({
    outcome: 'ran',
    run: { outcome: 'committed', totals: { adopted: 1 } },
  });
  expect(await readBlock(doc)).toBeNull();
});

function keyframesOf(doc: Pick<SealDoc, 'docId' | 'epoch'>) {
  return fixture.db.transaction((tx) =>
    tx
      .query<{ upto_seq: number }>(
        'SELECT upto_seq FROM doc_keyframes WHERE doc_id = ? AND epoch = ? ORDER BY upto_seq',
        [doc.docId, doc.epoch],
      )
      .rows.map((row) => Number(row.upto_seq)),
  );
}

test('a document whose stored state is over 8 MiB is archived on its first pass rather than deferred', async () => {
  const big = await createSealDoc(fixture, storedDocumentPath('big.md'));
  big.source.clientID = 7;
  await editAgain(big, [[8 * MIB + 1, T0]]);

  expect(await passAt(T0)).toMatchObject({
    outcome: 'ran',
    docId: big.docId,
    run: { outcome: 'committed', attempt: { from: 1, through: 1 } },
  });
  expect(await sealState(big)).toMatchObject({ archivedThrough: 1 });
  expect(await keyframesOf(big)).toEqual([]);
  expect(await retryOf(big)).toBeNull();
  expect(fixture.eventsNamed(LOG_BLOCKED_EVENT)).toEqual([]);
  expect(fixture.errorsNamed(SEAL_FAILED_EVENT)).toEqual([]);
});

test('a document whose seal keeps dying before it finishes is marked too large with an event, and the next pass seals another document', async () => {
  const dying = await edited(storedDocumentPath('dying.md'), [[MIB + 1, T0]]);
  const other = await edited(storedDocumentPath('other.md'), [[MIB + 1, T0 + 1]]);

  for (let crash = 1; crash <= 3; crash++) {
    const { promise: built, resolve: reached } = Promise.withResolvers<void>();
    void passAt(T0 + 10 + crash, {
      onStep: (step) => {
        if (step !== 'attempt-recorded') return;
        reached();
        return new Promise<never>(() => undefined);
      },
    });
    await built;
    expect((await sealState(dying)).attempts).toEqual([{ starts: crash, unfinished: crash }]);
  }

  const marked = await passAt(T0 + 20);
  expect(marked).toMatchObject({
    outcome: 'ran',
    docId: dying.docId,
    run: { outcome: 'too-large' },
  });
  expect(await readBlock(dying)).toBe('too-large');
  expect(fixture.eventsNamed('doclog.blocked')).toEqual([
    expect.objectContaining({
      docId: dying.docId,
      cause: 'too-large',
      unfinishedStarts: 3,
      from: 1,
      through: 1,
    }),
  ]);

  expect(await passAt(T0 + 21)).toMatchObject({
    outcome: 'ran',
    docId: other.docId,
    run: { outcome: 'committed' },
  });
  expect(await nextDue()).toBe(T0 + 20 + DAY);
});

test('the next due time and the due set agree on every document state', async () => {
  const thresholds = { pendingBytes: 300, idleMs: 1_000, idleMinBytes: 100, maxWaitMs: 10_000 };
  const random = mulberry32(0x5ea1);
  for (let round = 0; round < 40; round++) {
    const doc = await createSealDoc(fixture, storedDocumentPath(`round-${round}.md`));
    const base = T0 + round * 100_000;
    let at = base;
    const edits = 1 + Math.floor(random() * 3);
    for (let edit = 0; edit < edits; edit++) {
      at += Math.floor(random() * 3_000);
      await editAgain(doc, [[Math.floor(random() * 200), at]]);
    }
    const due = await nextDueUnder(thresholds);
    if (due === null) throw new Error(`round ${round} has nothing due`);
    const before = await passAt(due - 1, { thresholds });
    const atDue = await passAt(due, { thresholds });
    expect({ round, before: outcomeOf(before), atDue: outcomeOf(atDue) }).toEqual({
      round,
      before: 'idle',
      atDue: 'ran:committed',
    });
  }
});

function readBlock(doc: Pick<SealDoc, 'docId' | 'epoch'>) {
  return fixture.db.transaction((tx) => readLogBlock(tx, doc.docId, doc.epoch));
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function countingArchive(answer: () => 'throw' | 'unavailable' | 'store') {
  const calls = { puts: 0 };
  const archive: ArchiveStore = {
    state: 'on',
    put: async (key, bytes, metadata) => {
      calls.puts += 1;
      const next = answer();
      if (next === 'unavailable') return ARCHIVE_UNAVAILABLE;
      if (next === 'throw') {
        throw Object.assign(new Error('put: Access denied (10002)'), { code: 10002 });
      }
      return fixture.archive.put(key, bytes, metadata);
    },
    head: (key) => fixture.archive.head(key),
    get: (key, range) => fixture.archive.get(key, range),
  };
  return { archive, calls };
}

async function passesUntil(
  until: number,
  archive: ArchiveStore,
  onCommit?: (docId: string, clock: number) => Promise<void>,
): Promise<number> {
  let clock = T0 + 100;
  for (let pass = 0; pass < 2_000; pass++) {
    const due = await nextDueUnder(SMALL_THRESHOLDS);
    if (due === null) break;
    clock = Math.max(clock, due);
    if (clock > until) break;
    const result = await passAt(clock, { archive, thresholds: SMALL_THRESHOLDS });
    if (result.outcome === 'ran' && result.run.outcome === 'committed') {
      await onCommit?.(result.docId, clock);
    }
  }
  return clock;
}

test('a thrown error on every put across many due documents is paced as one cause: none is given up on, and seal attempts stay bounded until the archive works again', async () => {
  const docs: SealDoc[] = [];
  for (let index = 0; index < 20; index++) {
    docs.push(await edited(storedDocumentPath(`doc-${index}.md`), [[16, T0 + index]]));
  }
  let failing = true;
  const { archive, calls } = countingArchive(() => (failing ? 'throw' : 'store'));

  await passesUntil(T0 + DAY, archive);

  expect(calls.puts).toBeLessThanOrEqual(110);
  for (const doc of docs) expect(await readBlock(doc)).toBeNull();
  expect(fixture.eventsNamed(LOG_BLOCKED_EVENT)).toEqual([]);

  failing = false;
  await passesUntil(T0 + 2 * DAY, archive);
  expect(await nextDueUnder(SMALL_THRESHOLDS)).toBeNull();
  for (const doc of docs) {
    const sealed = await sealState(doc);
    expect(sealed.archivedThrough).toBe(sealed.head);
  }
});

test('a total outage across more due documents than one pass handles builds a bounded number of seals while it lasts, names it at error level by the third failure, and seals everything once the archive answers', async () => {
  const docs: SealDoc[] = [];
  for (let index = 0; index < 40; index++) {
    docs.push(await edited(storedDocumentPath(`doc-${index}.md`), [[16, T0 + index]]));
  }
  let down = true;
  const { archive, calls } = countingArchive(() => (down ? 'unavailable' : 'store'));

  await passesUntil(T0 + 60 * MINUTE, archive);

  expect(calls.puts).toBeLessThanOrEqual(12);
  expect(fixture.errorsNamed(SEAL_FAILED_EVENT)[0]).toMatchObject({
    cause: 'archive-unavailable',
    runFailures: 3,
    runDocuments: 3,
    pacedUntil: expect.any(Number),
    counted: false,
  });

  down = false;
  await passesUntil(T0 + 6 * 60 * MINUTE, archive);
  expect(await nextDueUnder(SMALL_THRESHOLDS)).toBeNull();
  for (const doc of docs) {
    expect(await readBlock(doc)).toBeNull();
    const sealed = await sealState(doc);
    expect(sealed.archivedThrough).toBe(sealed.head);
  }
});

test('unavailable answers between thrown errors neither count toward nor reset the error count that gives a document up', async () => {
  const doc = await edited(storedDocumentPath('mixed.md'), [[16, T0]]);
  const answers: ('throw' | 'unavailable')[] = [
    'throw',
    'unavailable',
    'unavailable',
    'throw',
    'throw',
  ];
  const { archive } = countingArchive(() => answers.shift() ?? 'store');

  const outcomes: string[] = [];
  let clock = T0;
  for (let pass = 0; pass < 5; pass++) {
    clock = Math.max(clock, (await nextDueUnder(SMALL_THRESHOLDS)) ?? clock);
    const result = await passAt(clock, { archive, thresholds: SMALL_THRESHOLDS });
    outcomes.push(
      result.outcome === 'backed-off'
        ? result.cause === 'seal-error'
          ? `error ${result.errors}`
          : result.cause
        : result.outcome === 'gave-up'
          ? `gave-up ${result.errors}`
          : outcomeOf(result),
    );
  }

  expect(outcomes).toEqual([
    'error 1',
    'archive-unavailable',
    'archive-unavailable',
    'error 2',
    'gave-up 3',
  ]);
  expect(await readBlock(doc)).toBe('repeated-errors');
});

function scriptedArchive(answerFor: (docId: string) => 'throw' | 'unavailable' | 'store') {
  const calls = { puts: 0 };
  const archive: ArchiveStore = {
    state: 'on',
    put: async (key, bytes, metadata) => {
      calls.puts += 1;
      const docId = key.split('/docs/')[1]?.split('/')[0] ?? '';
      const answer = answerFor(docId);
      if (answer === 'unavailable') return ARCHIVE_UNAVAILABLE;
      if (answer === 'throw') {
        throw Object.assign(new Error('put: Access denied (10002)'), { code: 10002 });
      }
      return fixture.archive.put(key, bytes, metadata);
    },
    head: (key) => fixture.archive.head(key),
    get: (key, range) => fixture.archive.get(key, range),
  };
  return { archive, calls };
}

async function outcomesOf(passes: number, archive: ArchiveStore, from: number) {
  const outcomes: string[] = [];
  let clock = from;
  for (let pass = 0; pass < passes; pass++) {
    const due = await nextDueUnder(SMALL_THRESHOLDS);
    if (due === null) break;
    clock = Math.max(clock, due);
    const result = await passAt(clock, { archive, thresholds: SMALL_THRESHOLDS });
    outcomes.push(
      result.outcome === 'backed-off' && result.cause === 'seal-error'
        ? `error ${result.errors}`
        : result.outcome === 'gave-up'
          ? `gave-up ${result.errors}`
          : outcomeOf(result),
    );
  }
  return { outcomes, clock };
}

test('a document that throws alone after another was given up on is given up on at its own third error', async () => {
  const first = await edited(storedDocumentPath('first.md'), [[16, T0]]);
  const { archive } = scriptedArchive(() => 'throw');
  const before = await outcomesOf(3, archive, T0);
  expect(before.outcomes).toEqual(['error 1', 'error 2', 'gave-up 3']);
  expect(await readBlock(first)).toBe('repeated-errors');

  const second = await edited(storedDocumentPath('second.md'), [[16, before.clock + 1_000]]);
  const after = await outcomesOf(3, archive, before.clock + 1_000);

  expect(after.outcomes).toEqual(['error 1', 'error 2', 'gave-up 3']);
  expect(await readBlock(second)).toBe('repeated-errors');
  const secondFailures = fixture
    .errorsNamed(SEAL_FAILED_EVENT)
    .filter((event) => event.docId === second.docId);
  expect(runFieldsOf(secondFailures[0] ?? {})).toMatchObject({
    runFailures: 1,
    runDocuments: 1,
    counted: true,
  });
});

test('after every document in a run across documents seals, a document that then throws alone is given up on at its third error without pausing the pass', async () => {
  const a = await edited(storedDocumentPath('a.md'), [[16, T0]]);
  const b = await edited(storedDocumentPath('b.md'), [[16, T0 + 1]]);
  let failing = new Set<string>([a.docId, b.docId]);
  const { archive } = scriptedArchive((docId) =>
    failing.has(docId)
      ? docId === a.docId || docId === b.docId
        ? 'unavailable'
        : 'throw'
      : 'store',
  );
  const run = await outcomesOf(2, archive, T0 + 10);
  expect(run.outcomes).toEqual(['backed-off', 'backed-off']);

  failing = new Set();
  const recovered = await outcomesOf(10, archive, run.clock);
  expect(recovered.outcomes).toEqual(['ran:committed', 'ran:committed']);

  const d = await edited(storedDocumentPath('d.md'), [[16, recovered.clock]]);
  failing = new Set([d.docId]);
  const after = await outcomesOf(3, archive, recovered.clock);

  expect(after.outcomes).toEqual(['error 1', 'error 2', 'gave-up 3']);
  expect(await readBlock(d)).toBe('repeated-errors');
});

test('a success ends a run across documents, so the next error of a document still failing in it counts toward giving it up', async () => {
  const thrower = await edited(storedDocumentPath('thrower.md'), [[16, T0]]);
  const unreachable = await edited(storedDocumentPath('unreachable.md'), [[16, T0 + 1]]);
  const healthy = await edited(storedDocumentPath('healthy.md'), [[16, T0 + 2]]);
  const { archive } = scriptedArchive((docId) =>
    docId === thrower.docId ? 'throw' : docId === unreachable.docId ? 'unavailable' : 'store',
  );
  const pass = (at: number) => passAt(at, { archive, thresholds: SMALL_THRESHOLDS });
  expect(await pass(T0 + 10)).toMatchObject({ docId: thrower.docId, errors: 1 });
  expect(await pass(T0 + 20)).toMatchObject({
    docId: unreachable.docId,
    cause: 'archive-unavailable',
  });
  expect(await pass(T0 + 20 + 30_000)).toMatchObject({ outcome: 'ran', docId: healthy.docId });

  const next = await pass(T0 + 20 + 30_001);

  expect(next).toMatchObject({ docId: thrower.docId, cause: 'seal-error', errors: 2 });
  expect(runFieldsOf(fixture.errorsNamed(SEAL_FAILED_EVENT).at(-1) ?? {})).toMatchObject({
    runFailures: 1,
    runDocuments: 1,
    counted: true,
  });
});

test('two documents that keep throwing with nothing else due form one run: neither is given up on, and their seals are paced', async () => {
  const a = await edited(storedDocumentPath('a.md'), [[16, T0]]);
  const b = await edited(storedDocumentPath('b.md'), [[16, T0 + 1]]);
  const { archive, calls } = scriptedArchive(() => 'throw');

  await passesUntil(T0 + DAY, archive);

  expect(await readBlock(a)).toBeNull();
  expect(await readBlock(b)).toBeNull();
  expect(calls.puts).toBeLessThanOrEqual(110);
  const failuresOf = (docId: string) =>
    fixture.errorsNamed(SEAL_FAILED_EVENT).filter((event) => event.docId === docId);
  for (const doc of [a, b]) {
    const failures = failuresOf(doc.docId);
    expect(failures.length).toBeGreaterThanOrEqual(3);
    for (const failure of failures.slice(1)) {
      expect(runFieldsOf(failure)).toMatchObject({ runDocuments: 2, counted: false });
    }
  }
  expect(calls.puts).toBeGreaterThanOrEqual(6);
});

test('a pass that starts while a run across documents is paced waits and makes no archive call', async () => {
  await edited(storedDocumentPath('a.md'), [[16, T0]]);
  await edited(storedDocumentPath('b.md'), [[16, T0 + 1]]);
  const { archive, calls } = scriptedArchive(() => 'unavailable');
  await passAt(T0 + 10, { archive, thresholds: SMALL_THRESHOLDS });
  const paced = await passAt(T0 + 10, { archive, thresholds: SMALL_THRESHOLDS });
  expect(paced).toMatchObject({ outcome: 'backed-off' });
  const putsBefore = calls.puts;

  const waiting = await passAt(T0 + 20, { archive, thresholds: SMALL_THRESHOLDS });

  expect(waiting).toEqual({ outcome: 'waiting', retryAt: T0 + 10 + 30_000 });
  expect(calls.puts).toBe(putsBefore);
});

test('a failure that comes long after the run it would join starts a new run, so it is charged to its own document', async () => {
  const a = await edited(storedDocumentPath('a.md'), [[16, T0]]);
  const b = await edited(storedDocumentPath('b.md'), [[16, T0 + 1]]);
  const { archive } = scriptedArchive((docId) => (docId === a.docId ? 'unavailable' : 'throw'));
  expect(await passAt(T0 + 10, { archive, thresholds: SMALL_THRESHOLDS })).toMatchObject({
    outcome: 'backed-off',
    docId: a.docId,
    cause: 'archive-unavailable',
  });

  const later = await passAt(T0 + 2 * 60 * MINUTE, { archive, thresholds: SMALL_THRESHOLDS });

  expect(later).toMatchObject({
    outcome: 'backed-off',
    docId: b.docId,
    cause: 'seal-error',
    errors: 1,
  });
});

const PARTNER_REMOVALS = [
  {
    removal: 'blocked for another cause',
    remove: (doc: SealDoc) =>
      fixture.db.transaction((tx) => blockLog(tx, doc.docId, doc.epoch, 'gap')),
  },
  {
    removal: 'soft-deleted',
    remove: (doc: SealDoc) =>
      fixture.db.transaction((tx) => {
        tx.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [T0, doc.docId]);
        suspendLogPending(tx, doc.docId);
      }),
  },
  {
    removal: 'given a new epoch',
    remove: (doc: SealDoc) =>
      fixture.db.query('UPDATE docs SET current_epoch = ? WHERE doc_id = ?', [
        'replaced',
        doc.docId,
      ]),
  },
] as const;

const RUN_ORDERS = [
  { order: 'the partner failed last', before: ['error 1', 'error 0'] },
  { order: 'the survivor failed last', before: ['error 1', 'error 0', 'error 1'] },
] as const;

test.each(
  PARTNER_REMOVALS.flatMap((removal) => RUN_ORDERS.map((order) => ({ ...removal, ...order }))),
)(
  'a document left alone in a run across documents is given up on at its own third error once its partner is $removal, when $order',
  async ({ remove, before }) => {
    const survivor = await edited(storedDocumentPath('survivor.md'), [[16, T0]]);
    const partner = await edited(storedDocumentPath('partner.md'), [[16, T0 + 5_000]]);
    const { archive } = scriptedArchive(() => 'throw');
    const run = await outcomesOf(before.length, archive, T0 + 10);
    expect(run.outcomes).toEqual(before);
    expect(runFieldsOf(fixture.errorsNamed(SEAL_FAILED_EVENT)[1] ?? {})).toMatchObject({
      runDocuments: 2,
      counted: false,
    });

    await remove(partner);
    expect(await nextDueUnder(SMALL_THRESHOLDS)).toBe((await retryOf(survivor))?.retryAt);
    const after = await outcomesOf(2, archive, run.clock);

    expect(after.outcomes).toEqual(['error 2', 'gave-up 3']);
    expect(await readBlock(survivor)).toBe('repeated-errors');
  },
);

test('a document that has not failed waits behind documents that have already failed for at most one paced wait, however many there are', async () => {
  for (let index = 0; index < 5; index++)
    await edited(storedDocumentPath(`failing-${index}.md`), [[16, T0 + index]]);
  let healthy: SealDoc | undefined;
  const { archive } = scriptedArchive((docId) =>
    docId === healthy?.docId ? 'store' : 'unavailable',
  );
  const failingUntil = await passesUntil(T0 + 2 * 60 * MINUTE, archive);

  const editedAt = failingUntil + 1;
  healthy = await edited(storedDocumentPath('healthy.md'), [[16, editedAt]]);
  let sealedAt = Number.POSITIVE_INFINITY;
  await passesUntil(editedAt + 2 * 60 * MINUTE, archive, async (docId, clock) => {
    if (docId === healthy?.docId) sealedAt = Math.min(sealedAt, clock);
  });

  expect(sealedAt - editedAt).toBeLessThanOrEqual(15 * MINUTE);
});

test('a document that has not failed waits one paced wait for each document due before it that fails on its first try, the waits doubling from 30 seconds to 15 minutes', async () => {
  const untried = new Set<string>();
  for (let index = 0; index < 8; index++) {
    untried.add(
      (await edited(storedDocumentPath(`untried-${index}.md`), [[16, T0 + index]])).docId,
    );
  }
  const healthy = await edited(storedDocumentPath('healthy.md'), [[16, T0 + 8]]);
  const { archive } = scriptedArchive((docId) => (untried.has(docId) ? 'unavailable' : 'store'));
  let sealedAt = Number.POSITIVE_INFINITY;

  await passesUntil(T0 + 2 * 60 * MINUTE, archive, async (docId, clock) => {
    if (docId === healthy.docId) sealedAt = Math.min(sealedAt, clock);
  });

  expect(sealedAt - (T0 + 100)).toBe((30 + 60 + 120 + 240 + 480 + 900 + 900) * 1_000);
});

test('a lone document retried a little late at its backoff ceiling keeps one run, so its run failures keep counting', async () => {
  await edited(storedDocumentPath('stuck.md'), [[16, T0]]);
  const { archive } = scriptedArchive(() => 'unavailable');

  let clock = T0;
  for (let pass = 0; pass < 10; pass++) {
    clock = Math.max(clock, ((await nextDueUnder(SMALL_THRESHOLDS)) ?? clock) + 1_000);
    await passAt(clock, { archive, thresholds: SMALL_THRESHOLDS });
  }

  expect(fixture.errorsNamed(SEAL_FAILED_EVENT).map(({ runFailures }) => runFailures)).toEqual([
    3, 4, 5, 6, 7, 8, 9, 10,
  ]);
});

function holdOf(doc: Pick<SealDoc, 'docId' | 'epoch'>) {
  return fixture.db.transaction((tx) => {
    const row = tx.query<{
      block_cause: string | null;
      block_retry_at: number | null;
      block_repeats: number;
    }>(
      'SELECT block_cause, block_retry_at, block_repeats FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
      [doc.docId, doc.epoch],
    ).rows[0];
    return {
      cause: row?.block_cause ?? null,
      retryAt: row?.block_retry_at == null ? null : Number(row.block_retry_at),
      repeats: Number(row?.block_repeats ?? 0),
    };
  });
}

async function dieAt(at: number): Promise<void> {
  const { promise: recorded, resolve: reached } = Promise.withResolvers<string>();
  const ended = passAt(at, {
    onStep: (step) => {
      if (step !== 'attempt-recorded') return;
      reached('died');
      return new Promise<never>(() => undefined);
    },
  }).then(outcomeOf);
  expect(await Promise.race([recorded, ended])).toBe('died');
}

describe('a block from crashes or repeated errors backs off instead of persisting', () => {
  test('a too-large document wakes a day after it was marked, retries with no unfinished starts, and its seal resets the backoff', async () => {
    const doc = await edited(storedDocumentPath('dying.md'), [[MIB + 1, T0]]);
    for (let crash = 1; crash <= 3; crash++) await dieAt(T0 + crash);
    const markedAt = T0 + 10;
    expect(await passAt(markedAt)).toMatchObject({ outcome: 'ran', run: { outcome: 'too-large' } });
    expect(await holdOf(doc)).toEqual({ cause: 'too-large', retryAt: markedAt + DAY, repeats: 1 });
    expect(await nextDue()).toBe(markedAt + DAY);
    expect(await passAt(markedAt + DAY - 1)).toEqual({ outcome: 'idle' });

    expect(await passAt(markedAt + DAY)).toMatchObject({
      outcome: 'ran',
      docId: doc.docId,
      run: { outcome: 'committed' },
    });
    expect(await holdOf(doc)).toEqual({ cause: null, retryAt: null, repeats: 0 });
  });

  test('a too-large document that keeps dying after each wake waits twice as long each time', async () => {
    const doc = await edited(storedDocumentPath('dying.md'), [[MIB + 1, T0]]);
    let at = T0;
    const waits: number[] = [];
    for (let block = 0; block < 3; block++) {
      for (let crash = 0; crash < 3; crash++) await dieAt(++at);
      at += 1;
      expect(await passAt(at)).toMatchObject({ run: { outcome: 'too-large' } });
      const { retryAt } = await holdOf(doc);
      waits.push((retryAt ?? at) - at);
      at = retryAt ?? at;
    }
    expect(waits).toEqual([DAY, 2 * DAY, 4 * DAY]);
  });

  test('a document given up on after repeated errors wakes a day later and seals once the archive answers', async () => {
    const doc = await edited(storedDocumentPath('failing.md'), [[MIB + 1, T0]]);
    const archive = refusingPuts(doc);
    let clock = T0;
    let result = await passAt(clock, { archive });
    while (result.outcome === 'backed-off') {
      clock = result.backoff.retryAt;
      result = await passAt(clock, { archive });
    }
    expect(result.outcome).toBe('gave-up');
    expect(await holdOf(doc)).toEqual({
      cause: 'repeated-errors',
      retryAt: clock + DAY,
      repeats: 1,
    });
    expect(await nextDue()).toBe(clock + DAY);

    expect(await passAt(clock + DAY)).toMatchObject({
      outcome: 'ran',
      run: { outcome: 'committed' },
    });
    expect(await holdOf(doc)).toEqual({ cause: null, retryAt: null, repeats: 0 });
  });

  test('a document woken from repeated errors backs off when it next fails in a fresh shared run', async () => {
    const held = await edited(storedDocumentPath('held.md'), [[MIB + 1, T0]]);
    let clock = T0;
    let result = await passAt(clock, { archive: refusingPuts(held) });
    while (result.outcome === 'backed-off') {
      clock = result.backoff.retryAt;
      result = await passAt(clock, { archive: refusingPuts(held) });
    }
    expect(result.outcome).toBe('gave-up');
    const wake = clock + DAY;
    const other = await edited(storedDocumentPath('other.md'), [[MIB + 1, clock]]);
    const { archive } = scriptedArchive(() => 'throw');
    expect(await passAt(wake - 1, { archive })).toMatchObject({
      outcome: 'backed-off',
      docId: other.docId,
    });

    expect(await passAt(wake, { archive })).toMatchObject({
      outcome: 'backed-off',
      docId: held.docId,
    });
    expect(await readBlock(held)).toBeNull();
  });

  test('a document woken from repeated errors that fails again on its own is held twice as long', async () => {
    const held = await edited(storedDocumentPath('held.md'), [[MIB + 1, T0]]);
    const archive = refusingPuts(held);
    let clock = T0;
    let result = await passAt(clock, { archive });
    while (result.outcome === 'backed-off') {
      clock = result.backoff.retryAt;
      result = await passAt(clock, { archive });
    }
    expect(result.outcome).toBe('gave-up');
    const wake = clock + DAY;

    expect(await passAt(wake, { archive })).toMatchObject({ outcome: 'gave-up' });
    expect(await holdOf(held)).toEqual({
      cause: 'repeated-errors',
      retryAt: wake + 2 * DAY,
      repeats: 2,
    });
  });

  test.each(['gap', 'verify-failed', 'archive-conflict'] as const)(
    'a %s block never wakes on its own',
    async (cause) => {
      const doc = await edited(storedDocumentPath('held.md'), [[MIB + 1, T0]]);
      await fixture.db.transaction((tx) => blockLog(tx, doc.docId, doc.epoch, cause));

      expect(await nextDue()).toBeNull();
      expect(await passAt(T0 + 365 * DAY)).toEqual({ outcome: 'idle' });
      expect(await holdOf(doc)).toEqual({ cause, retryAt: null, repeats: 0 });
    },
  );

  test('documents that keep throwing together are given up on only once their shared failure has lasted 24 hours', async () => {
    const a = await edited(storedDocumentPath('a.md'), [[16, T0]]);
    const b = await edited(storedDocumentPath('b.md'), [[16, T0 + 1]]);
    const { archive } = scriptedArchive(() => 'throw');

    await passesUntil(T0 + DAY - MINUTE, archive);
    expect(await readBlock(a)).toBeNull();
    expect(await readBlock(b)).toBeNull();

    await passesUntil(T0 + 2 * DAY, archive);
    expect(await readBlock(a)).toBe('repeated-errors');
    expect(await readBlock(b)).toBe('repeated-errors');
    expect(
      fixture
        .errorsNamed(SEAL_FAILED_EVENT)
        .some((event) => event.runDocuments === 2 && event.counted === true),
    ).toBe(true);
  });
});
