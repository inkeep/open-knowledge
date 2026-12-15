import { randomUUID } from 'node:crypto';
import {
  type beforeSyncPayload,
  Document,
  Hocuspocus,
  IncomingMessage,
  MessageType,
} from '@hocuspocus/server';
import {
  COLLABORATION_REJECTION,
  LINEAGE_EPOCH_KEY,
  SYSTEM_DOC_NAME,
} from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { DocumentClosingError } from './agent-sessions.ts';
import { HocuspocusAuthRejection } from './auth-token-schema.ts';
import { getMetrics, resetMetrics } from './metrics.ts';
import {
  bindResidentDocuments,
  refusingStaleResidentFrames,
  residentAttachable,
} from './resident-binding.ts';
import { parseDocId } from './storage/doc-id.ts';
import { createPagesOnFirstEdit } from './storage/first-edit-pages.ts';
import {
  type DocLifetime,
  type ResidentBinding,
  StaleResidentEditError,
  UnregisteredDocumentEditError,
} from './storage/providers.ts';

const LIFETIME: DocLifetime = { docId: parseDocId(randomUUID()), epoch: randomUUID() };
const writer = { actor: 'principal-person', session: 'tab-1' };
const cleanups: Array<() => unknown> = [];

beforeEach(() => resetMetrics());

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function lifetimesAnswering(kind: ResidentBinding['kind']) {
  const binding = vi.fn(
    (): ResidentBinding =>
      kind === 'current' || kind === 'ended' ? { kind, lifetime: LIFETIME } : { kind },
  );
  return { binding };
}

function collaboration() {
  const hocuspocus = new Hocuspocus({ quiet: true });
  cleanups.push(() => hocuspocus.closeConnections());
  return hocuspocus;
}

function syncFrame(documentName: string, payload: Uint8Array, readOnly = false) {
  const sent: Uint8Array[] = [];
  const document = new Document(documentName);
  cleanups.push(() => document.destroy());
  return {
    sent,
    payload: {
      documentName,
      document,
      type: messageYjsUpdate,
      payload,
      connection: {
        readOnly,
        messageAddress: documentName,
        send: (message: Uint8Array) => sent.push(message),
      },
    } as unknown as beforeSyncPayload,
  };
}

