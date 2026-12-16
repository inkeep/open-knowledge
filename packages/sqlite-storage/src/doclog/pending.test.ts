import { randomUUID } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type DocId,
  type DocMutationAttribution,
  type LeaseHandle,
  parseDocId,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { MemoryArchive } from '../archive/memory-archive.test-helper.ts';
import { sealBrainImport } from '../brain-import/apply.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from '../brain-storage.ts';
import type { BrainTransaction } from '../db/contract.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { UNATTRIBUTED } from '../db/writer-attribution.ts';
import {
  type AppendInput,
  StaleLineageAppendError,
  UpdateAppender,
} from '../persistence/append.ts';
import { sqlDeletedDoc, sqlRestoreDoc, sqlReviveDocAt } from '../registry/catalog/statements.ts';
import { appendLogRowAtSeq, appendLogUpdate } from './append.ts';
import { DEFAULT_ARCHIVE_SEAL_SETTINGS, sealArchive } from './archive-seal.ts';
import { DEFAULT_SEAL_THRESHOLDS, type SealThresholds } from './archive-settings.ts';
import { blockLog, holdLog, type LogBlockCause } from './log-state.ts';
import { type LogPending, readDueLogs, readLogPending, recomputeLogPending } from './pending.ts';
import { applySealThresholds } from './seal-thresholds.ts';

const T0 = Date.UTC(2026, 9, 13, 9, 0, 0);
const KIB = 1024;
const MIB = 1024 * KIB;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ATTRIBUTION: DocMutationAttribution = {
  actor: 'agent-test',
  session: 'session-test',
  summary: undefined,
};

let db: NodeBrainDb;
let storage: BrainStorageBundle;
let lease: LeaseHandle;
let appender: UpdateAppender;
let brainId: string;

beforeEach(async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.setSystemTime(T0);
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  await thresholdsSet(DEFAULT_SEAL_THRESHOLDS);
  brainId = randomUUID();
  storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
  });
  lease = await storage.lease.acquire();
  appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
});

afterEach(async () => {
  appender.destroy();
  await storage.collaborationPersistence.drain?.(5000);
  await lease.release();
  db.close();
});

interface Lineage {
  readonly doc: DocId;
  readonly epoch: string;
}

async function created(name: DocumentPath): Promise<Lineage> {
  const result = await storage.docRegistry.create(name);
  if (!result.ok) throw new Error(`create ${name} failed: ${result.reason}`);
  const lineage = storage.docRegistry.lookupForLoad(name);
  if (!lineage) throw new Error(`no lineage for ${name}`);
  return { doc: lineage.id, epoch: lineage.epoch };
}

function row(lineage: Lineage, bytes: number, at: number): AppendInput {
  return {
    epoch: lineage.epoch,
    bytes: new Uint8Array(bytes),
    metadata: {
      actor: 'agent-test',
      session: 'session-test',
      onBehalfOf: null,
      workspace: brainId,
      doc: lineage.doc,
      timestamp: at,
      summary: undefined,
    },
  };
}

async function logged(lineage: Lineage, rows: readonly (readonly [bytes: number, at: number])[]) {
  await db.transaction((tx) => {
    for (const [bytes, at] of rows)
      appendLogUpdate(tx, {
        docId: lineage.doc,
        epoch: lineage.epoch,
        bytes: new Uint8Array(bytes),
        principal: 'person-1',
        session: 'session-test',
        brainId,
        actorTimestamp: at,
      });
  });
}

function pendingOf(lineage: Lineage): Promise<LogPending | null> {
  return db.transaction((tx) => readLogPending(tx, lineage.doc, lineage.epoch));
}

function recomputedPendingOf(lineage: Lineage): Promise<LogPending | null> {
  return db.transaction((tx) => {
    recomputeLogPending(tx, lineage.doc, lineage.epoch, T0 + DAY);
    return readLogPending(tx, lineage.doc, lineage.epoch);
  });
}

function thresholdsSet(thresholds: SealThresholds): Promise<void> {
  return db.transaction((tx) => applySealThresholds(tx, thresholds));
}

