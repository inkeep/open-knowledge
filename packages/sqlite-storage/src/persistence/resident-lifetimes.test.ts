import { randomUUID } from 'node:crypto';
import { LINEAGE_DOC_ID_KEY, LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type AgentWriteAuthorization,
  AgentWriteRefusedError,
  acquireDocumentMutation,
  type DocMutationAttribution,
  DocumentClosingError,
  type DocumentLineage,
  type DocumentSettlementSink,
  firstEditViewContext,
  type LeaseHandle,
  parseDocId,
  StaleResidentEditError,
  UnregisteredDocumentEditError,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { DocumentAdmission } from '../../../server/src/document-admission.ts';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from '../brain-storage.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { insertUpdateFixture } from '../doclog/append.test-helper.ts';
import { StaleLineageAppendError } from './append.ts';
import { SOCKET_EDITOR_CONTEXT } from './socket-context.test-helper.ts';

const YJS_UPDATE = 2;
const CLIENT_FRAME_ORIGIN = { source: 'connection' };
const AGENT_ORIGIN = { source: 'agent', agentId: 'lifetime-test' };
const CURRENT_AUTHORITY = { assertCurrent() {} };
const ATTRIBUTION: DocMutationAttribution = {
  actor: 'agent-test',
  session: 'session-test',
  summary: undefined,
};

type Persistence = BrainStorageBundle['collaborationPersistence'];
type LoadPayload = Parameters<NonNullable<Persistence['extension']['onLoadDocument']>>[0];
type SyncPayload = Parameters<NonNullable<Persistence['extension']['beforeSync']>>[0];

const opened: Array<{ db: NodeBrainDb; storage: BrainStorageBundle; lease: LeaseHandle }> = [];
const documents: Y.Doc[] = [];

afterEach(async () => {
  for (const document of documents.splice(0)) document.destroy();
  for (const { db, storage, lease } of opened.splice(0)) {
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
    db.close();
  }
});

async function openBrain(options: { readonly residentLifetimes?: true } = {}) {
  const db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  const brainId = randomUUID();
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
    ...options,
  });
  const lease = await storage.lease.acquire();
  opened.push({ db, storage, lease });
  const persistence = storage.collaborationPersistence;
  const lifetimeOf = (name: DocumentPath) => {
    const docId = storage.docRegistry.idForPath(name);
    const epoch = storage.docRegistry.currentEpochForPath(name);
    if (docId === undefined || epoch === undefined) throw new Error(`${name} is not registered`);
    return { docId, epoch };
  };
  return {
    db,
    projectId: brainId,
    persistence,
    registry: storage.docRegistry,
    async create(name: DocumentPath) {
      const created = await storage.docRegistry.create(name);
      if (!created.ok) throw new Error(`could not create ${name}`);
      return lifetimeOf(name);
    },
    async remove(name: DocumentPath) {
      const removed = await storage.docRegistry.delete({
        scope: 'doc',
        path: name,
        attribution: ATTRIBUTION,
      });
      if (!removed.ok) throw new Error(`could not delete ${name}`);
    },
    async rename(from: DocumentPath, to: DocumentPath) {
      const renamed = await storage.docRegistry.rename({
        scope: 'doc',
        from,
        to,
        attribution: ATTRIBUTION,
      });
      if (!renamed.ok) throw new Error(`could not rename ${from}`);
    },
    async load(name: DocumentPath, context?: Record<string, true>) {
      const document = new Y.Doc();
      documents.push(document);
      await persistence.extension.onLoadDocument?.({
        document,
        documentName: name,
        context,
      } as unknown as LoadPayload);
      return document;
    },
    async send(document: Y.Doc, name: DocumentPath, text: string) {
      const typist = new Y.Doc();
      documents.push(typist);
      Y.applyUpdate(typist, Y.encodeStateAsUpdate(document));
      typist.getText('source').insert(0, text);
      await persistence.extension.beforeSync?.({
        type: YJS_UPDATE,
        payload: Y.encodeStateAsUpdate(typist, Y.encodeStateVector(document)),
        documentName: name,
        document,
        context: SOCKET_EDITOR_CONTEXT,
        connection: { readOnly: false },
      } as unknown as SyncPayload);
    },
    binding(document: Y.Doc, name: DocumentPath) {
      return persistence.residentLifetimes?.binding(document, name);
    },
    agentWrite(document: Y.Doc, name: DocumentPath, text: string, authorized = false) {
      const authorization: AgentWriteAuthorization = authorized
        ? { authority: CURRENT_AUTHORITY, createStage: () => new Y.Doc() }
        : {};
      return persistence.captureAgentWrite?.({
        document,
        origin: AGENT_ORIGIN,
        documentName: name,
        attribution: ATTRIBUTION,
        mutate: (target) => target.getText('source').insert(0, text),
        ...authorization,
      });
    },
    undo(document: Y.Doc, name: DocumentPath, text: string, authorized = false) {
      return persistence.captureUndoWrite?.({
        document,
        documentName: name,
        attribution: ATTRIBUTION,
        ...(authorized ? { authority: CURRENT_AUTHORITY } : {}),
        transact: () => {
          document.getText('source').insert(0, text);
          return true;
        },
      });
    },
    commitStaged(
      name: DocumentPath,
      resident: Y.Doc | undefined,
      text: string,
      lineage?: { docId: string; epoch: string },
    ) {
      const draft = new Y.Doc();
      documents.push(draft);
      draft.getText('source').insert(0, text);
      return persistence.commitStagedWrites?.({
        writes: [{ documentName: name, update: Y.encodeStateAsUpdate(draft) }],
        attribution: ATTRIBUTION,
        command: `write ${name}`,
        residentDocument: async (documentName) => (documentName === name ? resident : undefined),
        ...(lineage === undefined
          ? {}
          : {
              catalog: {
                sql: () => undefined,
                lineage: new Map([[name, { id: parseDocId(lineage.docId), epoch: lineage.epoch }]]),
              },
            }),
      });
    },
    endInStore(lifetime: { docId: string }) {
      return storage.transactCanonical((tx) => {
        tx.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [Date.now(), lifetime.docId]);
      });
    },
    async appended() {
      const { rows } = await db.query<{ doc_id: string; epoch: string }>(
        'SELECT doc_id, epoch FROM doc_updates ORDER BY rowid',
      );
      return rows.map((row) => ({ docId: row.doc_id, epoch: row.epoch }));
    },
  };
}

