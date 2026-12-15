import { randomUUID } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type AgentWriteAttribution,
  acquireDocumentMutation,
  type CollaborationPersistence,
  type DocId,
  DUPLICATE_WINDOW_MS,
  type LeaseHandle,
  StaleStagedWriteError,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from '../brain-storage.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { UpdateAppender } from '../persistence/append.ts';
import { RESIDUAL_ACTOR, RESIDUAL_SESSION } from '../writer-sessions.ts';
import { pruneLogThroughHead } from './log-heads.test-helper.ts';

const T0 = Date.UTC(2026, 9, 12, 12, 0, 0);
const COMMAND = 'echo x >> plan.md';

let db: NodeBrainDb;
let storage: BrainStorageBundle;
let persistence: CollaborationPersistence;
let lease: LeaseHandle;
let brainId: string;
const sources = new Map<string, Y.Doc>();

beforeEach(async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.setSystemTime(T0);
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
  });
  persistence = storage.collaborationPersistence;
  lease = await storage.lease.acquire();
});

afterEach(async () => {
  await persistence.drain?.(5000);
  await lease.release();
  for (const doc of sources.values()) doc.destroy();
  sources.clear();
  db.close();
});

function nextUpdate(name: DocumentPath, text: string): Uint8Array {
  const ydoc = sources.get(name) ?? new Y.Doc();
  sources.set(name, ydoc);
  const before = Y.encodeStateVector(ydoc);
  ydoc.getText('source').insert(ydoc.getText('source').length, text);
  return Y.encodeStateAsUpdate(ydoc, before);
}

interface Lineage {
  readonly id: DocId;
  readonly epoch: string;
}

async function created(name: DocumentPath): Promise<Lineage> {
  const result = await storage.docRegistry.create(name);
  if (!result.ok) throw new Error(`create ${name} failed: ${result.reason}`);
  const lineage = storage.docRegistry.lookupForLoad(name);
  if (!lineage) throw new Error(`no lineage for ${name}`);
  return lineage;
}

function connection(session: string): AgentWriteAttribution {
  return { actor: 'agent-exec', session, onBehalfOf: 'principal-alice', summary: 'Edit file' };
}

function commit(
  names: readonly DocumentPath[],
  attribution: AgentWriteAttribution,
  options: { readonly command?: string; readonly duplicateSince?: number } = {},
) {
  const run = persistence.commitStagedWrites;
  if (!run) throw new Error('persistence cannot commit staged writes');
  return run({
    writes: names.map((documentName) => ({
      documentName,
      update: nextUpdate(documentName, `${attribution.session}\n`),
    })),
    attribution,
    command: options.command ?? COMMAND,
    duplicateSince: options.duplicateSince,
    residentDocument: async () => undefined,
  });
}

function findCommitted(session: string, since: number) {
  const find = persistence.findCommittedCommand;
  if (!find) throw new Error('persistence cannot find committed commands');
  return find(session, 'principal-alice', COMMAND, since);
}

function recentlyWritten(session: string, since: number) {
  const read = persistence.recentlyWrittenDocs;
  if (!read) throw new Error('persistence cannot read recent writes');
  return read(session, since).then((names) => [...names].sort());
}

async function deleteLogRows(doc: Lineage) {
  const { rows } = await db.query<{ head: number }>(
    'SELECT head_seq AS head FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
    [doc.id, doc.epoch],
  );
  await pruneLogThroughHead(db, doc, Number(rows[0]?.head));
  const remaining = await db.query('SELECT 1 FROM doc_updates WHERE doc_id = ?', [doc.id]);
  expect(remaining.rows).toEqual([]);
}

function appendAs(
  doc: Lineage,
  name: DocumentPath,
  writer: { readonly actor: string; readonly session: string },
  timestamps: readonly number[],
) {
  const appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  return appender
    .appendBatch(
      timestamps.map((timestamp) => ({
        epoch: doc.epoch,
        bytes: nextUpdate(name, `${writer.session}\n`),
        metadata: {
          actor: writer.actor,
          session: writer.session,
          onBehalfOf: null,
          workspace: brainId,
          doc: doc.id,
          timestamp,
          summary: undefined,
        },
      })),
      'fail-fast',
    )
    .finally(() => appender.destroy());
}

function residualEcho(doc: Lineage, name: DocumentPath) {
  return appendAs(doc, name, { actor: RESIDUAL_ACTOR, session: RESIDUAL_SESSION }, [Date.now()]);
}

