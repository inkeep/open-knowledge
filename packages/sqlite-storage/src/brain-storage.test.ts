import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  CC1DerivedViewPayloadSchema,
  CLOUD_TRASH_LIFETIME_MS,
  DOCUMENT_OPEN_BYTE_LIMIT,
  SYSTEM_DOC_NAME,
} from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createBrainRuntime } from '@inkeep/openknowledge-server/brain-runtime';
import {
  type AgentWriteContext,
  CommittedWriteReplayError,
  type LeaseHandle,
} from '@inkeep/openknowledge-server/storage-runtime';
import { beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { listenBrainCollab } from '../../server/src/brain-collab.test-helper.ts';
import { connectCollabDocClient } from '../../server/src/collab-doc-client.test-helper.ts';
import { ARCHIVE_OFF } from './archive/archive-mode.ts';
import { MemoryArchive } from './archive/memory-archive.test-helper.ts';
import {
  APPENDED_UPDATES_SINCE,
  type BrainStorageBundle,
  createBrainStorageProviders,
} from './brain-storage.ts';
import { applyLocalBrainMigrations } from './db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './db/open.ts';
import { insertUpdateFixture } from './doclog/append.test-helper.ts';
import { runSealPass } from './doclog/seal-pass.ts';
import { writeHeadMirrorTransaction } from './persistence/head-mirror.ts';

let db: NodeBrainDb;
let storage: BrainStorageBundle;
let lease: LeaseHandle | undefined;
let brainId: string;
beforeEach(async ({ onTestFinished }) => {
  const caseDb = openNodeSqliteDb(':memory:');
  onTestFinished(() => caseDb.close());
  db = caseDb;
  await applyLocalBrainMigrations(caseDb);
  brainId = randomUUID();
  const caseStorage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db: caseDb,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
  });
  storage = caseStorage;
  onTestFinished(async () => {
    try {
      await caseStorage.collaborationPersistence.drain?.(5000);
    } finally {
      const caseLease = lease;
      lease = undefined;
      await caseLease?.release();
    }
  });
});

test('canonical transaction rejects writes before lease acquisition and after fencing', async () => {
  await expect(storage.transactCanonical(() => 1)).rejects.toThrow('before lease');
  lease = await storage.lease.acquire();
  expect(await storage.transactCanonical(() => 1)).toBe(1);
  await db.query('UPDATE leases SET fence_token = fence_token + 1');
  await expect(storage.transactCanonical(() => 2)).rejects.toThrow('fence token');
});

test('the brain runtime refuses an oversized tab ID and archives the next tab’s edit', async ({
  onTestFinished,
}) => {
  const resolution = { outcome: 'resolved', principal: { id: 'person', source: 'test' } } as const;
  const runtime = await createBrainRuntime({
    projectId: brainId,
    storage,
    serverInstanceId: 'test-server',
    maxResidentDocuments: 10,
    websiteTransport: { fetch: globalThis.fetch },
    principalResolver: { name: 'test', resolve: async () => resolution },
  });
  onTestFinished(() => runtime.destroy());
  const listener = await listenBrainCollab((socket, request) =>
    runtime.handleConnection(socket, request, { resolution, admit: async () => true }),
  );
  onTestFinished(() => listener.close());
  const documentName = storedDocumentPath('notes.md');
  const created = await storage.docRegistry.create(documentName);
  assert(created.ok);
  const openTab = async (tabSessionId: string) => {
    const client = await connectCollabDocClient({
      port: listener.port,
      documentName,
      token: JSON.stringify({ tabSessionId }),
    });
    onTestFinished(() => client.close());
    return client;
  };
  await expect(openTab('x'.repeat(70 * 1024))).rejects.toThrow('collab permission denied');
  const tab = randomUUID();
  const client = await openTab(tab);
  expect(await client.handshake()).toBe(true);
  expect(await client.replaceSource('A normal edit\n')).toBe(true);
  const edits = await db.query('SELECT session FROM doc_updates WHERE doc_id = ? AND session = ?', [
    created.id,
    `tab-${tab}`,
  ]);
  expect(edits.rows).toHaveLength(1);
  const archive = new MemoryArchive();
  const due = db.now() + 24 * 60 * 60 * 1000;
  const pass = await runSealPass({ db, brainId, leaseKey: brainId, archive, now: () => due });
  expect(pass).toMatchObject({ outcome: 'ran', docId: created.id, run: { outcome: 'committed' } });
  expect(archive.keys()).toHaveLength(1);
});

async function leaseExpiry(): Promise<number> {
  const expiresAt = (
    await db.query<{ expires_at: number }>('SELECT expires_at FROM leases WHERE lease_key = ?', [
      brainId,
    ])
  ).rows[0]?.expires_at;
  if (expiresAt === undefined) throw new Error('No lease row');
  return expiresAt;
}