function overwriteStamps(document: Y.Doc, stamps: { docId: string; epoch: string } | undefined) {
  document.transact(() => {
    const lifecycle = document.getMap('lifecycle');
    if (stamps === undefined) {
      lifecycle.delete(LINEAGE_DOC_ID_KEY);
      lifecycle.delete(LINEAGE_EPOCH_KEY);
    } else {
      lifecycle.set(LINEAGE_DOC_ID_KEY, stamps.docId);
      lifecycle.set(LINEAGE_EPOCH_KEY, stamps.epoch);
    }
  }, CLIENT_FRAME_ORIGIN);
}

function settlementSpy(overrides: Partial<DocumentSettlementSink> = {}): DocumentSettlementSink {
  return {
    loaded: () => {},
    assertResidentLineage: () => {},
    captured: () => {},
    appended: () => {},
    represented: () => {},
    failed: () => {},
    task: () => {},
    retainedLanded: () => {},
    ...overrides,
  };
}

function holdAfterNextTransaction(db: NodeBrainDb) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const transaction = db.transaction;
  db.transaction = (async (...args: Parameters<NodeBrainDb['transaction']>) => {
    db.transaction = transaction;
    const result = await transaction.apply(db, args);
    reached.resolve();
    await release.promise;
    return result;
  }) as NodeBrainDb['transaction'];
  return { reached: reached.promise, release: () => release.resolve() };
}

test('without the opt-in the persistence exposes no resident lifetimes and keeps the base stamp check for captures', async () => {
  const brain = await openBrain();
  expect(brain.persistence.residentLifetimes).toBeUndefined();

  await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  await brain.remove(storedDocumentPath('notes.md'));
  await brain.create(storedDocumentPath('notes.md'));
  await expect(
    brain.send(resident, storedDocumentPath('notes.md'), 'typed into the deleted page'),
  ).rejects.toBeInstanceOf(StaleLineageAppendError);

  const early = await brain.load(storedDocumentPath('fresh.md'));
  const registered = await brain.create(storedDocumentPath('fresh.md'));
  await brain.send(early, storedDocumentPath('fresh.md'), 'typed before the page existed');

  expect(await brain.appended()).toEqual([registered]);
});