test('a command retried within the window after its log rows are deleted is still a duplicate, and changedSince keeps its answer', async () => {
  const plan = await created(storedDocumentPath('plan.md'));
  const notes = await created(storedDocumentPath('notes.md'));
  const since = T0 - DUPLICATE_WINDOW_MS;
  expect(
    await commit(
      [storedDocumentPath('plan.md'), storedDocumentPath('notes.md')],
      connection('conn-1'),
      { duplicateSince: since },
    ),
  ).toMatchObject({ kind: 'committed' });
  vi.setSystemTime(T0 + 1_000);
  await commit([storedDocumentPath('plan.md')], connection('conn-2'), {
    command: 'echo y >> plan.md',
  });
  vi.setSystemTime(T0 + 2_000);
  await residualEcho(notes, storedDocumentPath('notes.md'));

  const before = await findCommitted('conn-1', since);
  expect(before).toEqual({ committedAt: T0, files: 2, changedSince: 1 });

  await deleteLogRows(plan);
  await deleteLogRows(notes);

  expect(await findCommitted('conn-1', since)).toEqual(before);
  expect(
    await commit(
      [storedDocumentPath('plan.md'), storedDocumentPath('notes.md')],
      connection('conn-1'),
      { duplicateSince: since },
    ),
  ).toEqual({
    kind: 'duplicate',
    duplicateOf: before,
  });
});

test('a connection is told which documents it wrote recently after their log rows are deleted', async () => {
  const plan = await created(storedDocumentPath('plan.md'));
  const notes = await created(storedDocumentPath('notes.md'));
  await commit(
    [storedDocumentPath('plan.md'), storedDocumentPath('notes.md')],
    connection('conn-1'),
  );
  vi.setSystemTime(T0 + 1_000);
  const seeded = new Y.Doc();
  seeded.getText('source').insert(0, '# Seeded\n');
  const minted = await storage.docRegistry.createSeeded(
    storedDocumentPath('seeded.md'),
    { actor: 'agent-exec', session: 'conn-1', summary: undefined },
    Y.encodeStateAsUpdate(seeded),
  );
  seeded.destroy();
  if (!minted.ok) throw new Error(`seeded create failed: ${minted.reason}`);
  const seededLineage = storage.docRegistry.lookupForLoad(storedDocumentPath('seeded.md'));
  if (!seededLineage) throw new Error('no lineage for seeded');
  await commit([storedDocumentPath('plan.md')], connection('conn-2'));
  await residualEcho(notes, storedDocumentPath('notes.md'));

  const before = {
    'conn-1': await recentlyWritten('conn-1', T0),
    'conn-2': await recentlyWritten('conn-2', T0),
    'since-later': await recentlyWritten('conn-1', T0 + 1),
  };
  expect(before).toEqual({
    'conn-1': ['notes.md', 'plan.md', 'seeded.md'],
    'conn-2': ['plan.md'],
    'since-later': ['seeded.md'],
  });

  await deleteLogRows(plan);
  await deleteLogRows(notes);
  await deleteLogRows(seededLineage);

  expect({
    'conn-1': await recentlyWritten('conn-1', T0),
    'conn-2': await recentlyWritten('conn-2', T0),
    'since-later': await recentlyWritten('conn-1', T0 + 1),
  }).toEqual(before);
});

test('with an injected clock a retry just inside the duplicate window is a duplicate and one just outside is not', async () => {
  await created(storedDocumentPath('plan.md'));
  await created(storedDocumentPath('notes.md'));
  await commit([storedDocumentPath('plan.md')], connection('conn-1'));
  vi.setSystemTime(T0 + DUPLICATE_WINDOW_MS - 1);
  await commit([storedDocumentPath('notes.md')], connection('conn-2'));

  vi.setSystemTime(T0 + DUPLICATE_WINDOW_MS);
  expect(
    await commit([storedDocumentPath('plan.md')], connection('conn-1'), {
      duplicateSince: Date.now() - DUPLICATE_WINDOW_MS,
    }),
  ).toEqual({ kind: 'duplicate', duplicateOf: { committedAt: T0, files: 1 } });

  vi.setSystemTime(T0 + DUPLICATE_WINDOW_MS + 1);
  expect(await findCommitted('conn-1', Date.now() - DUPLICATE_WINDOW_MS)).toBeUndefined();
  expect(
    await commit([storedDocumentPath('plan.md')], connection('conn-1'), {
      duplicateSince: Date.now() - DUPLICATE_WINDOW_MS,
    }),
  ).toMatchObject({ kind: 'committed' });
});

test('with an injected clock a later write prunes recent writes older than about fifteen minutes', async () => {
  const fifteenMinutes = 15 * 60_000;
  await created(storedDocumentPath('plan.md'));
  await created(storedDocumentPath('notes.md'));
  await commit([storedDocumentPath('plan.md')], connection('conn-1'));

  vi.setSystemTime(T0 + fifteenMinutes);
  await commit([storedDocumentPath('notes.md')], connection('conn-2'));
  expect(await findCommitted('conn-1', T0)).toEqual({ committedAt: T0, files: 1 });
  expect(await recentlyWritten('conn-1', T0)).toEqual(['plan.md']);

  vi.setSystemTime(T0 + fifteenMinutes + 1);
  await commit([storedDocumentPath('notes.md')], connection('conn-2'));
  expect(await findCommitted('conn-1', T0)).toBeUndefined();
  expect(await recentlyWritten('conn-1', T0)).toEqual([]);
  expect(await recentlyWritten('conn-2', T0)).toEqual(['notes.md']);
});