function typed(text: string, lineageEpoch?: string): Uint8Array {
  const doc = new Y.Doc();
  try {
    doc.getText('source').insert(0, text);
    if (lineageEpoch !== undefined) doc.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, lineageEpoch);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

function permissionDeniedReason(message: Uint8Array): { address: string; reason: string } {
  const incoming = new IncomingMessage(message);
  const address = incoming.readVarString();
  expect(incoming.readVarUint()).toBe(MessageType.Auth);
  expect(incoming.readVarUint()).toBe(1);
  return { address, reason: incoming.readVarString() };
}

function wrapped(beforeSync: (payload: beforeSyncPayload) => Promise<unknown>) {
  const wrapper = refusingStaleResidentFrames({ extension: { beforeSync } }).extension.beforeSync;
  if (wrapper === undefined) throw new Error('the wrapper dropped the sync hook');
  return wrapper;
}

async function refusalOf(pending: Promise<unknown> | undefined): Promise<unknown> {
  try {
    await pending;
  } catch (error) {
    return error;
  }
  throw new Error('the frame was accepted');
}

test('a resident attaches only while it is the mapped, undestroyed document of a current or first-edit lifetime', () => {
  const documents = new Map<string, Document>();
  const resident = new Document('notes.md');
  const replacement = new Document('notes.md');
  cleanups.push(
    () => resident.destroy(),
    () => replacement.destroy(),
  );
  documents.set('notes.md', resident);

  expect(
    residentAttachable({ documents }, lifetimesAnswering('current'), resident, 'notes.md'),
  ).toBe(true);
  expect(
    residentAttachable({ documents }, lifetimesAnswering('first-edit'), resident, 'notes.md'),
  ).toBe(true);
  expect(residentAttachable({ documents }, lifetimesAnswering('ended'), resident, 'notes.md')).toBe(
    false,
  );
  expect(
    residentAttachable({ documents }, lifetimesAnswering('invalid'), resident, 'notes.md'),
  ).toBe(false);

  documents.set('notes.md', replacement);
  expect(
    residentAttachable({ documents }, lifetimesAnswering('current'), resident, 'notes.md'),
  ).toBe(false);

  documents.set('notes.md', resident);
  resident.destroy();
  expect(
    residentAttachable({ documents }, lifetimesAnswering('current'), resident, 'notes.md'),
  ).toBe(false);
});

test('the binding check refuses a socket as temporarily unavailable and a direct open as closing', () => {
  const hocuspocus = collaboration();
  const lifetimes = lifetimesAnswering('ended');
  bindResidentDocuments(hocuspocus, lifetimes, () => false);
  const resident = new Document('notes.md');
  cleanups.push(() => resident.destroy());
  hocuspocus.documents.set('notes.md', resident);
  const bindDocument = hocuspocus.configuration.bindDocument;
  if (bindDocument === undefined) throw new Error('no binding check was installed');

  let socketRefusal: unknown;
  try {
    bindDocument({ document: resident, documentName: 'notes.md', transport: 'socket' });
  } catch (error) {
    socketRefusal = error;
  }
  expect(socketRefusal).toBeInstanceOf(HocuspocusAuthRejection);
  expect((socketRefusal as HocuspocusAuthRejection).reason).toBe(
    COLLABORATION_REJECTION.temporarilyUnavailable,
  );
  expect(() =>
    bindDocument({ document: resident, documentName: 'notes.md', transport: 'direct' }),
  ).toThrow(DocumentClosingError);
  expect(lifetimes.binding).toHaveBeenCalledWith(resident, 'notes.md');
});

test('the binding check never consults lifetimes for system or host-owned documents', () => {
  const hocuspocus = collaboration();
  const lifetimes = lifetimesAnswering('invalid');
  bindResidentDocuments(hocuspocus, lifetimes, (name) => name === '.agents/skills/probe/SKILL.md');
  const bindDocument = hocuspocus.configuration.bindDocument;
  if (bindDocument === undefined) throw new Error('no binding check was installed');

  for (const documentName of [SYSTEM_DOC_NAME, '.agents/skills/probe/SKILL.md']) {
    const document = new Document(documentName);
    cleanups.push(() => document.destroy());
    for (const transport of ['socket', 'direct'] as const)
      expect(() => bindDocument({ document, documentName, transport })).not.toThrow();
  }
  expect(lifetimes.binding).not.toHaveBeenCalled();
});

test('a direct open of a document whose lifetime ended is refused as closing and leaves nothing loaded', async () => {
  const hocuspocus = collaboration();
  bindResidentDocuments(hocuspocus, lifetimesAnswering('ended'), () => false);

  await expect(hocuspocus.openDirectConnection('notes.md')).rejects.toBeInstanceOf(
    DocumentClosingError,
  );

  expect(hocuspocus.documents.has('notes.md')).toBe(false);
  expect(hocuspocus.unloadingDocuments.has('notes.md')).toBe(false);
});

test('a direct open of a current lifetime attaches to the mapped document', async () => {
  const hocuspocus = collaboration();
  bindResidentDocuments(hocuspocus, lifetimesAnswering('current'), () => false);

  const connection = await hocuspocus.openDirectConnection('notes.md');
  cleanups.push(() => connection.disconnect());

  expect(hocuspocus.documents.get('notes.md')).toBe(connection.document);
  expect(connection.document?.getConnectionsCount()).toBe(1);
});

test("a stale resident's frame is refused as a lineage mismatch, its client told to reload, and counted apart from foreign frames", async () => {
  const stale = new StaleResidentEditError(storedDocumentPath('notes.md'));
  const { payload, sent } = syncFrame('notes.md', typed('typed into the deleted page'));

  const refusal = await refusalOf(
    wrapped(async () => {
      throw stale;
    })(payload),
  );

  expect(refusal).toBeInstanceOf(HocuspocusAuthRejection);
  expect((refusal as HocuspocusAuthRejection).reason).toBe('doc-lineage-mismatch');
  expect(sent.map(permissionDeniedReason)).toEqual([
    { address: 'notes.md', reason: 'doc-lineage-mismatch' },
  ]);
  expect(getMetrics().staleResidentFrameCount).toBe(1);
  expect(getMetrics().docLineageForeignFrameCount).toBe(0);
});

test("a first edit carrying another page's lineage is refused as a lineage mismatch, never created", async () => {
  const create = vi.fn(async () => ({ ok: true }) as const);
  const firstEdit = createPagesOnFirstEdit(
    async () => {
      throw new UnregisteredDocumentEditError(storedDocumentPath('notes/new.md'), writer);
    },
    create,
    { error: () => {}, warn: () => {} },
  );
  const { payload, sent } = syncFrame('notes/new.md', typed('typed in the old page', 'epoch-old'));

  const refusal = await refusalOf(wrapped(firstEdit)(payload));

  expect(refusal).toBeInstanceOf(HocuspocusAuthRejection);
  expect((refusal as HocuspocusAuthRejection).reason).toBe('doc-lineage-mismatch');
  expect(sent.map(permissionDeniedReason)).toEqual([
    { address: 'notes/new.md', reason: 'doc-lineage-mismatch' },
  ]);
  expect(create).not.toHaveBeenCalled();
  expect(getMetrics().docLineageForeignFrameCount).toBe(1);
  expect(getMetrics().staleResidentFrameCount).toBe(0);
});

test('every other refusal passes through the frame wrapper unchanged and tells the client nothing', async () => {
  const readOnly = new UnregisteredDocumentEditError(storedDocumentPath('notes/new.md'), writer);
  const readOnlyEdit = createPagesOnFirstEdit(
    async () => {
      throw readOnly;
    },
    vi.fn(),
    { error: () => {}, warn: () => {} },
  );
  const elsewhere = new StaleResidentEditError(storedDocumentPath('other.md'));
  const failure = new Error('the store is unavailable');
  const throwing = (error: Error) => async () => {
    throw error;
  };
  const cases = [
    { beforeSync: readOnlyEdit, expected: readOnly, documentName: 'notes/new.md', readOnly: true },
    {
      beforeSync: throwing(elsewhere),
      expected: elsewhere,
      documentName: 'notes.md',
      readOnly: false,
    },
    { beforeSync: throwing(failure), expected: failure, documentName: 'notes.md', readOnly: false },
  ];

  for (const { beforeSync, expected, documentName, readOnly: refusedReadOnly } of cases) {
    const { payload, sent } = syncFrame(documentName, typed('typed'), refusedReadOnly);
    expect(await refusalOf(wrapped(beforeSync)(payload))).toBe(expected);
    expect(sent).toEqual([]);
  }
  expect(getMetrics().docLineageForeignFrameCount).toBe(0);
  expect(getMetrics().staleResidentFrameCount).toBe(0);
});

test('an accepted frame passes through the frame wrapper with its result', async () => {
  const { payload, sent } = syncFrame('notes.md', typed('typed'));

  await expect(wrapped(async () => 'persisted')(payload)).resolves.toBe('persisted');
  expect(sent).toEqual([]);
});

test('a persistence without a sync hook is returned unchanged', () => {
  const persistence = { extension: {} };

  expect(refusingStaleResidentFrames(persistence)).toBe(persistence);
});
