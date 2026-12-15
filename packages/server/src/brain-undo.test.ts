import { type Document, Hocuspocus } from '@hocuspocus/server';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { type AgentDirectConnection, AgentSessionManager } from './agent-sessions.ts';
import { withBrainActionScope } from './brain-action-authority.ts';
import { admitResidentDocument } from './brain-admission.ts';
import { undoBrainDocument, undoRefusedBeforeStarting } from './brain-undo.ts';
import { createDocExtensions } from './doc-extensions.ts';
import { type AdmissionOwner, DocumentAdmission } from './document-admission.ts';

const docExtensions = createDocExtensions();

test('a bound undo without authority is refused on a provider without undo capture', async () => {
  const hocuspocus = new Hocuspocus({ quiet: true });
  const sessionManager = new AgentSessionManager(hocuspocus, { minEvictableIdleMs: 0 });
  onTestFinished(async () => {
    await sessionManager.closeAll();
    await Promise.all(
      [...hocuspocus.documents.values()].map((doc) => hocuspocus.unloadDocument(doc)),
    );
  });
  const session = await sessionManager.getSession('notes', 'agent-1');
  const { document } = session.dc;
  const source = document.getText('source');
  source.insert(0, 'original');
  document.transact(() => source.insert(source.length, ' edited'), session.origin);
  await expect(
    withBrainActionScope({ require: async () => ({ assertCurrent() {} }) }, () =>
      undoBrainDocument(
        { docExtensions, sessionManager, persistence: {} },
        { docName: 'notes', sessionId: 'agent-1', steps: 1 },
        { actor: 'viewer', session: 'session' },
      ),
    ),
  ).rejects.toThrow('Bound project mutation is missing action authority');
  expect(source.toString()).toBe('original edited');
  expect(session.um.undoStack).toHaveLength(1);
  await expect(
    sessionManager.unloadIdleDocumentsUntil(() => !sessionManager.hasSession('notes', 'agent-1')),
  ).resolves.toBe(true);
});

test('undo retains its session through persistence and releases it after completion', async () => {
  const hocuspocus = new Hocuspocus({ quiet: true });
  const sessionManager = new AgentSessionManager(hocuspocus, { minEvictableIdleMs: 0 });
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let undo: ReturnType<typeof undoBrainDocument> | undefined;
  onTestFinished(async () => {
    resume.resolve();
    if (undo) await Promise.allSettled([undo]);
    await sessionManager.closeAll();
    await Promise.all(
      [...hocuspocus.documents.values()].map((doc) => hocuspocus.unloadDocument(doc)),
    );
  });
  const name = 'notes.txt';
  const agentId = 'agent-1';
  const session = await sessionManager.getSession(name, agentId);
  const source = session.dc.document.getText('source');
  source.insert(0, 'original');
  session.dc.document.transact(() => source.insert(source.length, ' edited'), session.origin);
  undo = undoBrainDocument(
    {
      docExtensions,
      sessionManager,
      persistence: {
        captureUndoWrite: async ({ transact }) => {
          entered.resolve();
          await resume.promise;
          return transact();
        },
      },
    },
    { docName: name, sessionId: agentId, steps: 1 },
    { actor: agentId, session: 'session' },
  );
  try {
    await entered.promise;
    await expect(
      sessionManager.unloadIdleDocumentsUntil(() => !sessionManager.hasSession(name, agentId)),
    ).resolves.toBe(false);
    expect(sessionManager.hasSession(name, agentId)).toBe(true);
    expect(source.toString()).toBe('original edited');
    resume.resolve();
    await expect(undo).resolves.toMatchObject({ docName: name, undone: true });
    expect(source.toString()).toBe('original');
    await expect(
      sessionManager.unloadIdleDocumentsUntil(() => !sessionManager.hasSession(name, agentId)),
    ).resolves.toBe(true);
  } finally {
    resume.resolve();
    await Promise.allSettled([undo]);
  }
});