test('a batch of writes from one session counts from its newest write', async () => {
  const plan = await created(storedDocumentPath('plan.md'));
  await appendAs(plan, storedDocumentPath('plan.md'), { actor: 'agent-exec', session: 'conn-3' }, [
    T0 - 10 * 60_000,
    T0,
  ]);

  expect(await recentlyWritten('conn-3', T0)).toEqual(['plan.md']);
});

test.each([false, true])(
  'staged exec commits wait for resident collaboration (late resident: %s)',
  async (lateResident) => {
    const name = storedDocumentPath('locked-exec.md');
    const lineage = await created(name);
    const document = new Y.Doc();
    const release = await acquireDocumentMutation(document);
    try {
      const run = persistence.commitStagedWrites;
      if (!run) throw new Error('persistence cannot commit staged writes');
      let finished = false;
      let reads = 0;
      const pending = run({
        writes: [{ documentName: name, update: nextUpdate(name, 'exec\n') }],
        attribution: connection('locked-session'),
        command: COMMAND,
        residentDocument: async () => (lateResident && reads++ === 0 ? undefined : document),
      }).then((result) => {
        finished = true;
        return result;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(finished).toBe(false);
      expect(document.getText('source').length).toBe(0);
      const rows = await db.query('SELECT 1 FROM doc_updates WHERE doc_id = ?', [lineage.id]);
      expect(rows.rows).toHaveLength(lateResident ? 1 : 0);
      release();
      expect(await pending).toMatchObject({ kind: 'committed', unsettled: [] });
      expect(document.getText('source').toString()).toBe('exec\n');
    } finally {
      release();
      document.destroy();
    }
  },
);

test.each([false, true])(
  'staged writes validate the current resident under its mutation lease (resident: %s)',
  async (resident) => {
    const name = storedDocumentPath('validated-exec.md');
    const lineage = await created(name);
    const document = new Y.Doc();
    document.getText('source').insert(0, 'original\n');
    const release = await acquireDocumentMutation(document);
    try {
      const run = persistence.commitStagedWrites;
      if (!run) throw new Error('persistence cannot commit staged writes');
      let validated = false;
      const pending = run({
        writes: [{ documentName: name, update: nextUpdate(name, 'exec\n') }],
        attribution: connection('validated-session'),
        command: COMMAND,
        residentDocument: async () => (resident ? document : undefined),
        validateResident: (currentName, current) => {
          validated = true;
          expect(currentName).toBe(name);
          if (current?.getText('source').toString() !== 'original\n')
            throw new StaleStagedWriteError();
        },
      });
      const rejected = expect(pending).rejects.toBeInstanceOf(StaleStagedWriteError);
      if (resident) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(validated).toBe(false);
        document.getText('source').delete(0, document.getText('source').length);
        document.getText('source').insert(0, 'edited while the commit waited\n');
      }
      release();
      await rejected;
      expect(validated).toBe(true);
      const rows = await db.query('SELECT 1 FROM doc_updates WHERE doc_id = ?', [lineage.id]);
      expect(rows.rows).toEqual([]);
      expect(document.getText('source').toString()).toBe(
        resident ? 'edited while the commit waited\n' : 'original\n',
      );
    } finally {
      release();
      document.destroy();
    }
  },
);

test('staged multi-document commits cannot invert locks when a document becomes resident', async () => {
  await created(storedDocumentPath('a.md'));
  await created(storedDocumentPath('b.md'));
  const a = new Y.Doc();
  const b = new Y.Doc();
  const release = await acquireDocumentMutation(b);
  try {
    const run = persistence.commitStagedWrites;
    if (!run) throw new Error('persistence cannot commit staged writes');
    let reads = 0;
    let secondLooked = false;
    const first = run({
      writes: [storedDocumentPath('a.md'), storedDocumentPath('b.md')].map((documentName) => ({
        documentName,
        update: nextUpdate(documentName, 'first\n'),
      })),
      attribution: connection('first'),
      command: 'first',
      residentDocument: async (name) =>
        name === 'a.md' && reads++ === 0 ? undefined : name === 'a.md' ? a : b,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const second = run({
      writes: [storedDocumentPath('a.md'), storedDocumentPath('b.md')].map((documentName) => ({
        documentName,
        update: nextUpdate(documentName, 'second\n'),
      })),
      attribution: connection('second'),
      command: 'second',
      residentDocument: async (name) => {
        secondLooked = true;
        return name === 'a.md' ? a : b;
      },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(secondLooked).toBe(false);
    release();
    expect(await first).toMatchObject({ kind: 'committed', unsettled: [] });
    expect(await second).toMatchObject({ kind: 'committed', unsettled: [] });
    expect(a.getText('source').toString()).toBe('first\nsecond\n');
    expect(b.getText('source').toString()).toBe('first\nsecond\n');
  } finally {
    release();
    a.destroy();
    b.destroy();
  }
});