test('a frame from a resident whose page was deleted and recreated is refused and lands in neither lifetime', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const original = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  expect(brain.binding(resident, storedDocumentPath('notes.md'))).toEqual({
    kind: 'current',
    lifetime: original,
  });

  await brain.remove(storedDocumentPath('notes.md'));
  expect(brain.binding(resident, storedDocumentPath('notes.md'))).toEqual({
    kind: 'ended',
    lifetime: original,
  });
  await brain.create(storedDocumentPath('notes.md'));
  expect(brain.binding(resident, storedDocumentPath('notes.md'))).toEqual({
    kind: 'ended',
    lifetime: original,
  });

  await expect(
    brain.send(resident, storedDocumentPath('notes.md'), 'typed into the deleted page'),
  ).rejects.toEqual(new StaleResidentEditError(storedDocumentPath('notes.md')));
  expect(await brain.appended()).toEqual([]);
});

test("a renamed page's resident is ended under its old name and never bound to its new one", async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const original = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));

  await brain.rename(storedDocumentPath('notes.md'), storedDocumentPath('moved.md'));

  expect(brain.binding(resident, storedDocumentPath('notes.md'))).toEqual({
    kind: 'ended',
    lifetime: original,
  });
  expect(brain.binding(resident, storedDocumentPath('moved.md'))).toEqual({
    kind: 'ended',
    lifetime: original,
  });
  await expect(
    brain.send(resident, storedDocumentPath('notes.md'), 'typed after the move'),
  ).rejects.toBeInstanceOf(StaleResidentEditError);
  expect(await brain.appended()).toEqual([]);
});

test('a socket frame whose page is renamed away while its capture admission waits is refused and appends nothing', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const lifetime = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  const reached = Promise.withResolvers<void>();
  const admitted = Promise.withResolvers<void>();
  brain.persistence.attachSettlement?.(
    settlementSpy({
      admitCapture: async () => {
        reached.resolve();
        await admitted.promise;
      },
    }),
  );

  const sending = brain.send(
    resident,
    storedDocumentPath('notes.md'),
    'typed while the capture waited',
  );
  await reached.promise;
  await brain.rename(storedDocumentPath('notes.md'), storedDocumentPath('renamed-notes.md'));
  expect(brain.binding(resident, storedDocumentPath('notes.md'))).toEqual({
    kind: 'ended',
    lifetime,
  });
  admitted.resolve();

  await expect(sending).rejects.toEqual(new StaleResidentEditError(storedDocumentPath('notes.md')));
  expect(brain.binding(resident, storedDocumentPath('renamed-notes.md'))).toEqual({
    kind: 'ended',
    lifetime,
  });
  expect(await brain.appended()).toEqual([]);
});

test('a bridge-loss recovery raised on the resident of a page that moved to a new lifetime during its load reconciles only the lifetime that resident replayed', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const replayed = await brain.create(storedDocumentPath('notes.md'));
  const { persistence } = brain;
  const reconcile = persistence.reconcileResident;
  if (reconcile === undefined) throw new Error('the persistence cannot reconcile a resident');
  const reconciled: DocumentLineage[] = [];
  const admission = new DocumentAdmission({
    registry: brain.registry,
    persistence: {
      reconcileResident: (document, lineage, options) => {
        reconciled.push({ ...lineage });
        return reconcile(document, lineage, options);
      },
    },
    timers: { setTimeout: () => undefined, clearTimeout: () => {} },
  });
  const detach = persistence.attachSettlement?.(admission);
  try {
    const replay = holdAfterNextTransaction(brain.db);
    const loading = brain.load(storedDocumentPath('notes.md'));
    await replay.reached;
    await brain.remove(storedDocumentPath('notes.md'));
    const successor = await brain.create(storedDocumentPath('notes.md'));
    replay.release();
    const resident = await loading;

    admission.bridgeFailed(resident);

    expect(admission.isRecovering(replayed.docId)).toBe(true);
    expect(admission.isRecovering(successor.docId)).toBe(false);
    expect(admission.residentRecord(replayed.docId)?.document).toBe(resident);
    expect(admission.residentRecord(successor.docId)).toBeUndefined();
    await admission.recover(replayed.docId);
    expect(reconciled).toEqual([{ id: replayed.docId, epoch: replayed.epoch }]);
    expect(await brain.appended()).toEqual([]);
  } finally {
    detach?.();
    admission.destroy();
  }
});