test('a lease without a heartbeat is never renewed and keeps writing after its TTL elapses', async () => {
  const quiet = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: brainId,
    ttlMs: 40,
    heartbeatIntervalMs: false,
    headMirrorTrailingMs: 1,
  });
  try {
    lease = await quiet.lease.acquire();
    const acquiredExpiry = await leaseExpiry();
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(await leaseExpiry()).toBe(acquiredExpiry);
    expect(acquiredExpiry).toBeLessThan(db.now());
    expect(await quiet.transactCanonical(() => 'written past expiry')).toBe('written past expiry');
    expect(await quiet.docRegistry.create(storedDocumentPath('past-expiry.md'))).toMatchObject({
      ok: true,
    });
  } finally {
    await quiet.collaborationPersistence.drain?.(5000);
  }
});

test('a lease with the default heartbeat renews itself before its TTL elapses', async () => {
  const renewing = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: brainId,
    ttlMs: 60,
    headMirrorTrailingMs: 1,
  });
  try {
    lease = await renewing.lease.acquire();
    const acquiredExpiry = await leaseExpiry();

    await expect.poll(leaseExpiry).toBeGreaterThan(acquiredExpiry);
  } finally {
    await renewing.collaborationPersistence.drain?.(5000);
  }
});

test('a takeover lease replaces an unexpired foreign holder and fences it out', async () => {
  lease = await storage.lease.acquire();
  expect(await storage.transactCanonical(() => 1)).toBe(1);
  const guarded = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
  });
  await expect(guarded.lease.acquire()).rejects.toThrow('held by another live holder');
  const successor = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
    leaseTakeover: true,
  });
  const taken = await successor.lease.acquire();
  try {
    expect(await successor.transactCanonical(() => 2)).toBe(2);
    await expect(storage.transactCanonical(() => 3)).rejects.toThrow('fence token');
  } finally {
    await taken.release();
    await successor.collaborationPersistence.drain?.(5000);
    await guarded.collaborationPersistence.drain?.(5000);
  }
});

test('a holder fenced out by a takeover cannot delete trash entries for good or empty the trash', async () => {
  const stale = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
  });
  lease = await stale.lease.acquire();
  expect(await stale.docRegistry.create(storedDocumentPath('plan.md'))).toMatchObject({ ok: true });
  expect(
    await stale.docRegistry.delete({
      scope: 'doc',
      path: storedDocumentPath('plan.md'),
      attribution: { actor: 'tester', session: 'fence-test', summary: undefined },
    }),
  ).toMatchObject({ ok: true });
  const [entry] = await stale.docRegistry.listTrash();
  if (entry === undefined) throw new Error('no trash entry');
  const successor = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
    leaseTakeover: true,
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
  });
  const taken = await successor.lease.acquire();
  try {
    await expect(stale.docRegistry.deleteTrashEntryForGood({ entryId: entry.id })).rejects.toThrow(
      'fence token',
    );
    await expect(stale.docRegistry.emptyTrash({})).rejects.toThrow('fence token');

    expect(await successor.docRegistry.listTrash()).toMatchObject([
      { id: entry.id, path: 'plan.md' },
    ]);
  } finally {
    await taken.release();
    await successor.collaborationPersistence.drain?.(5000);
    await stale.collaborationPersistence.drain?.(5000);
  }
});

test('canonical transaction rolls back atomically and schedules committed heads through shared consumers', async () => {
  lease = await storage.lease.acquire();
  const created = await storage.docRegistry.create(storedDocumentPath('note.md'));
  if (!created.ok) throw new Error('Could not create fixture');
  const epoch = storage.docRegistry.currentEpochForPath(storedDocumentPath('note.md'));
  if (!epoch) throw new Error('Missing epoch');
  const doc = new Y.Doc();
  doc.getText('source').insert(0, 'canonical bytes');
  const bytes = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  const input = {
    docId: created.id,
    epoch,
    seq: 1,
    bytes,
    principal: 'file-system',
    session: 'filesync',
    brainId,
    actorTimestamp: Date.now(),
  };
  await expect(
    storage.transactCanonical((tx) => {
      insertUpdateFixture(tx, input);
      throw new Error('injected custody failure');
    }),
  ).rejects.toThrow('injected custody failure');
  expect((await db.query('SELECT seq FROM doc_updates')).rows).toEqual([]);
  await storage.transactCanonical((tx) => insertUpdateFixture(tx, input));
  expect((await db.query('SELECT doc_id FROM search_jobs')).rows).toEqual([{ doc_id: created.id }]);
  await expect
    .poll(
      async () =>
        await storage.collaborationPersistence.readStoredHead(storedDocumentPath('note.md')),
    )
    .toMatchObject({ ok: true, content: 'canonical bytes' });
});