function dueAt(now: number) {
  return db.transaction((tx) =>
    readDueLogs(tx, now, 100).map((due) => ({ doc: due.docId, epoch: due.epoch })),
  );
}

function sealedThrough(lineage: Lineage, seq: number): Promise<void> {
  return db.transaction((tx) => {
    tx.query('UPDATE doc_log_state SET archived_through = ? WHERE doc_id = ? AND epoch = ?', [
      seq,
      lineage.doc,
      lineage.epoch,
    ]);
    recomputeLogPending(tx, lineage.doc, lineage.epoch, T0 + DAY);
  });
}

describe('every insert path keeps the pending record equal to its rows', () => {
  test('appender batches add their bytes and widen the pending time range', async () => {
    const notes = await created(storedDocumentPath('notes.md'));
    await appender.appendBatch([row(notes, 300, T0 + 20), row(notes, 200, T0 + 5)]);
    await appender.appendBatch([row(notes, 50, T0 + 90)]);

    expect(await pendingOf(notes)).toEqual({ bytes: 550, since: T0 + 5, lastEditAt: T0 + 90 });
    expect(await recomputedPendingOf(notes)).toEqual(await pendingOf(notes));
  });

  test('atomic multi-document appends record each document separately', async () => {
    const notes = await created(storedDocumentPath('notes.md'));
    const guide = await created(storedDocumentPath('guide.md'));
    await appender.appendAtomic([
      row(guide, 40, T0 + 1),
      row(notes, 70, T0 + 2),
      row(guide, 10, T0 + 3),
    ]);

    expect(await pendingOf(guide)).toEqual({ bytes: 50, since: T0 + 1, lastEditAt: T0 + 3 });
    expect(await pendingOf(notes)).toEqual({ bytes: 70, since: T0 + 2, lastEditAt: T0 + 2 });
    expect(await recomputedPendingOf(guide)).toEqual(await pendingOf(guide));
  });

  test('a document created with content starts pending with its first row', async () => {
    const seed = new Y.Doc();
    seed.getText('source').insert(0, '# Seeded\n');
    const update = Y.encodeStateAsUpdate(seed);
    seed.destroy();
    const result = await storage.docRegistry.createSeeded(
      storedDocumentPath('seeded.md'),
      ATTRIBUTION,
      update,
    );
    if (!result.ok) throw new Error(`createSeeded failed: ${result.reason}`);
    const seeded = await lineageOf(storedDocumentPath('seeded.md'));

    expect(await pendingOf(seeded)).toEqual({
      bytes: update.byteLength,
      since: T0,
      lastEditAt: T0,
    });
    expect(await recomputedPendingOf(seeded)).toEqual(await pendingOf(seeded));
  });
});

async function lineageOf(name: DocumentPath): Promise<Lineage> {
  const lineage = storage.docRegistry.lookupForLoad(name);
  if (!lineage) throw new Error(`no lineage for ${name}`);
  return { doc: lineage.id, epoch: lineage.epoch };
}