test('an ordinary load of an unregistered name is invalid', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const resident = await brain.load(storedDocumentPath('fresh.md'));
  expect(brain.binding(resident, storedDocumentPath('fresh.md'))).toEqual({ kind: 'invalid' });

  await brain.create(storedDocumentPath('fresh.md'));
  await expect(
    brain.send(resident, storedDocumentPath('fresh.md'), 'typed into a stale reload'),
  ).rejects.toEqual(new StaleResidentEditError(storedDocumentPath('fresh.md')));
  expect(brain.binding(resident, storedDocumentPath('fresh.md'))).toEqual({ kind: 'invalid' });
  expect(await brain.appended()).toEqual([]);
});

test('an explicit first-edit view binds the lifetime its admission replayed', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const resident = await brain.load(storedDocumentPath('fresh.md'), firstEditViewContext());
  expect(brain.binding(resident, storedDocumentPath('fresh.md'))).toEqual({ kind: 'first-edit' });
  await expect(
    brain.send(resident, storedDocumentPath('fresh.md'), 'the first words'),
  ).rejects.toBeInstanceOf(UnregisteredDocumentEditError);

  const created = await brain.create(storedDocumentPath('fresh.md'));
  await brain.send(resident, storedDocumentPath('fresh.md'), 'the first words');

  expect(brain.binding(resident, storedDocumentPath('fresh.md'))).toEqual({
    kind: 'current',
    lifetime: created,
  });
  expect(resident.getMap('lifecycle').get(LINEAGE_DOC_ID_KEY)).toBe(created.docId);
  expect(resident.getMap('lifecycle').get(LINEAGE_EPOCH_KEY)).toBe(created.epoch);
  expect(await brain.appended()).toEqual([created]);
});

test('a clean refusal of an agent write or an authorized undo whose lineage ended in the store reports nothing unsettled', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const lifetime = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  const failures: string[] = [];
  brain.persistence.attachSettlement?.(
    settlementSpy({ failed: (_document, _lineage, cause) => failures.push(cause) }),
  );
  await brain.endInStore(lifetime);

  await expect(
    brain.agentWrite(resident, storedDocumentPath('notes.md'), 'agent words'),
  ).rejects.toEqual(new DocumentClosingError('notes.md'));
  await expect(
    brain.undo(resident, storedDocumentPath('notes.md'), 'undone words', true),
  ).rejects.toEqual(new DocumentClosingError('notes.md'));

  expect(resident.getText('source').toString()).toBe('');
  expect(failures).toEqual([]);
  expect(await brain.appended()).toEqual([]);
});

test('an undo that changed the resident before its lineage was refused keeps the store failure and reports that exact lifetime unsettled', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const lifetime = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  const failures: { readonly lineage: DocumentLineage; readonly cause: string }[] = [];
  brain.persistence.attachSettlement?.(
    settlementSpy({
      failed: (_document, lineage, cause) => failures.push({ lineage: { ...lineage }, cause }),
    }),
  );
  await brain.endInStore(lifetime);

  await expect(
    brain.undo(resident, storedDocumentPath('notes.md'), 'undone words'),
  ).rejects.toBeInstanceOf(StaleLineageAppendError);

  expect(resident.getText('source').toString()).toBe('undone words');
  expect(failures).toEqual([
    { lineage: { id: lifetime.docId, epoch: lifetime.epoch }, cause: 'resident-write-unsettled' },
  ]);
  expect(await brain.appended()).toEqual([]);
});

test('a staged commit whose lineage ended in the store before the replica caught up stays a stale staged write and replays nothing', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const lifetime = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  await brain.endInStore(lifetime);

  await expect(
    brain.commitStaged(storedDocumentPath('notes.md'), resident, 'staged words'),
  ).rejects.toBeInstanceOf(StaleLineageAppendError);

  expect(resident.getText('source').toString()).toBe('');
  expect(await brain.appended()).toEqual([]);
});