test('a canonical transaction reads only the updates it appended, by rowid, however long the log is', async () => {
  const plan = (
    await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${APPENDED_UPDATES_SINCE}`, [0])
  ).rows.map((step) => step.detail);

  expect(plan.filter((detail) => /^(SCAN|SEARCH) doc_updates\b/.test(detail))).toEqual([
    'SEARCH doc_updates USING INTEGER PRIMARY KEY (rowid>?)',
  ]);
});

test('committed file revisions reach a loaded resident without a duplicate ledger append', async () => {
  lease = await storage.lease.acquire();
  const created = await storage.docRegistry.create(storedDocumentPath('note.md'));
  if (!created.ok) throw new Error('Could not create fixture');
  const epoch = storage.docRegistry.currentEpochForPath(storedDocumentPath('note.md'));
  if (!epoch) throw new Error('Missing epoch');
  const resident = new Y.Doc();
  const source = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  await storage.collaborationPersistence.extension.onLoadDocument?.({
    document: resident,
    documentName: 'note.md',
  } as unknown as LoadPayload);
  try {
    source.getText('source').insert(0, 'file bytes');
    await storage.transactCanonical((tx) =>
      insertUpdateFixture(tx, {
        docId: created.id,
        epoch,
        seq: 1,
        bytes: Y.encodeStateAsUpdate(source),
        principal: 'file-system',
        session: 'filesync',
        brainId,
        actorTimestamp: Date.now(),
      }),
    );
    await expect(
      storage.collaborationPersistence.publishCommittedRevision(
        resident,
        storedDocumentPath('note.md'),
        {
          epoch,
          seq: 2,
        },
      ),
    ).rejects.toThrow('not committed');
    expect(resident.getText('source').toString()).toBe('');
    await storage.collaborationPersistence.publishCommittedRevision(
      resident,
      storedDocumentPath('note.md'),
      {
        epoch,
        seq: 1,
      },
    );
    await storage.collaborationPersistence.publishCommittedRevision(
      resident,
      storedDocumentPath('note.md'),
      {
        epoch,
        seq: 1,
      },
    );
    expect(resident.getText('source').toString()).toBe('file bytes');
    await storage.collaborationPersistence.drain?.(5000, { stop: false });
    expect((await db.query('SELECT seq FROM doc_updates')).rows).toEqual([{ seq: 1 }]);
    await expect(
      storage.collaborationPersistence.publishCommittedRevision(
        resident,
        storedDocumentPath('note.md'),
        {
          epoch: randomUUID(),
          seq: 1,
        },
      ),
    ).rejects.toThrow('lineage');
    await db.query('UPDATE leases SET fence_token = fence_token + 1');
    await expect(
      storage.collaborationPersistence.publishCommittedRevision(
        resident,
        storedDocumentPath('note.md'),
        {
          epoch,
          seq: 1,
        },
      ),
    ).rejects.toThrow('fence token');
  } finally {
    resident.destroy();
    source.destroy();
  }
});

test('the derived update a committed revision publish produces in an open document is stored as the brain’s own echo write', async () => {
  lease = await storage.lease.acquire();
  const created = await storage.docRegistry.create(storedDocumentPath('note.md'));
  if (!created.ok) throw new Error('Could not create fixture');
  const epoch = storage.docRegistry.currentEpochForPath(storedDocumentPath('note.md'));
  if (!epoch) throw new Error('Missing epoch');
  const resident = new Y.Doc();
  const source = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  await storage.collaborationPersistence.extension.onLoadDocument?.({
    document: resident,
    documentName: 'note.md',
  } as unknown as LoadPayload);
  try {
    source.getText('source').insert(0, 'file bytes');
    await storage.transactCanonical((tx) =>
      insertUpdateFixture(tx, {
        docId: created.id,
        epoch,
        seq: 1,
        bytes: Y.encodeStateAsUpdate(source),
        principal: 'file-system',
        session: 'filesync',
        brainId,
        actorTimestamp: Date.now(),
      }),
    );
    await storage.collaborationPersistence.publishCommittedRevision(
      resident,
      storedDocumentPath('note.md'),
      { epoch, seq: 1 },
      {
        applyUpdate: (document, update) => {
          Y.applyUpdate(document, update);
          const before = Y.encodeStateVector(document);
          document.getText('derived').insert(0, 'derived');
          return Y.encodeStateAsUpdate(document, before);
        },
      },
    );
    await storage.collaborationPersistence.drain?.(5000, { stop: false });

    expect(
      (
        await db.query(
          `SELECT seq, session, principal_id, actor_client_id, actor_connection_type,
             actor_session_id, actor_session_name FROM doc_updates ORDER BY seq`,
        )
      ).rows,
    ).toEqual([
      expect.objectContaining({ seq: 1, session: 'filesync' }),
      {
        seq: 2,
        session: 'residual-derive',
        principal_id: 'openknowledge-service',
        actor_client_id: null,
        actor_connection_type: 'system',
        actor_session_id: null,
        actor_session_name: null,
      },
    ]);
  } finally {
    resident.destroy();
    source.destroy();
  }
});

test('seeded creation rolls back its catalog identity when its content cannot commit', async () => {
  lease = await storage.lease.acquire();
  const source = new Y.Doc();
  source.getText('source').insert(0, 'template bytes');
  const update = Y.encodeStateAsUpdate(source);
  source.destroy();
  await db.query(
    "CREATE TRIGGER refuse_seed BEFORE INSERT ON doc_updates BEGIN SELECT RAISE(ABORT, 'seed refused'); END",
  );
  await expect(
    storage.docRegistry.createSeeded(
      storedDocumentPath('seeded.md'),
      {
        actor: 'file-system',
        session: 'template',
        summary: undefined,
      },
      update,
    ),
  ).rejects.toThrow('seed refused');
  expect(storage.docRegistry.idForPath(storedDocumentPath('seeded.md'))).toBeUndefined();
  expect((await db.query('SELECT doc_id FROM docs')).rows).toEqual([]);
  expect((await db.query('SELECT doc_id FROM doc_updates')).rows).toEqual([]);
});

test('seeding cannot create a reserved document', async () => {
  lease = await storage.lease.acquire();
  const source = new Y.Doc();
  const content = '\uFEFF# Template\r\n\r\nExact bytes.\r\n';
  source.getText('source').insert(0, content);
  const update = Y.encodeStateAsUpdate(source);
  source.destroy();
  const attribution = { actor: 'file-system', session: 'template', summary: undefined };
  for (const name of [
    '__system__',
    '.openknowledge/config.md',
    '.openknowledge/local/state.md',
    '.ok/config.md',
    '.ok/templates/daily.md',
    'notes/.ok/templates/daily.md',
  ].map(storedDocumentPath)) {
    await expect(storage.docRegistry.createSeeded(name, attribution, update)).resolves.toEqual({
      ok: false,
      reason: 'reserved-name',
    });
    expect(storage.docRegistry.idForPath(name)).toBeUndefined();
  }
});

test('admitted agent writes on a live page are stored once each, with no residual copy', async () => {
  const { limited, resident, writeAsAgent, principals, stagedCopies } = await limitedResident(
    storedDocumentPath('note.md'),
  );
  try {
    await writeAsAgent(appendLine('measured first\n'));
    await writeAsAgent(appendLine('admitted second\n'));
    await limited.collaborationPersistence.drain?.(5000);
    expect(stagedCopies()).toBe(1);
    expect(await principals()).toEqual(['person-admitted-probe', 'person-admitted-probe']);
    expect(resident.getText('source').toString()).toBe('measured first\nadmitted second\n');
  } finally {
    resident.destroy();
  }
});

async function limitedResident(name: DocumentPath) {
  const limited = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
    maxDocBytes: 1024 * 1024,
  });
  lease = await limited.lease.acquire();
  const created = await limited.docRegistry.create(name);
  if (!created.ok) throw new Error('Could not create fixture');
  const resident = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof limited.collaborationPersistence.extension.onLoadDocument>
  >[0];
  await limited.collaborationPersistence.extension.onLoadDocument?.({
    document: resident,
    documentName: name,
  } as unknown as LoadPayload);
  const origin = { source: 'agent', agentId: 'admitted-probe' };
  let stagedCopies = 0;
  const writeAsAgent = (apply: (doc: Y.Doc, write?: AgentWriteContext) => void) =>
    limited.collaborationPersistence.captureAgentWrite?.({
      document: resident,
      origin,
      documentName: name,
      attribution: {
        actor: 'agent-admitted-probe',
        session: 'admitted',
        summary: undefined,
        writer: {
          principalId: 'person-admitted-probe',
          clientId: null,
          connectionType: 'cloud_mcp',
          sessionId: null,
          sessionName: 'Probe',
        },
      },
      liveRoute: 'now',
      createStage: () => {
        stagedCopies++;
        return new Y.Doc();
      },
      mutate: apply,
    });
  const principals = async () =>
    (
      await db.query<{ principal_id: string | null }>(
        'SELECT principal_id FROM doc_updates WHERE doc_id = ? ORDER BY seq',
        [created.id],
      )
    ).rows.map((row) => row.principal_id);
  return {
    limited,
    created,
    resident,
    origin,
    writeAsAgent,
    principals,
    stagedCopies: () => stagedCopies,
  };
}

function appendLine(line: string) {
  return (doc: Y.Doc, write?: AgentWriteContext) => {
    const text = doc.getText('source');
    write?.admit(text.toString() + line, 4096);
    text.insert(text.length, line);
  };
}

test('transactions an observer opens during an admitted edit are stored once, under the agent', async () => {
  const { limited, resident, origin, writeAsAgent, principals, stagedCopies } =
    await limitedResident(storedDocumentPath('effects.md'));
  const effectOrigin = { source: 'local', context: { origin: 'effect-capture' } };
  let effects = 0;
  const appendWithEffect = (line: string) => (doc: Y.Doc, write?: AgentWriteContext) => {
    const text = doc.getText('source');
    const record = (event: Y.YTextEvent) => {
      if (event.transaction.origin !== origin) return;
      text.unobserve(record);
      const changed = event.delta.length;
      effects++;
      doc.transact(
        () => doc.getMap('agent-effects').set(`probe:${effects}`, changed),
        effectOrigin,
      );
    };
    text.observe(record);
    appendLine(line)(doc, write);
  };
  try {
    await writeAsAgent(appendWithEffect('measured first\n'));
    await writeAsAgent(appendWithEffect('admitted second\n'));
    await limited.collaborationPersistence.drain?.(5000);

    expect(effects).toBe(2);
    expect(stagedCopies()).toBe(1);
    expect(await principals()).toEqual(['person-admitted-probe', 'person-admitted-probe']);
    expect(resident.getMap('agent-effects').size).toBe(2);
  } finally {
    resident.destroy();
  }
});

test('an admitted write stored before its live observer threw is still reported to append listeners', async () => {
  const { limited, created, resident, writeAsAgent, stagedCopies } = await limitedResident(
    storedDocumentPath('observed.md'),
  );
  const heard: string[] = [];
  const unsubscribe = limited.collaborationPersistence.onAppended?.((docId) => heard.push(docId));
  if (!unsubscribe) throw new Error('storage exposes no append listener');
  const fault = () => {
    throw new Error('live observer failed');
  };
  try {
    await writeAsAgent(appendLine('measured first\n'));
    resident.getText('source').observe(fault);

    const thrown = await writeAsAgent(appendLine('admitted second\n'))?.catch(
      (error: unknown) => error,
    );

    expect(thrown).toBeInstanceOf(CommittedWriteReplayError);
    expect(stagedCopies()).toBe(1);
    expect(heard).toEqual([created.id, created.id]);
  } finally {
    resident.getText('source').unobserve(fault);
    unsubscribe();
    resident.destroy();
  }
});

test('append listeners hear canonical file commits and persistence writes exactly once each', async () => {
  lease = await storage.lease.acquire();
  const created = await storage.docRegistry.create(storedDocumentPath('note.md'));
  if (!created.ok) throw new Error('Could not create fixture');
  const epoch = storage.docRegistry.currentEpochForPath(storedDocumentPath('note.md'));
  if (!epoch) throw new Error('Missing epoch');
  const heard: string[] = [];
  const unsubscribe = storage.collaborationPersistence.onAppended?.((docId) => heard.push(docId));
  if (!unsubscribe) throw new Error('storage exposes no append listener');
  const source = new Y.Doc();
  source.getText('source').insert(0, 'file bytes');
  await storage.transactCanonical((tx) =>
    insertUpdateFixture(tx, {
      docId: created.id,
      epoch,
      seq: 1,
      bytes: Y.encodeStateAsUpdate(source),
      principal: 'file-system',
      session: 'filesync',
      brainId,
      actorTimestamp: Date.now(),
    }),
  );
  source.destroy();
  expect(heard).toEqual([created.id]);

  const resident = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  await storage.collaborationPersistence.extension.onLoadDocument?.({
    document: resident,
    documentName: 'note.md',
  } as unknown as LoadPayload);
  try {
    await storage.collaborationPersistence.captureAgentWrite?.({
      document: resident,
      origin: { source: 'agent', agentId: 'append-probe' },
      documentName: storedDocumentPath('note.md'),
      attribution: { actor: 'agent-append-probe', session: 'append', summary: undefined },
      mutate: (doc) => doc.getText('source').insert(0, 'agent '),
    });
  } finally {
    resident.destroy();
  }
  expect(heard).toEqual([created.id, created.id]);

  unsubscribe();
  await storage.transactCanonical((tx) =>
    insertUpdateFixture(tx, {
      docId: created.id,
      epoch,
      seq: 3,
      bytes: Y.encodeStateAsUpdate(new Y.Doc()),
      principal: 'file-system',
      session: 'filesync',
      brainId,
      actorTimestamp: Date.now(),
    }),
  );
  expect(heard).toEqual([created.id, created.id]);
});

test('markdown byte listeners hear each projected size of a page once, with the size it replaced', async () => {
  lease = await storage.lease.acquire();
  const created = await storage.docRegistry.create(storedDocumentPath('grows.md'));
  if (!created.ok) throw new Error('Could not create fixture');
  const epoch = storage.docRegistry.currentEpochForPath(storedDocumentPath('grows.md'));
  if (!epoch) throw new Error('Missing epoch');
  const heard: [string, number, number | undefined][] = [];
  const unsubscribe = storage.changeSignal.subscribeMarkdownBytes?.((name, bytes, previous) =>
    heard.push([name, bytes, previous]),
  );
  if (!unsubscribe) throw new Error('storage exposes no markdown byte listener');
  const source = new Y.Doc();
  const text = source.getText('source');
  let seq = 0;
  const commit = async (before: Uint8Array) => {
    seq += 1;
    const bytes = Y.encodeStateAsUpdate(source, before);
    await storage.transactCanonical((tx) =>
      insertUpdateFixture(tx, {
        docId: created.id,
        epoch,
        seq,
        bytes,
        principal: 'file-system',
        session: 'filesync',
        brainId,
        actorTimestamp: Date.now(),
      }),
    );
  };
  text.insert(0, 'small page');
  await commit(new Uint8Array([0, 0]));
  await expect.poll(() => heard).toEqual([['grows.md', 10, undefined]]);

  const grown = Y.encodeStateVector(source);
  text.insert(text.length, ' and more');
  await commit(grown);
  await expect
    .poll(() => heard)
    .toEqual([
      ['grows.md', 10, undefined],
      ['grows.md', 19, 10],
    ]);

  unsubscribe();
  const later = Y.encodeStateVector(source);
  text.insert(0, '!');
  await commit(later);
  await expect
    .poll(
      async () =>
        await storage.collaborationPersistence.readStoredHead(storedDocumentPath('grows.md')),
    )
    .toMatchObject({ ok: true, content: '!small page and more' });
  await storage.collaborationPersistence.drain?.(5000, { stop: false });
  expect(heard).toHaveLength(2);
  source.destroy();
});

test('markdown byte listeners hear a size the search index mirrored ahead of the head mirror once sizes reload, and only once', async () => {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let holding = false;
  const held = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
    headMirrorHold: () => {
      if (!holding) return Promise.resolve();
      reached.resolve();
      return released.promise;
    },
  });
  try {
    lease = await held.lease.acquire();
    const created = await held.docRegistry.create(storedDocumentPath('grows.md'));
    if (!created.ok) throw new Error('Could not create fixture');
    const epoch = held.docRegistry.currentEpochForPath(storedDocumentPath('grows.md'));
    if (!epoch) throw new Error('Missing epoch');
    const heard: [string, number, number | undefined][] = [];
    held.changeSignal.subscribeMarkdownBytes((name, bytes, previous) =>
      heard.push([name, bytes, previous]),
    );
    const source = new Y.Doc();
    const text = source.getText('source');
    const commit = (seq: number, before: Uint8Array) =>
      held.transactCanonical((tx) =>
        insertUpdateFixture(tx, {
          docId: created.id,
          epoch,
          seq,
          bytes: Y.encodeStateAsUpdate(source, before),
          principal: 'file-system',
          session: 'filesync',
          brainId,
          actorTimestamp: Date.now(),
        }),
      );
    text.insert(0, 'small page');
    await commit(1, new Uint8Array([0, 0]));
    await expect.poll(() => heard).toEqual([['grows.md', 10, undefined]]);

    holding = true;
    const small = Y.encodeStateVector(source);
    text.insert(text.length, ' and more');
    await commit(2, small);
    await reached.promise;
    await db.transaction((tx) =>
      writeHeadMirrorTransaction(tx, { docId: created.id, epoch, seq: 2, mdText: text.toString() }),
    );
    released.resolve();
    await held.collaborationPersistence.drain?.(5000, { stop: false });
    expect(heard).toEqual([['grows.md', 10, undefined]]);

    await held.changeSignal.loadMarkdownBytes(db);
    await held.changeSignal.loadMarkdownBytes(db);
    expect(heard).toEqual([
      ['grows.md', 10, undefined],
      ['grows.md', 19, 10],
    ]);
    source.destroy();
  } finally {
    released.resolve();
    await held.collaborationPersistence.drain?.(5000);
  }
});

test.for<{
  exposure: string;
  hadProjection: boolean;
  listedOversize: boolean;
  move?: boolean;
  inFlight?: 'older' | 'newer';
}>([
  { exposure: 'without a prior projection', hadProjection: false, listedOversize: true },
  {
    exposure: 'with the same previously projected size',
    hadProjection: true,
    listedOversize: true,
  },
  { exposure: 'after ordinary small-page activity', hadProjection: false, listedOversize: false },
  {
    exposure: 'when the exposed page moves before projection',
    hadProjection: true,
    listedOversize: true,
    move: true,
  },
  {
    exposure: 'when projection overtakes the disk read',
    hadProjection: true,
    listedOversize: true,
    inFlight: 'older',
  },
  {
    exposure: 'when a current oversized disk sample is newer than the small projection',
    hadProjection: true,
    listedOversize: true,
    inFlight: 'newer',
  },
])(
  'the files signal reflects listed editability $exposure',
  async ({ hadProjection, listedOversize, move, inFlight }, { onTestFinished, signal }) => {
    const local = await createBrainStorageProviders({
      archive: ARCHIVE_OFF,
      db,
      brainId,
      holderId: randomUUID(),
      persistedSearch: true,
    });
    const small = '# Small page\n';
    const oversizedBytes = DOCUMENT_OPEN_BYTE_LIMIT + 1;
    const fallbackBytes = listedOversize ? oversizedBytes : Buffer.byteLength(small);
    const name = storedDocumentPath('notes/trimmed.md');
    const diskReadStarted = Promise.withResolvers<void>();
    const releaseDiskRead = Promise.withResolvers<void>();
    const runtime = await createBrainRuntime({
      projectId: brainId,
      websiteTransport: { fetch: globalThis.fetch },
      principalResolver: {
        name: 'test',
        resolve: async () => ({
          outcome: 'resolved',
          principal: { id: 'person', sessionId: 'session', source: 'test' },
        }),
      },
      storage: local,
      maxResidentDocuments: 10,
      localPageEditingLine: true,
      acceptLocalAlias: true,
      serverInstanceId: brainId,
      pageIdentityFallback: async () => {
        diskReadStarted.resolve();
        if (inFlight) await releaseDiskRead.promise;
        return new Map([
          [
            name,
            {
              title: 'Trimmed',
              size: fallbackBytes,
              ...(inFlight === 'newer' && { isCurrent: () => true }),
            },
          ],
        ]);
      },
    });
    onTestFinished(() => runtime.destroy());
    signal.throwIfAborted();
    const document = new Y.Doc();
    onTestFinished(() => document.destroy());
    let pendingListing: Promise<number> | undefined;
    onTestFinished(async () => {
      releaseDiskRead.resolve();
      await pendingListing?.catch(() => {});
    });
    const systemDoc = runtime.hocuspocus.documents.get(SYSTEM_DOC_NAME);
    assert(systemDoc);
    const broadcast = vi.spyOn(systemDoc, 'broadcastStateless');
    onTestFinished(() => broadcast.mockRestore());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const created = await local.docRegistry.create(name);
    assert(created.ok);
    const epoch = local.docRegistry.currentEpochForPath(name);
    assert(epoch);
    const source = document.getText('source');
    const write = (seq: number, value: string) => {
      const before = Y.encodeStateVector(document);
      document.transact(() => {
        source.delete(0, source.length);
        source.insert(0, value);
      });
      return local.transactCanonical((tx) =>
        insertUpdateFixture(tx, {
          docId: created.id,
          epoch,
          seq,
          bytes: Y.encodeStateAsUpdate(document, before),
          principal: 'file-system',
          session: 'filesync',
          brainId,
          actorTimestamp: Date.now(),
        }),
      );
    };
    const project = async (seq: number, mdText = small) => {
      expect(
        await db.transaction((tx) =>
          writeHeadMirrorTransaction(tx, { docId: created.id, epoch, seq, mdText }),
        ),
      ).toBe(true);
      await local.changeSignal.loadMarkdownBytes(db);
    };
    const listedSize = async () => {
      const response = await runtime.httpApi(
        new Request('http://project.test/v1/brains/local/files?recursive=true', {
          headers: { 'openknowledge-connection-type': 'cli' },
        }),
      );
      expect(response.status).toBe(200);
      return (await response.json()).items.find((item: { id: string }) => item.id === created.id)
        ?.size;
    };

    if (hadProjection) {
      await write(1, small);
      await project(1);
    }
    const largeSeq = hadProjection ? 2 : 1;
    await write(largeSeq, listedOversize ? 'a'.repeat(oversizedBytes) : small);
    signal.throwIfAborted();
    vi.runOnlyPendingTimers();
    broadcast.mockClear();
    if (inFlight) {
      pendingListing = listedSize();
      await Promise.race([
        diskReadStarted.promise,
        pendingListing.then(() => {
          throw new Error('The listing resolved before reading the disk fallback');
        }),
      ]);
    } else {
      expect(await listedSize()).toBe(fallbackBytes);
    }
    expect(new Map(local.changeSignal.getIndex()).get(name)?.size).toBe(
      hadProjection ? Buffer.byteLength(small) : 0,
    );
    if (move) {
      expect(
        await local.docRegistry.rename({
          scope: 'doc',
          from: name,
          to: storedDocumentPath('moved/trimmed.md'),
          attribution: { actor: 'agent-exec', session: 'move-listed-page', summary: undefined },
        }),
      ).toMatchObject({ ok: true });
    }
    if (move) {
      signal.throwIfAborted();
      vi.runOnlyPendingTimers();
      broadcast.mockClear();
    }

    const finalSeq = listedOversize ? largeSeq + 1 : largeSeq;
    if (listedOversize) await write(finalSeq, small);
    await project(finalSeq);
    if (inFlight) {
      releaseDiskRead.resolve();
      expect(await pendingListing).toBe(
        inFlight === 'older' ? Buffer.byteLength(small) : oversizedBytes,
      );
    }
    if (inFlight === 'newer') {
      const trimmed = '# Other page\n';
      await write(finalSeq + 1, trimmed);
      await project(finalSeq + 1, trimmed);
    }
    signal.throwIfAborted();
    vi.runOnlyPendingTimers();
    const files = broadcast.mock.calls
      .map(([payload]) => CC1DerivedViewPayloadSchema.safeParse(JSON.parse(payload)))
      .flatMap((result) =>
        result.success && result.data.ch === 'files' ? [result.data.dirs] : [],
      );
    expect(await listedSize()).toBe(Buffer.byteLength(small));
    expect(files).toEqual(
      listedOversize && inFlight !== 'older' ? [[move ? 'moved' : 'notes']] : [],
    );
  },
);

test('a text document renamed to a page keeps a stored head that holds its links, and loses them when renamed back, with no further write', async () => {
  lease = await storage.lease.acquire();
  const created = await storage.docRegistry.create(storedDocumentPath('ideas.txt'));
  if (!created.ok) throw new Error('Could not create fixture');
  const epoch = storage.docRegistry.currentEpochForPath(storedDocumentPath('ideas.txt'));
  if (!epoch) throw new Error('Missing epoch');
  const source = new Y.Doc();
  const content = 'See [x](other.md) for more.\n';
  source.getText('source').insert(0, content);
  await storage.transactCanonical((tx) =>
    insertUpdateFixture(tx, {
      docId: created.id,
      epoch,
      seq: 1,
      bytes: Y.encodeStateAsUpdate(source),
      principal: 'file-system',
      session: 'filesync',
      brainId,
      actorTimestamp: Date.now(),
    }),
  );
  source.destroy();
  const mirrorSeq = async () =>
    (await db.query<{ seq: number }>('SELECT seq FROM doc_md_heads WHERE doc_id = ?', [created.id]))
      .rows[0]?.seq;
  await expect.poll(mirrorSeq).toBe(1);
  const linksToOther = async () =>
    (
      await db.query<{ links: string }>(
        "SELECT l.links FROM lg_doc l JOIN docs d ON d.doc_id = l.doc_id WHERE d.doc_id = ? AND l.links LIKE '%other.md%'",
        [created.id],
      )
    ).rows.map((row) => row.links);
  expect(await linksToOther()).toEqual([]);

  const renamed = await storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('ideas.txt'),
    to: storedDocumentPath('ideas.md'),
    attribution: { actor: 'agent-exec', session: 'rename-test', summary: undefined },
  });
  expect(renamed).toMatchObject({ ok: true });

  await expect.poll(linksToOther).toEqual(['[[2,"other.md"]]']);
  const heads = await storage.collaborationPersistence.readStoredHeads();
  expect(heads.filter((head) => head.name === 'ideas.md').map((head) => head.content)).toEqual([
    content,
  ]);
  expect(await mirrorSeq()).toBe(1);

  const renamedBack = await storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('ideas.md'),
    to: storedDocumentPath('ideas.txt'),
    attribution: { actor: 'agent-exec', session: 'rename-test', summary: undefined },
  });
  expect(renamedBack).toMatchObject({ ok: true });
  expect(await linksToOther()).toEqual([]);
  expect(await mirrorSeq()).toBe(1);
});
