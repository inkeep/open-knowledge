import { randomUUID } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type DocId,
  StagedPublicationUnsettledError,
  StagedTargetChangedError,
  type StagedWritesCommit,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { NULL_ARCHIVE } from '../archive/archive.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { ArchivedReadGate } from '../doclog/archived-reads.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from '../registry/registry.ts';
import { type AppendRetryTuning, SegmentRefusedError, UpdateAppender } from './append.ts';
import {
  type AppendedConsumer,
  createSqlitePersistence,
  type StagedWritePublisher,
} from './persistence.ts';

interface Segment {
  readonly docId: DocId;
  readonly epoch: string;
}

const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
const full = Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
const invalid = Object.assign(new Error('CHECK constraint failed'), {
  code: 'SQLITE_CONSTRAINT_CHECK',
});

let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let brainId: string;
let liveAppender: UpdateAppender | undefined;

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({ db, brainId });
});

afterEach(() => {
  vi.restoreAllMocks();
  liveAppender?.destroy();
  liveAppender = undefined;
  db.close();
});

function retryingPersistence(
  retry: AppendRetryTuning = {},
  stagedWritePublisher?: StagedWritePublisher,
) {
  const wakes: Array<() => void> = [];
  const parkSleep = () =>
    new Promise<void>((resolve) => {
      wakes.push(resolve);
    });
  const appender = new UpdateAppender({
    db,
    fence: { assertFenceTokenSync: () => undefined },
    retry: {
      hotAttempts: 2,
      sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      backoffMs: () => 20,
      parkSleep,
      ...retry,
    },
  });
  liveAppender = appender;
  const recordAppend = vi.fn<AppendedConsumer['recordAppend']>(async () => {});
  const persistence = createSqlitePersistence({
    archivedReads: new ArchivedReadGate(),
    archive: NULL_ARCHIVE,
    db,
    registry,
    write: { appender, brainId, appendedConsumers: [{ recordAppend }], stagedWritePublisher },
  });
  return {
    appender,
    persistence,
    recordAppend,
    wakeParkLoops: () => {
      for (const wake of wakes.splice(0)) wake();
    },
  };
}

async function createdSegment(name: DocumentPath): Promise<Segment> {
  const created = await registry.create(name);
  if (!created.ok) throw new Error(`create ${name} failed: ${created.reason}`);
  const epoch = registry.currentEpochForPath(name);
  if (epoch === undefined) throw new Error(`no epoch for ${name}`);
  return { docId: created.id, epoch };
}

function appendTo(target: UpdateAppender, segment: Segment, text: string) {
  const source = new Y.Doc();
  source.getText('source').insert(0, text);
  const bytes = Y.encodeStateAsUpdate(source);
  source.destroy();
  return appendBytes(target, segment, bytes);
}

function appendBytes(target: UpdateAppender, segment: Segment, bytes: Uint8Array) {
  return target.append({
    epoch: segment.epoch,
    bytes,
    metadata: {
      actor: 'editor',
      session: 'session',
      workspace: brainId,
      doc: segment.docId,
      timestamp: Date.now(),
      summary: undefined,
    },
  });
}

type Rig = ReturnType<typeof retryingPersistence>;