test('a default-composition undo refused before its transact runs reports nothing unsettled and starts no recovery', async () => {
  const brain = await openBrain();
  const lifetime = await brain.create(storedDocumentPath('notes.md'));
  const admission = new DocumentAdmission({
    registry: brain.registry,
    timers: { setTimeout: () => undefined, clearTimeout: () => {} },
  });
  const detach = brain.persistence.attachSettlement?.(admission);
  const resident = await brain.load(storedDocumentPath('notes.md'));
  const failed = vi.spyOn(admission, 'failed');
  try {
    await brain.endInStore(lifetime);

    await expect(
      brain.undo(resident, storedDocumentPath('notes.md'), 'never typed', true),
    ).rejects.toBeInstanceOf(StaleLineageAppendError);

    expect(resident.getText('source').toString()).toBe('');
    expect(await brain.appended()).toEqual([]);
    expect(failed).not.toHaveBeenCalled();
    expect(admission.isRecovering(lifetime.docId)).toBe(false);
  } finally {
    detach?.();
    admission.destroy();
  }
});

test('a default-composition undo that ran its transact before the append was refused reports that exact lifetime unsettled', async () => {
  const brain = await openBrain();
  const lifetime = await brain.create(storedDocumentPath('notes.md'));
  const admission = new DocumentAdmission({
    registry: brain.registry,
    timers: { setTimeout: () => undefined, clearTimeout: () => {} },
  });
  const detach = brain.persistence.attachSettlement?.(admission);
  const resident = await brain.load(storedDocumentPath('notes.md'));
  const failed = vi.spyOn(admission, 'failed');
  try {
    await brain.endInStore(lifetime);

    await expect(
      brain.undo(resident, storedDocumentPath('notes.md'), 'undone words'),
    ).rejects.toBeInstanceOf(StaleLineageAppendError);

    expect(resident.getText('source').toString()).toBe('undone words');
    expect(await brain.appended()).toEqual([]);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledWith(
      resident,
      { id: lifetime.docId, epoch: lifetime.epoch },
      'resident-write-unsettled',
    );
    expect(admission.isRecovering(lifetime.docId)).toBe(true);
  } finally {
    detach?.();
    admission.destroy();
  }
});

test('a load binds and reports the lifetime it replayed even when its name moves to a new lifetime before the load finishes', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const replayed = await brain.create(storedDocumentPath('notes.md'));
  const loaded: DocumentLineage[] = [];
  brain.persistence.attachSettlement?.(
    settlementSpy({ loaded: (_document, lineage) => loaded.push({ ...lineage }) }),
  );

  const replay = holdAfterNextTransaction(brain.db);
  const loading = brain.load(storedDocumentPath('notes.md'));
  await replay.reached;
  await brain.remove(storedDocumentPath('notes.md'));
  const successor = await brain.create(storedDocumentPath('notes.md'));
  replay.release();
  const resident = await loading;

  expect(successor).not.toEqual(replayed);
  expect(brain.binding(resident, storedDocumentPath('notes.md'))).toEqual({
    kind: 'ended',
    lifetime: replayed,
  });
  expect(loaded).toEqual([{ id: replayed.docId, epoch: replayed.epoch }]);
  await expect(
    brain.send(resident, storedDocumentPath('notes.md'), 'typed into the replayed page'),
  ).rejects.toEqual(new StaleResidentEditError(storedDocumentPath('notes.md')));
  expect(await brain.appended()).toEqual([]);
});

test('a failed admission never grants first-edit authority', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const resident = await brain.load(storedDocumentPath('fresh.md'), firstEditViewContext());
  const created = await brain.create(storedDocumentPath('fresh.md'));
  await brain.db.transaction((tx) =>
    insertUpdateFixture(tx, {
      docId: created.docId,
      epoch: created.epoch,
      seq: 1,
      bytes: new Uint8Array([0xff, 0xff, 0xff, 0xff]),
      principal: 'file-system',
      session: 'filesync',
      brainId: brain.projectId,
      actorTimestamp: Date.now(),
    }),
  );

  await expect(
    brain.send(resident, storedDocumentPath('fresh.md'), 'the first words'),
  ).rejects.toThrow('Stored update does not apply');
  expect(brain.binding(resident, storedDocumentPath('fresh.md'))).toEqual({ kind: 'invalid' });
  await expect(
    brain.send(resident, storedDocumentPath('fresh.md'), 'the first words again'),
  ).rejects.toEqual(new StaleResidentEditError(storedDocumentPath('fresh.md')));
  expect(await brain.appended()).toEqual([created]);
});