test('an import holds its rows out of the pending record until it seals, and the seal makes its live documents pending', async () => {
  const imported = await created(storedDocumentPath('imported.md'));
  const removed = await created(storedDocumentPath('removed.md'));
  const future = await created(storedDocumentPath('future.md'));
  const futureTime = Date.parse('9999-12-31T23:59:59.999Z');
  await db.transaction((tx) => {
    for (const [lineage, seq, totalBytes, at] of [
      [imported, 1, 900_000, T0 - 3 * DAY],
      [imported, 2, 12, T0 - 2 * DAY],
      [removed, 1, 40, T0 - 4 * DAY],
      [future, 1, 10, futureTime],
    ] as const) {
      const appended = appendLogRowAtSeq(tx, {
        docId: lineage.doc,
        epoch: lineage.epoch,
        seq,
        bytes0: new Uint8Array(Math.min(totalBytes, 16)),
        totalBytes,
        chunkCount: 1,
        session: 'import',
        brainId,
        actorTimestamp: at,
        summary: null,
        attribution: UNATTRIBUTED,
      });
      expect(appended).toEqual({ ok: true });
    }
    tx.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [T0 - DAY, removed.doc]);
  });

  expect(await pendingOf(imported)).toBeNull();
  expect(await dueAt(T0 + 7 * DAY)).toEqual([]);
  expect(
    (
      await db.query<{ live_bytes: number }>(
        'SELECT live_bytes FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
        [imported.doc, imported.epoch],
      )
    ).rows,
  ).toEqual([{ live_bytes: 900_012 }]);

  await db.transaction((tx) => sealBrainImport(tx, { brainId, now: T0 }));

  expect(await pendingOf(imported)).toEqual({
    bytes: 900_012,
    since: T0 - 3 * DAY,
    lastEditAt: T0 - 2 * DAY,
  });
  expect(await pendingOf(removed)).toBeNull();
  expect(await dueAt(T0)).toEqual([imported]);
  expect(await pendingOf(future)).toEqual({ bytes: 10, since: T0, lastEditAt: T0 });
  expect(await dueAt(T0 + DAY)).toContainEqual(future);
  const stored = await db.query('SELECT actor_timestamp FROM doc_updates WHERE doc_id = ?', [
    future.doc,
  ]);
  expect(stored.rows).toEqual([{ actor_timestamp: futureTime }]);
});

test.each([false, true])(
  'a partial seal keeps the original deadline for a future-dated tail (live edit %s)',
  async (liveEdit) => {
    const notes = await created(storedDocumentPath('notes.md'));
    await logged(notes, [
      [10, T0 + 10 * DAY],
      [11, T0 + 11 * DAY],
    ]);
    await db.transaction((tx) => sealBrainImport(tx, { brainId, now: T0 }));
    const latest = liveEdit ? T0 + 60 * MINUTE : T0;
    if (liveEdit) await logged(notes, [[12, latest]]);
    expect(await dueAt(T0 + DAY)).toEqual([notes]);
    const result = await sealArchive({
      db,
      archive: new MemoryArchive(),
      leaseKey: brainId,
      docId: notes.doc,
      epoch: notes.epoch,
      now: () => T0 + DAY,
      settings: { ...DEFAULT_ARCHIVE_SEAL_SETTINGS, maxAttemptRows: 1 },
    });
    expect(result).toMatchObject({ outcome: 'committed', attempt: { through: 1 } });
    expect(await pendingOf(notes)).toEqual({
      bytes: liveEdit ? 23 : 11,
      since: T0,
      lastEditAt: latest,
    });
    expect(await dueAt(T0 + DAY)).toEqual([notes]);
  },
);

test.each(['restore', 'revive'])(
  'resuming a future edit on %s starts its wait now',
  async (action) => {
    const path = storedDocumentPath('notes.md');
    const notes = await created(path);
    await logged(notes, [[10, T0 + 10 * DAY]]);
    const removed = await storage.docRegistry.delete({
      scope: 'doc',
      path,
      attribution: ATTRIBUTION,
    });
    expect(removed.ok).toBe(true);
    const ctx = { brainId, now: () => T0 + 1 };
    await db.transaction((tx) => {
      if (action === 'restore') return sqlRestoreDoc(ctx, tx, notes.doc);
      const deleted = sqlDeletedDoc(ctx, tx, notes.doc);
      if (!deleted) throw new Error('missing deleted document');
      sqlReviveDocAt(ctx, tx, deleted, {
        parentFolderId: null,
        leaf: path,
        path,
        attribution: ATTRIBUTION,
      });
    });
    expect(await pendingOf(notes)).toEqual({ bytes: 10, since: T0 + 1, lastEditAt: T0 + 1 });
  },
);