test('a partial editor settlement survives a refused shell append and replays under the residual actor', async ({
  onTestFinished,
}) => {
  const { appender, persistence } = retryingPersistence({}, () => undefined);
  const name = storedDocumentPath('publication.md');
  const { docId, epoch } = await createdSegment(name);
  await appendTo(appender, { docId, epoch }, 'Base.\n');
  const resident = new Y.Doc();
  const staged = new Y.Doc();
  onTestFinished(() => {
    staged.destroy();
    resident.destroy();
  });
  const load = persistence.extension.onLoadDocument;
  if (!load) throw new Error('the SQLite load extension is missing');
  await load({ document: resident, documentName: name } as unknown as Parameters<typeof load>[0]);
  Y.applyUpdate(staged, Y.encodeStateAsUpdate(resident));
  const source = staged.getText('source');
  source.insert(source.length, '\nShell.\n');
  const editorFailure = new Error('editor settlement failed after updating source');
  const uncaptured: { name: DocumentPath; source: string | undefined }[] = [];
  const commit: StagedWritesCommit = {
    writes: [
      {
        documentName: name,
        update: Y.encodeStateAsUpdate(staged, Y.encodeStateVector(resident)),
        residentWriter: {
          documentName: name,
          document: resident,
          epoch,
          settle: () => {
            const live = resident.getText('source');
            if (live.toString().startsWith('Peer.')) return true;
            live.insert(0, 'Peer.\n\n');
            throw editorFailure;
          },
          publish: (apply) =>
            apply({
              source: 'local',
              skipStoreHooks: true,
              context: { origin: 'agent-write', paired: true },
            }),
        },
      },
    ],
    attribution: { actor: 'agent-shell', session: 'shell-session', summary: undefined },
    command: 'shell publication attempt',
    duplicateSince: 0,
    residentDocument: async () => resident,
    reserveResidentWriters: async () => () => {},
    onUncaptured: (documentPath, document) => {
      uncaptured.push({ name: documentPath, source: document?.getText('source').toString() });
    },
  };
  const append = persistence.commitStagedWrites;
  if (!append) throw new Error('the staged SQLite appender is missing');
  await db.query(`CREATE TRIGGER refuse_peer BEFORE INSERT ON doc_updates
    WHEN NEW.session = 'residual-derive'
    BEGIN SELECT RAISE(ABORT, 'fixture refused the residual append'); END`);
  const refusal = await append(commit).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(StagedPublicationUnsettledError);
  if (!(refusal instanceof StagedPublicationUnsettledError)) throw refusal;
  expect(refusal.cause).toBeInstanceOf(AggregateError);
  expect(refusal.cause).toMatchObject({
    errors: [
      editorFailure,
      expect.objectContaining({ message: 'fixture refused the residual append' }),
    ],
  });
  expect(resident.getText('source').toString()).toBe('Peer.\n\nBase.\n');
  expect(appender.isRefusing(docId, epoch)).toBe(true);
  expect(uncaptured).toEqual([]);
  const rows = async () =>
    (
      await db.query<{ principal_id: string | null; session: string }>(
        'SELECT principal_id, session FROM doc_updates ORDER BY seq',
      )
    ).rows;
  expect(await rows()).toEqual([{ principal_id: null, session: 'session' }]);

  await db.query('DROP TRIGGER refuse_peer');
  expect(
    await persistence.settleDocument?.({ id: docId, epoch }, 1_000, { retryParked: true }),
  ).toBe(true);
  expect(await rows()).toEqual([
    { principal_id: null, session: 'session' },
    { principal_id: 'openknowledge-service', session: 'residual-derive' },
  ]);
  const restored = new Y.Doc();
  onTestFinished(() => restored.destroy());
  expect(await persistence.replayStoredState?.(name, restored)).toMatchObject({ ok: true });
  expect(restored.getText('source').toString()).toBe('Peer.\n\nBase.\n');

  expect(await append(commit)).toMatchObject({ kind: 'committed', unsettled: [] });
  expect(await append(commit)).toMatchObject({ kind: 'duplicate' });
  expect(uncaptured).toEqual([{ name, source: 'Peer.\n\nBase.\n\nShell.\n' }]);
});