test('a retired unbound document is invalid', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const resident = await brain.load(storedDocumentPath('fresh.md'), firstEditViewContext());

  brain.persistence.residentLifetimes?.retire(resident);

  expect(brain.persistence.residentLifetimes?.isRetired(resident)).toBe(true);
  expect(brain.binding(resident, storedDocumentPath('fresh.md'))).toEqual({ kind: 'invalid' });
  await brain.create(storedDocumentPath('fresh.md'));
  await expect(
    brain.send(resident, storedDocumentPath('fresh.md'), 'typed after retirement'),
  ).rejects.toEqual(new StaleResidentEditError(storedDocumentPath('fresh.md')));
  expect(brain.binding(resident, storedDocumentPath('fresh.md'))).toEqual({ kind: 'invalid' });
  expect(await brain.appended()).toEqual([]);
});

test('retiring a bound document ends its lifetime while the store still names it', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const lifetime = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));

  brain.persistence.residentLifetimes?.retire(resident);

  expect(brain.binding(resident, storedDocumentPath('notes.md'))).toEqual({
    kind: 'ended',
    lifetime,
  });
  await expect(
    brain.send(resident, storedDocumentPath('notes.md'), 'typed after retirement'),
  ).rejects.toBeInstanceOf(StaleResidentEditError);
  expect(await brain.appended()).toEqual([]);
});

test('deleting or overwriting lineage stamps never changes the trusted binding', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const original = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  const other = await brain.create(storedDocumentPath('other.md'));

  overwriteStamps(resident, other);
  expect(brain.binding(resident, storedDocumentPath('notes.md'))).toEqual({
    kind: 'current',
    lifetime: original,
  });
  overwriteStamps(resident, undefined);
  expect(brain.binding(resident, storedDocumentPath('notes.md'))).toEqual({
    kind: 'current',
    lifetime: original,
  });

  await brain.remove(storedDocumentPath('notes.md'));
  const recreated = await brain.create(storedDocumentPath('notes.md'));
  overwriteStamps(resident, recreated);

  expect(brain.binding(resident, storedDocumentPath('notes.md'))).toEqual({
    kind: 'ended',
    lifetime: original,
  });
  await expect(
    brain.send(resident, storedDocumentPath('notes.md'), 'typed under borrowed stamps'),
  ).rejects.toEqual(new StaleResidentEditError(storedDocumentPath('notes.md')));
  expect(await brain.appended()).toEqual([]);
});

test('an agent write to a resident whose page was deleted and recreated is refused as closing and lands in neither lifetime', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  await brain.remove(storedDocumentPath('notes.md'));
  await brain.create(storedDocumentPath('notes.md'));

  await expect(
    brain.agentWrite(resident, storedDocumentPath('notes.md'), 'agent words'),
  ).rejects.toEqual(new DocumentClosingError('notes.md'));
  expect(resident.getText('source').toString()).toBe('');
  expect(await brain.appended()).toEqual([]);
});

test('an undo on a resident whose page was deleted and recreated is refused as closing and lands in neither lifetime', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  await brain.remove(storedDocumentPath('notes.md'));
  await brain.create(storedDocumentPath('notes.md'));

  await expect(
    brain.undo(resident, storedDocumentPath('notes.md'), 'undone words'),
  ).rejects.toEqual(new DocumentClosingError('notes.md'));
  expect(resident.getText('source').toString()).toBe('');
  expect(await brain.appended()).toEqual([]);
});

test('an agent write to a resident whose page was deleted is refused as not registered', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  await brain.remove(storedDocumentPath('notes.md'));

  await expect(
    brain.agentWrite(resident, storedDocumentPath('notes.md'), 'agent words'),
  ).rejects.toMatchObject({
    name: 'AgentWriteRefusedError',
    reason: 'document-not-registered',
  });
  expect(await brain.appended()).toEqual([]);
});

test('an agent write to an ordinary load of a name created afterwards is refused as closing', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const resident = await brain.load(storedDocumentPath('fresh.md'));
  await brain.create(storedDocumentPath('fresh.md'));

  await expect(
    brain.agentWrite(resident, storedDocumentPath('fresh.md'), 'agent words'),
  ).rejects.toEqual(new DocumentClosingError('fresh.md'));
  expect(brain.binding(resident, storedDocumentPath('fresh.md'))).toEqual({ kind: 'invalid' });
  expect(await brain.appended()).toEqual([]);
});

