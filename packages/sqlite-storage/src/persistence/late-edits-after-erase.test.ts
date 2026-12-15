import { randomUUID } from 'node:crypto';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type DocMutationAttribution,
  type LeaseHandle,
  parseDocId,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from '../brain-storage.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { cleanupDocument } from '../doclog/cleanup.ts';
import { erasedPage, leftoversNaming } from '../doclog/erase-leftovers.test-helper.ts';

const YJS_UPDATE = 2;
const CLIENT_FRAME_ORIGIN = { source: 'connection' };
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

function outcomeOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const reason = (error as { reason?: unknown }).reason;
  return typeof reason === 'string' ? `${error.name}: ${reason}` : error.name;
}

async function settled<T>(work: Promise<T> | undefined): Promise<string> {
  try {
    await work;
    return 'committed';
  } catch (error) {
    return outcomeOf(error);
  }
}

async function openPage() {
  const db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  const brainId = randomUUID();
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
    residentLifetimes: true,
  });
  const lease = await storage.lease.acquire();
  opened.push({ db, storage, lease });
  const persistence = storage.collaborationPersistence;
  const created = await storage.docRegistry.create(storedDocumentPath('notes.md'));
  if (!created.ok) throw new Error('could not create notes');
  const epoch = storage.docRegistry.currentEpochForPath(storedDocumentPath('notes.md'));
  if (epoch === undefined) throw new Error('notes has no epoch');
  const lineage = { id: parseDocId(created.id), epoch };
  const resident = new Y.Doc();
  documents.push(resident);
  await persistence.extension.onLoadDocument?.({
    document: resident,
    documentName: 'notes.md',
  } as unknown as LoadPayload);
  resident.getText('source').insert(0, 'kept words');
  await persistence.drain?.(5000, { stop: false });
  const page = await erasedPage(db, created.id);
  return {
    db,
    persistence,
    lineage,
    resident,
    leftovers: () => leftoversNaming(db, page),
    async erase() {
      const removed = await storage.docRegistry.delete({
        scope: 'doc',
        path: storedDocumentPath('notes.md'),
        attribution: ATTRIBUTION,
        permanent: true,
      });
      if (!removed.ok) throw new Error('could not delete notes');
      const erased = await cleanupDocument({
        db,
        archive: { deletePrefix: async () => ({ ok: true, deleted: 0, more: false }) },
        leaseKey: brainId,
        docId: lineage.id,
      });
      expect(erased.outcome).toBe('erased');
    },
    stage(text: string, by: 'lineage' | 'name') {
      const draft = new Y.Doc();
      documents.push(draft);
      draft.getText('source').insert(0, text);
      return persistence.commitStagedWrites?.({
        writes: [
          { documentName: storedDocumentPath('notes.md'), update: Y.encodeStateAsUpdate(draft) },
        ],
        attribution: ATTRIBUTION,
        command: 'write notes',
        residentDocument: async () => resident,
        ...(by === 'lineage'
          ? {
              catalog: {
                sql: () => undefined,
                lineage: new Map([[storedDocumentPath('notes.md'), lineage]]),
              },
            }
          : {}),
      });
    },
    send(text: string) {
      const typist = new Y.Doc();
      documents.push(typist);
      Y.applyUpdate(typist, Y.encodeStateAsUpdate(resident));
      typist.getText('source').insert(0, text);
      return persistence.extension.beforeSync?.({
        type: YJS_UPDATE,
        payload: Y.encodeStateAsUpdate(typist, Y.encodeStateVector(resident)),
        documentName: 'notes.md',
        document: resident,
        context: undefined,
        connection: { readOnly: false },
      } as unknown as SyncPayload);
    },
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

describe('a late edit to a page whose row was erased', () => {
  test('a residual append is dropped as a stale lineage without parking its segment', async () => {
    const page = await openPage();
    await page.erase();

    page.resident.getText('source').insert(0, 'late residual ');
    await page.persistence.drain?.(5000, { stop: false });

    expect(page.persistence.segmentRefusing?.(page.lineage)).toBe(false);
    expect(await page.leftovers()).toEqual({});
  });

  test('a reconcile answers lineage-changed and writes nothing', async () => {
    const page = await openPage();
    await page.erase();
    page.resident.transact(
      () => page.resident.getText('source').insert(0, 'unsaved '),
      CLIENT_FRAME_ORIGIN,
    );

    expect(
      await page.persistence.reconcileResident?.(page.resident, page.lineage, {
        applyDurable: true,
      }),
    ).toEqual({ ok: false, reason: 'lineage-changed' });
    expect(await page.leftovers()).toEqual({});
  });

  test('a reconcile whose page is erased between its replay and its append answers lineage-changed and writes nothing', async () => {
    const page = await openPage();
    page.resident.transact(
      () => page.resident.getText('source').insert(0, 'unsaved '),
      CLIENT_FRAME_ORIGIN,
    );
    const hold = holdAfterNextTransaction(page.db);

    const reconciled = page.persistence.reconcileResident?.(page.resident, page.lineage, {
      applyDurable: true,
    });
    await hold.reached;
    await page.erase();
    hold.release();

    expect(await reconciled).toEqual({ ok: false, reason: 'lineage-changed' });
    expect(await page.leftovers()).toEqual({});
  });

  test('an atomic staged commit naming its lineage is refused as a stale lineage', async () => {
    const page = await openPage();
    await page.erase();

    expect(await settled(page.stage('staged words', 'lineage'))).toBe('StaleLineageAppendError');
    expect(await page.leftovers()).toEqual({});
  });

  test('an exec commit by name is refused as document-not-registered', async () => {
    const page = await openPage();
    await page.erase();

    expect(await settled(page.stage('exec words', 'name'))).toBe(
      'AgentWriteRefusedError: document-not-registered',
    );
    expect(await page.leftovers()).toEqual({});
  });

  test('a collaboration append is still refused', async () => {
    const page = await openPage();
    await page.erase();

    expect(await settled(page.send('typed words'))).toBe('StaleResidentEditError');
    expect(await page.leftovers()).toEqual({});
  });
});