test('a repeated replacement staged before its first copy committed reports that commit as a duplicate', async ({
  onTestFinished,
}) => {
  const { appender, persistence } = retryingPersistence({}, () => undefined);
  const name = storedDocumentPath('replacement.md');
  const { docId, epoch } = await createdSegment(name);
  await appendTo(appender, { docId, epoch }, 'Keep.\nOld.\n');
  const resident = new Y.Doc();
  const staged = new Y.Doc();
  onTestFinished(() => {
    staged.destroy();
    resident.destroy();
  });
  const load = persistence.extension.onLoadDocument;
  if (!load) throw new Error('the SQLite load extension is missing');
  await load({ document: resident, documentName: name } as unknown as Parameters<typeof load>[0]);
  Y.applyUpdate(staged, Y.encodeStateAsUpdate(resident));
  const source = staged.getText('source');
  source.delete('Keep.\n'.length, 'Old.\n'.length);
  source.insert('Keep.\n'.length, 'New.\n');
  const replacement = Y.encodeStateAsUpdate(staged, Y.encodeStateVector(resident));
  const commitOf = (command: string): StagedWritesCommit => ({
    writes: [
      {
        documentName: name,
        update: replacement,
        residentWriter: {
          documentName: name,
          document: resident,
          epoch,
          settle: () => true,
          publish: (apply) =>
            apply({
              source: 'local',
              skipStoreHooks: true,
              context: { origin: 'agent-write', paired: true },
            }),
        },
      },
    ],
    attribution: { actor: 'agent-shell', session: 'shell-session', summary: undefined },
    command,
    duplicateSince: 0,
    residentDocument: async () => resident,
    reserveResidentWriters: async () => () => {},
  });
  const append = persistence.commitStagedWrites;
  if (!append) throw new Error('the staged SQLite appender is missing');

  expect(await append(commitOf('replace Old with New'))).toMatchObject({ kind: 'committed' });
  expect(resident.getText('source').toString()).toBe('Keep.\nNew.\n');

  expect(await append(commitOf('replace Old with New'))).toMatchObject({
    kind: 'duplicate',
    duplicateOf: { files: 1 },
  });
  const changed = await append(commitOf('a different replacement')).catch(
    (error: unknown) => error,
  );
  expect(changed).toBeInstanceOf(StagedTargetChangedError);
  expect(changed).toMatchObject({ documentName: name });
  expect(resident.getText('source').toString()).toBe('Keep.\nNew.\n');
});

test('an editor settlement whose appended residual does not replay leaves the page needing recovery', async ({
  onTestFinished,
}) => {
  const { persistence } = retryingPersistence({}, () => undefined);
  const name = storedDocumentPath('unreplayed.md');
  const { docId, epoch } = await createdSegment(name);
  const resident = new Y.Doc();
  const staged = new Y.Doc();
  onTestFinished(() => {
    staged.destroy();
    resident.destroy();
  });
  const load = persistence.extension.onLoadDocument;
  if (!load) throw new Error('the SQLite load extension is missing');
  await load({ document: resident, documentName: name } as unknown as Parameters<typeof load>[0]);
  Y.applyUpdate(staged, Y.encodeStateAsUpdate(resident));
  staged.getText('source').insert(0, 'Shell.\n');
  const failures: { document: Y.Doc | undefined; lineage: unknown; cause: string }[] = [];
  const attach = persistence.attachSettlement;
  if (!attach) throw new Error('the SQLite settlement hook is missing');
  onTestFinished(
    attach({
      loaded: () => {},
      assertResidentLineage: () => {},
      captured: () => {},
      appended: () => {},
      represented: () => {},
      failed: (document, lineage, cause) =>
        failures.push({ document, lineage: { ...lineage }, cause }),
      task: () => {},
      retainedLanded: () => {},
    }),
  );
  const commit: StagedWritesCommit = {
    writes: [
      {
        documentName: name,
        update: Y.encodeStateAsUpdate(staged, Y.encodeStateVector(resident)),
        residentWriter: {
          documentName: name,
          document: resident,
          epoch,
          settle: () => {
            const live = resident.getText('source');
            if (!live.toString().startsWith('Peer.')) live.insert(0, 'Peer.\n');
            return true;
          },
          publish: (apply) =>
            apply({
              source: 'local',
              skipStoreHooks: true,
              context: { origin: 'agent-write', paired: true },
            }),
        },
      },
    ],
    attribution: { actor: 'agent-shell', session: 'shell-session', summary: undefined },
    command: 'shell write over an unreplayed peer edit',
    duplicateSince: 0,
    residentDocument: async () => resident,
    reserveResidentWriters: async () => () => {},
  };
  const append = persistence.commitStagedWrites;
  if (!append) throw new Error('the staged SQLite appender is missing');
  await db.query(`CREATE TRIGGER lose_peer AFTER INSERT ON doc_updates
    WHEN NEW.session = 'residual-derive'
    BEGIN DELETE FROM doc_updates WHERE rowid = NEW.rowid; END`);

  await expect(append(commit)).rejects.toBeInstanceOf(StagedPublicationUnsettledError);

  expect(failures).toEqual([
    { document: resident, lineage: { id: docId, epoch }, cause: 'residual-append-failed' },
  ]);
});

const boundPastTheTestTimeout = 600_000;

async function refuseAtWrite({ appender }: Rig, segment: Segment, err: Error) {
  const fault = vi.spyOn(db, 'transaction').mockRejectedValue(err);
  await expect(appendTo(appender, segment, 'retained')).rejects.toBe(err);
  return fault;
}