test('rows appended while a seal is in flight stay pending after its commit recomputes the record', async () => {
  const notes = await created(storedDocumentPath('notes.md'));
  await logged(notes, [
    [100, T0],
    [100, T0 + 1],
    [100, T0 + 2],
  ]);
  const result = await sealArchive({
    db,
    archive: new MemoryArchive(),
    leaseKey: brainId,
    docId: notes.doc,
    epoch: notes.epoch,
    now: () => T0 + DAY,
    onStep: async (step) => {
      if (step === 'uploaded') {
        await logged(notes, [
          [7, T0 + 30],
          [9, T0 + 40],
        ]);
      }
    },
  });
  expect(result).toMatchObject({ outcome: 'committed', attempt: { through: 3 } });

  expect(await pendingOf(notes)).toEqual({ bytes: 16, since: T0 + 30, lastEditAt: T0 + 40 });

  await sealedThrough(notes, 5);

  expect(await pendingOf(notes)).toBeNull();
});

describe('a live, unblocked document is due by size, idleness or age, and not otherwise', () => {
  test.each([
    { trigger: 'size', rows: [[MIB, T0]], now: T0, due: true },
    { trigger: 'size', rows: [[MIB - 1, T0]], now: T0, due: false },
    {
      trigger: 'size',
      rows: [
        [MIB / 2, T0],
        [MIB / 2, T0 + 5],
      ],
      now: T0 + 5,
      due: true,
    },
    { trigger: 'idle', rows: [[64 * KIB, T0]], now: T0 + MINUTE, due: true },
    { trigger: 'idle', rows: [[64 * KIB, T0]], now: T0 + MINUTE - 1, due: false },
    { trigger: 'idle', rows: [[64 * KIB - 1, T0]], now: T0 + MINUTE, due: false },
    {
      trigger: 'idle',
      rows: [
        [32 * KIB, T0],
        [32 * KIB, T0 + MINUTE],
      ],
      now: T0 + MINUTE + 1,
      due: false,
    },
    { trigger: 'age', rows: [[1, T0]], now: T0 + DAY, due: true },
    {
      trigger: 'age',
      rows: [
        [1, T0],
        [1, T0 + DAY - 1],
      ],
      now: T0 + DAY,
      due: true,
    },
    { trigger: 'age', rows: [[1, T0]], now: T0 + DAY - 1, due: false },
  ] as const)('$trigger trigger case $#: due $due', async ({ rows, now, due }) => {
    const notes = await created(storedDocumentPath('notes.md'));
    await logged(notes, rows);

    expect(await dueAt(now)).toEqual(due ? [notes] : []);
  });

  test('a document with nothing pending is never due', async () => {
    const empty = await created(storedDocumentPath('empty.md'));
    const sealed = await created(storedDocumentPath('sealed.md'));
    await logged(sealed, [[2 * MIB, T0]]);
    await sealedThrough(sealed, 1);

    expect(await pendingOf(empty)).toBeNull();
    expect(await dueAt(T0 + 2 * DAY)).toEqual([]);
  });

  test('due documents come oldest pending first, up to the limit', async () => {
    const newer = await created(storedDocumentPath('newer.md'));
    const older = await created(storedDocumentPath('older.md'));
    const quiet = await created(storedDocumentPath('quiet.md'));
    await logged(newer, [[MIB, T0 + 10]]);
    await logged(older, [[MIB, T0 + 5]]);
    await logged(quiet, [[10, T0 + 20]]);

    expect(await dueAt(T0 + 30)).toEqual([older, newer]);
    expect(
      await db.transaction((tx) => readDueLogs(tx, T0 + 30, 1).map((due) => due.docId)),
    ).toEqual([older.doc]);
  });

  test('an environment can set its own thresholds', async () => {
    const notes = await created(storedDocumentPath('notes.md'));
    await logged(notes, [[10, T0]]);
    const tight: SealThresholds = { pendingBytes: 10, idleMs: 1, idleMinBytes: 1, maxWaitMs: 1 };

    expect(await dueAt(T0)).toEqual([]);
    await thresholdsSet(tight);
    expect(await dueAt(T0)).toEqual([notes]);
  });
});