test('an agent write to an explicit first-edit view admits the created page before it writes', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const resident = await brain.load(storedDocumentPath('fresh.md'), firstEditViewContext());
  const created = await brain.create(storedDocumentPath('fresh.md'));

  await brain.agentWrite(resident, storedDocumentPath('fresh.md'), 'agent words');

  expect(brain.binding(resident, storedDocumentPath('fresh.md'))).toEqual({
    kind: 'current',
    lifetime: created,
  });
  expect(resident.getMap('lifecycle').get(LINEAGE_DOC_ID_KEY)).toBe(created.docId);
  expect(resident.getText('source').toString()).toBe('agent words');
  expect(await brain.appended()).toEqual([created]);
});

test('retiring an explicit first-edit view after a rename onto its name refuses agent writes and socket frames', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const early = await brain.load(storedDocumentPath('target.md'), firstEditViewContext());
  expect(brain.binding(early, storedDocumentPath('target.md'))).toEqual({ kind: 'first-edit' });

  await brain.create(storedDocumentPath('source.md'));
  await brain.rename(storedDocumentPath('source.md'), storedDocumentPath('target.md'));
  brain.persistence.residentLifetimes?.retire(early);

  expect(brain.binding(early, storedDocumentPath('target.md'))).toEqual({ kind: 'invalid' });
  await expect(
    brain.agentWrite(early, storedDocumentPath('target.md'), 'agent words'),
  ).rejects.toEqual(new DocumentClosingError('target.md'));
  await expect(brain.send(early, storedDocumentPath('target.md'), 'stale words')).rejects.toEqual(
    new StaleResidentEditError(storedDocumentPath('target.md')),
  );
  expect(await brain.appended()).toEqual([]);
});

test('an agent write and an undo on a current resident land in its lifetime', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const lifetime = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));

  await brain.agentWrite(resident, storedDocumentPath('notes.md'), 'agent ');
  expect(await brain.undo(resident, storedDocumentPath('notes.md'), 'undone ')).toBe(true);
  await brain.agentWrite(resident, storedDocumentPath('notes.md'), 'authorized ', true);
  expect(await brain.undo(resident, storedDocumentPath('notes.md'), 'authorized undo ', true)).toBe(
    true,
  );

  expect(resident.getText('source').toString()).toBe('authorized undo authorized undone agent ');
  expect(await brain.appended()).toEqual([lifetime, lifetime, lifetime, lifetime]);
});

test('an undo that waits for the document lock while its page is deleted is refused and leaves the document alone', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  const release = await acquireDocumentMutation(resident);

  const undoing = brain.undo(resident, storedDocumentPath('notes.md'), 'undone words');
  await brain.remove(storedDocumentPath('notes.md'));
  release();

  await expect(undoing).rejects.toBeInstanceOf(AgentWriteRefusedError);
  expect(resident.getText('source').toString()).toBe('');
  expect(await brain.appended()).toEqual([]);
});

test('an authorized undo whose lineage ended in the store before the replica caught up is refused before it changes the document', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const lifetime = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  await brain.endInStore(lifetime);
  expect(brain.binding(resident, storedDocumentPath('notes.md'))).toEqual({
    kind: 'current',
    lifetime,
  });

  await expect(
    brain.undo(resident, storedDocumentPath('notes.md'), 'undone words', true),
  ).rejects.toEqual(new DocumentClosingError('notes.md'));
  expect(resident.getText('source').toString()).toBe('');
  expect(await brain.appended()).toEqual([]);
});

test('an undo whose lineage ended in the store before the replica caught up appends nothing', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const lifetime = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  await brain.endInStore(lifetime);

  await expect(
    brain.undo(resident, storedDocumentPath('notes.md'), 'undone words'),
  ).rejects.toBeInstanceOf(StaleLineageAppendError);
  expect(resident.getText('source').toString()).toBe('undone words');
  expect(await brain.appended()).toEqual([]);
});

test('an authorized agent write whose lineage ended in the store before the replica caught up is refused and leaves the document alone', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const lifetime = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  await brain.endInStore(lifetime);

  await expect(
    brain.agentWrite(resident, storedDocumentPath('notes.md'), 'agent words', true),
  ).rejects.toEqual(new DocumentClosingError('notes.md'));
  expect(resident.getText('source').toString()).toBe('');
  expect(await brain.appended()).toEqual([]);
});