async function haltParkLoop(rig: Rig, segment: Segment, err: Error) {
  const fault = await refuseAtWrite(rig, segment, busy);
  fault.mockRejectedValue(err);
  await rig.persistence.drain?.(boundPastTheTestTimeout, { stop: false });
  return fault;
}

async function landedDocs(): Promise<string[]> {
  const { rows } = await db.query<{ doc_id: string }>(
    'SELECT doc_id FROM doc_updates ORDER BY doc_id',
  );
  return rows.map((row) => row.doc_id);
}

test('a non-stopping drain waits for in-flight appends and leaves parked segments retrying until their writes land and are announced', async () => {
  const { appender, persistence, recordAppend, wakeParkLoops } = retryingPersistence();
  const before = await createdSegment(storedDocumentPath('before.md'));
  const after = await createdSegment(storedDocumentPath('after.md'));
  const fault = vi.spyOn(db, 'transaction').mockRejectedValue(busy);

  const inFlight = appendTo(appender, before, 'parked before the drain');
  await persistence.drain?.(1_000, { stop: false });
  expect(appender.isRefusing(before.docId, before.epoch)).toBe(true);
  await expect(inFlight).rejects.toBe(busy);
  await expect(appendTo(appender, after, 'parked after the drain')).rejects.toBe(busy);
  expect(appender.isRefusing(after.docId, after.epoch)).toBe(true);

  fault.mockRestore();
  wakeParkLoops();

  await vi.waitFor(() => {
    expect(appender.isRefusing(before.docId, before.epoch)).toBe(false);
    expect(appender.isRefusing(after.docId, after.epoch)).toBe(false);
  });
  expect(await landedDocs()).toEqual([before.docId, after.docId].sort());
  expect(recordAppend).toHaveBeenCalledTimes(2);
  expect(recordAppend).toHaveBeenCalledWith({
    docId: before.docId,
    epoch: before.epoch,
    count: 1,
    bytes: expect.any(Number),
  });
  expect(recordAppend).toHaveBeenCalledWith({
    docId: after.docId,
    epoch: after.epoch,
    count: 1,
    bytes: expect.any(Number),
  });
});

test.each([
  ['an injected park sleep', {}],
  ['the real park cadence', { parkSleep: undefined, parkCadenceMs: 60_000 }],
] as const)(
  'a non-stopping drain lands the head of a segment parked on a transient fault that has since cleared before it returns, under %s',
  async (_sleep, retry) => {
    const { appender, persistence } = retryingPersistence(retry);
    const segment = await createdSegment(storedDocumentPath('notes.md'));
    const fault = vi.spyOn(db, 'transaction').mockRejectedValue(busy);
    await expect(appendTo(appender, segment, 'retained')).rejects.toBe(busy);
    fault.mockRestore();

    await persistence.drain?.(1_000, { stop: false });

    expect(await landedDocs()).toEqual([segment.docId]);
    expect(appender.isRefusing(segment.docId, segment.epoch)).toBe(false);
  },
);

test('the default drain ends background retry, so a segment parked afterwards never lands once its fault clears', async () => {
  const { appender, persistence, wakeParkLoops } = retryingPersistence();
  const segment = await createdSegment(storedDocumentPath('notes.md'));
  const fault = vi.spyOn(db, 'transaction').mockRejectedValue(busy);

  await persistence.drain?.(1_000);
  await expect(appendTo(appender, segment, 'parked after shutdown')).rejects.toBe(busy);
  fault.mockRestore();
  wakeParkLoops();
  await persistence.drain?.(1_000, { stop: false });

  expect(appender.isRefusing(segment.docId, segment.epoch)).toBe(true);
  expect(await landedDocs()).toEqual([]);
});