describe('soft delete suspends the pending record and restore recomputes it', () => {
  test('a deleted document is never due, and restoring it brings back its pending rows', async () => {
    const notes = await created(storedDocumentPath('notes.md'));
    await logged(notes, [
      [MIB, T0],
      [MIB, T0 + 1],
    ]);
    expect(await dueAt(T0 + 1)).toEqual([notes]);

    const deleted = await storage.docRegistry.delete({
      scope: 'doc',
      path: storedDocumentPath('notes.md'),
      attribution: ATTRIBUTION,
    });
    expect(deleted.ok).toBe(true);

    expect(await pendingOf(notes)).toBeNull();
    expect(await dueAt(T0 + 2 * DAY)).toEqual([]);

    await expect(appender.appendBatch([row(notes, 3 * MIB, T0 + 2)])).rejects.toBeInstanceOf(
      StaleLineageAppendError,
    );
    expect(await pendingOf(notes)).toBeNull();

    await logged(notes, [[3 * MIB, T0 + 2]]);
    expect(await pendingOf(notes)).not.toBeNull();
    expect(await dueAt(T0 + 2 * DAY)).toEqual([]);

    await db.transaction((tx) => {
      sqlRestoreDoc({ brainId, now: () => T0 + 3 }, tx, parseDocId(notes.doc));
    });

    expect(await pendingOf(notes)).toEqual({ bytes: 5 * MIB, since: T0, lastEditAt: T0 + 2 });
    expect(await dueAt(T0 + 3)).toEqual([notes]);
  });

  test('deleting a folder suspends every document inside it', async () => {
    await storage.docRegistry.createFolder({ path: 'team', attribution: ATTRIBUTION });
    const plan = await created(storedDocumentPath('team/plan.md'));
    const notes = await created(storedDocumentPath('team/notes.md'));
    const outside = await created(storedDocumentPath('outside.md'));
    for (const lineage of [plan, notes, outside]) await logged(lineage, [[MIB, T0]]);

    const deleted = await storage.docRegistry.delete({
      scope: 'subtree',
      path: 'team',
      attribution: ATTRIBUTION,
    });
    expect(deleted.ok).toBe(true);

    expect(await pendingOf(plan)).toBeNull();
    expect(await pendingOf(notes)).toBeNull();
    expect(await dueAt(T0)).toEqual([outside]);
  });
});

test.each<LogBlockCause>(['gap', 'verify-failed', 'too-large', 'archive-conflict'])(
  'a document blocked by %s is never due, whatever it has pending',
  async (cause) => {
    const notes = await created(storedDocumentPath('notes.md'));
    await logged(notes, [[2 * MIB, T0]]);
    await db.transaction((tx) => blockAs(tx, notes.doc, notes.epoch, cause));

    expect(await pendingOf(notes)).toEqual({ bytes: 2 * MIB, since: T0, lastEditAt: T0 });
    expect(await dueAt(T0 + 2 * DAY)).toEqual([]);
  },
);

test('the due query reads the pending indexes, not every document', async () => {
  const plan = await db.transaction((tx) => {
    const statements: { text: string; params: readonly unknown[] }[] = [];
    const observed: BrainTransaction = {
      query(text, params = []) {
        statements.push({ text, params });
        return tx.query(text, params);
      },
      wrote: (entity) => tx.wrote(entity),
      nested: (body) => tx.nested(body),
    };
    readDueLogs(observed, T0, 1);
    const due = statements.find((statement) => statement.text.includes('FROM doc_log_state s'));
    if (!due) throw new Error('readDueLogs issued no statement over doc_log_state');
    return tx.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${due.text}`, due.params).rows;
  });
  const stateAccess = plan
    .map((step) => step.detail)
    .filter((detail) => /^(SCAN|SEARCH) s\b/.test(detail));

  expect(stateAccess.length).toBeGreaterThan(0);
  for (const access of stateAccess) expect(access).toContain('doc_log_state_seal_due_at_idx');
});

function blockAs(tx: BrainTransaction, docId: DocId, epoch: string, cause: LogBlockCause): void {
  if (cause === 'too-large' || cause === 'repeated-errors') holdLog(tx, docId, epoch, cause, 0);
  else blockLog(tx, docId, epoch, cause);
}