test('a text document undo that would take it past 512 KiB is refused through document admission, which it releases', async () => {
  const name = 'qa/big.ts';
  const document = Object.assign(new Y.Doc(), {
    name,
    awareness: { setLocalState() {}, setLocalStateField() {} },
  });
  const connection = {
    document,
    disconnect: async () => {},
    isDisconnected: () => false,
    transact: () => {},
  } as unknown as AgentDirectConnection;
  const sessionManager = new AgentSessionManager({
    openDirectConnection: async () => connection,
  } as never);
  onTestFinished(() => sessionManager.closeAll());
  const session = await sessionManager.getSession(name, 'agent-grower');
  const source = document.getText('source');
  const member = { source: 'member' };
  document.transact(() => source.insert(0, 'a'.repeat(DOCUMENT_OPEN_BYTE_LIMIT - 100)), member);
  document.transact(() => source.delete(0, 1_000), session.origin);
  session.um.stopCapturing();
  document.transact(() => source.insert(0, 'm'.repeat(1_000)), member);
  const before = source.toString();

  const admission = new DocumentAdmission({
    registry: {
      idForName: () => undefined,
      nameForId: () => undefined,
      list: () => [],
      currentEpochForName: () => undefined,
    },
    timers: { setTimeout: () => undefined, clearTimeout: () => {} },
  });
  onTestFinished(() => admission.destroy());
  const owners: AdmissionOwner[] = [];
  const refusal = await undoBrainDocument(
    {
      docExtensions,
      sessionManager,
      persistence: { pageGrowthLimit: DOCUMENT_OPEN_BYTE_LIMIT },
      admitDocument: async (admitted, resident) => {
        const owner = await admitResidentDocument(
          admission,
          { documents: new Map([[admitted, resident as Document]]) },
          admitted,
          resident,
        );
        owners.push(owner);
        return owner;
      },
    },
    { docName: name, sessionId: 'agent-grower', steps: 1 },
    { actor: 'agent-grower', session: 'mcp-grower', summary: undefined },
  ).catch((error: unknown) => error);

  expect(refusal).toMatchObject({
    reason: 'document-too-large',
    message: expect.stringContaining(`${DOCUMENT_OPEN_BYTE_LIMIT + 900} UTF-8 bytes`),
  });
  expect(owners).toHaveLength(1);
  expect(owners[0]?.released).toBe(true);
  expect(source.toString()).toBe(before);
  expect(session.um.undoStack).toHaveLength(1);
});

test('a refusal before the undo starts is marked as leaving the session untouched', async () => {
  const hocuspocus = new Hocuspocus({ quiet: true });
  const sessionManager = new AgentSessionManager(hocuspocus, { minEvictableIdleMs: 0 });
  onTestFinished(async () => {
    await sessionManager.closeAll();
    await Promise.all(
      [...hocuspocus.documents.values()].map((doc) => hocuspocus.unloadDocument(doc)),
    );
  });
  const session = await sessionManager.getSession('notes', 'agent-1');
  const { document } = session.dc;
  const source = document.getText('source');
  document.transact(() => source.insert(0, 'edited'), session.origin);
  const settling = new Error('The document is settling.');
  const undo = (sessionId: string, admitDocument?: () => Promise<AdmissionOwner>) =>
    undoBrainDocument(
      {
        docExtensions,
        sessionManager,
        persistence: {},
        ...(admitDocument === undefined ? {} : { admitDocument }),
      },
      { docName: 'notes', sessionId, steps: 1 },
      { actor: 'agent', session: 'session', summary: undefined },
    );

  const refused = await undo('agent-1', () => Promise.reject(settling)).catch((error) => error);
  const missing = await undo('no-such-session').catch((error) => error);

  expect(refused).toBe(settling);
  expect(undoRefusedBeforeStarting(refused)).toBe(true);
  expect(undoRefusedBeforeStarting(missing)).toBe(true);
  expect(undoRefusedBeforeStarting(new Error('applied, then failed'))).toBe(false);
  expect(source.toString()).toBe('edited');
  expect(session.um.undoStack).toHaveLength(1);
});