test.each([
  ['at the write path', (rig: Rig, segment: Segment) => refuseAtWrite(rig, segment, full)],
  ['by its park loop', (rig: Rig, segment: Segment) => haltParkLoop(rig, segment, full)],
] as const)(
  'a non-stopping drain lands and announces the head of a segment refused on a full database %s once space is freed',
  async (_where, refuse) => {
    const rig = retryingPersistence();
    const segment = await createdSegment(storedDocumentPath('notes.md'));
    const fault = await refuse(rig, segment);
    expect(rig.appender.isRefusing(segment.docId, segment.epoch)).toBe(true);
    fault.mockRestore();

    await rig.persistence.drain?.(1_000, { stop: false });

    expect(await landedDocs()).toEqual([segment.docId]);
    expect(rig.appender.isRefusing(segment.docId, segment.epoch)).toBe(false);
    expect(rig.recordAppend).toHaveBeenCalledWith({
      docId: segment.docId,
      epoch: segment.epoch,
      count: 1,
      bytes: expect.any(Number),
    });
  },
);

test('a segment refused on a full database at the write path keeps refusing through a non-stopping drain while the database is still full, then lands its head once on the next drain after space is freed', async () => {
  const rig = retryingPersistence();
  const segment = await createdSegment(storedDocumentPath('notes.md'));
  const fault = await refuseAtWrite(rig, segment, full);

  await rig.persistence.drain?.(1_000, { stop: false });
  fault.mockRestore();

  expect(rig.appender.isRefusing(segment.docId, segment.epoch)).toBe(true);
  expect(await landedDocs()).toEqual([]);

  await rig.persistence.drain?.(1_000, { stop: false });

  expect(await landedDocs()).toEqual([segment.docId]);
  expect(rig.appender.isRefusing(segment.docId, segment.epoch)).toBe(false);
  expect(rig.recordAppend).toHaveBeenCalledTimes(1);
});

test('a segment that turned a write away while the database was full keeps refusing after space is freed, so its stored log replays without a gap', async () => {
  const rig = retryingPersistence();
  const segment = await createdSegment(storedDocumentPath('notes.md'));
  const live = new Y.Doc();
  const edit = (text: string) => {
    const before = Y.encodeStateVector(live);
    const source = live.getText('source');
    source.insert(source.length, text);
    return appendBytes(rig.appender, segment, Y.encodeStateAsUpdate(live, before));
  };
  await edit('a');
  const fault = vi.spyOn(db, 'transaction').mockRejectedValue(full);
  await expect(edit('b')).rejects.toBe(full);
  await expect(edit('c')).rejects.toBeInstanceOf(SegmentRefusedError);
  fault.mockRestore();

  await rig.persistence.drain?.(1_000, { stop: false });
  const later = await edit('d').then(
    () => undefined,
    (err: unknown) => err,
  );

  const replayed = new Y.Doc();
  const replay = await rig.persistence.replayStoredState?.(
    storedDocumentPath('notes.md'),
    replayed,
  );
  const stored = replayed.getText('source').toString();
  expect(replay?.ok).toBe(true);
  expect(stored).toMatch(/^a/);
  expect(live.getText('source').toString().startsWith(stored)).toBe(true);
  expect(replayed.store.pendingStructs).toBeNull();
  expect(later).toBeInstanceOf(SegmentRefusedError);
  expect(rig.appender.isRefusing(segment.docId, segment.epoch)).toBe(true);
  replayed.destroy();
  live.destroy();
});

test('a park loop that halts on a deterministic fault ends the non-stopping drain that woke it, and its segment keeps refusing after the fault clears', async () => {
  const rig = retryingPersistence();
  const segment = await createdSegment(storedDocumentPath('notes.md'));
  const fault = await haltParkLoop(rig, segment, invalid);
  expect(rig.appender.isRefusing(segment.docId, segment.epoch)).toBe(true);
  fault.mockRestore();

  await rig.persistence.drain?.(1_000, { stop: false });

  expect(rig.appender.isRefusing(segment.docId, segment.epoch)).toBe(true);
  expect(await landedDocs()).toEqual([]);
});

test('overlapping non-stopping drains land the head of a segment refused on a full database at the write path exactly once', async () => {
  const rig = retryingPersistence();
  const segment = await createdSegment(storedDocumentPath('notes.md'));
  const fault = await refuseAtWrite(rig, segment, full);
  fault.mockRestore();

  await Promise.all([
    rig.persistence.drain?.(1_000, { stop: false }),
    rig.persistence.drain?.(1_000, { stop: false }),
  ]);

  expect(await landedDocs()).toEqual([segment.docId]);
  expect(rig.appender.isRefusing(segment.docId, segment.epoch)).toBe(false);
  expect(rig.recordAppend).toHaveBeenCalledTimes(1);
});