test('a socket frame whose lineage ended in the store before the replica caught up is refused as stale', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const lifetime = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  await brain.endInStore(lifetime);

  await expect(brain.send(resident, storedDocumentPath('notes.md'), 'typed words')).rejects.toEqual(
    new StaleResidentEditError(storedDocumentPath('notes.md')),
  );
  expect(await brain.appended()).toEqual([]);
});

test('a committed staged write is not replayed into a resident whose page was deleted and recreated', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  await brain.remove(storedDocumentPath('notes.md'));
  const recreated = await brain.create(storedDocumentPath('notes.md'));

  const outcome = await brain.commitStaged(
    storedDocumentPath('notes.md'),
    resident,
    'staged words',
  );

  expect(resident.getText('source').toString()).toBe('');
  expect(outcome).toMatchObject({ kind: 'committed', unsettled: [], notReplayed: ['notes.md'] });
  expect(await brain.appended()).toEqual([recreated]);
});

test('a committed staged write is not replayed into the current resident of the lifetime the commit moved the name away from', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const original = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  const moved = await brain.create(storedDocumentPath('other.md'));

  const outcome = await brain.commitStaged(
    storedDocumentPath('notes.md'),
    resident,
    'staged words',
    moved,
  );

  expect(brain.binding(resident, storedDocumentPath('notes.md'))).toEqual({
    kind: 'current',
    lifetime: original,
  });
  expect(resident.getText('source').toString()).toBe('');
  expect(outcome).toMatchObject({ kind: 'committed', unsettled: [], notReplayed: ['notes.md'] });
  expect(await brain.appended()).toEqual([moved]);
});

test('a committed staged write replays into the resident bound to its lifetime', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const lifetime = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));

  const outcome = await brain.commitStaged(
    storedDocumentPath('notes.md'),
    resident,
    'staged words',
  );

  expect(resident.getText('source').toString()).toBe('staged words');
  expect(outcome).toMatchObject({ kind: 'committed', unsettled: [] });
  expect(await brain.appended()).toEqual([lifetime]);
});

test('a committed staged write replays into the resident of a page the same command moved', async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const lifetime = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));

  const outcome = await brain.commitStaged(
    storedDocumentPath('journal/notes.md'),
    resident,
    'staged words',
    lifetime,
  );

  expect(resident.getText('source').toString()).toBe('staged words');
  expect(outcome).toMatchObject({ kind: 'committed', unsettled: [] });
  expect(await brain.appended()).toEqual([lifetime]);
});

test("a staged write whose own resident fails to settle reports that resident's exact lifetime", async () => {
  const brain = await openBrain({ residentLifetimes: true });
  const lifetime = await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  resident.on('update', () => {
    throw new Error('the resident refused the replay');
  });

  const outcome = await brain.commitStaged(
    storedDocumentPath('notes.md'),
    resident,
    'staged words',
  );

  expect(outcome).toMatchObject({
    kind: 'committed',
    committed: [{ documentName: 'notes.md', version: { epoch: lifetime.epoch } }],
    unsettled: [{ name: 'notes.md', ...lifetime }],
    notReplayed: [],
  });
});

test('without the opt-in agent writes, undos and staged replays still resolve the resident by name', async () => {
  const brain = await openBrain();
  await brain.create(storedDocumentPath('notes.md'));
  const resident = await brain.load(storedDocumentPath('notes.md'));
  await brain.remove(storedDocumentPath('notes.md'));
  const recreated = await brain.create(storedDocumentPath('notes.md'));

  await brain.agentWrite(resident, storedDocumentPath('notes.md'), 'agent ');
  expect(await brain.undo(resident, storedDocumentPath('notes.md'), 'undone ')).toBe(true);
  const outcome = await brain.commitStaged(storedDocumentPath('notes.md'), resident, 'staged ');

  expect(outcome).toEqual({
    kind: 'committed',
    committed: [expect.objectContaining({ documentName: 'notes.md' })],
    unsettled: [],
  });
  expect(resident.getText('source').toString()).toContain('staged ');
  expect(await brain.appended()).toEqual([recreated, recreated, recreated]);
});
