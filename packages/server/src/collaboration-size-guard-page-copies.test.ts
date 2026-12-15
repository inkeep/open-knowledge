import {
  type afterHandleMessagePayload,
  type beforeSyncPayload,
  Document,
} from '@hocuspocus/server';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { deriveFragmentFromYtext } from './bridge-intake.ts';
import { createCollaborationSizeGuard } from './collaboration-size-guard.ts';
import { createDocExtensions } from './doc-extensions.ts';
import { ResidentSlots } from './resident-limit.ts';

vi.mock('yjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('yjs')>();
  return { ...actual, encodeStateAsUpdate: vi.fn(actual.encodeStateAsUpdate) };
});

const docExtensions = createDocExtensions();
const encodeStateAsUpdate = vi.mocked(Y.encodeStateAsUpdate);

afterEach(() => {
  encodeStateAsUpdate.mockClear();
});

function frame(document: Document, payload: Uint8Array): beforeSyncPayload {
  return {
    documentName: document.name,
    document,
    payload,
    type: 2,
    connection: { readOnly: false, messageAddress: document.name, send() {} },
  } as beforeSyncPayload;
}

function largePage(): Document {
  const document = new Document('large.md');
  const paragraphs = Array.from(
    { length: 4000 },
    (_, index) => `Paragraph ${index} ${'w'.repeat(80)}.`,
  );
  document.getText('source').insert(0, `${paragraphs.join('\n\n')}\n`);
  deriveFragmentFromYtext(document);
  return document;
}

function firstText(doc: Y.Doc): Y.XmlText {
  const paragraph = doc.getXmlFragment('default').get(0);
  if (!(paragraph instanceof Y.XmlElement)) throw new Error('Expected paragraph');
  const text = paragraph.get(0);
  if (!(text instanceof Y.XmlText)) throw new Error('Expected paragraph text');
  return text;
}

async function admitKeystroke(document: Document, type: (peer: Y.Doc) => void): Promise<number> {
  const guard = createCollaborationSizeGuard(docExtensions);
  const peer = new Y.Doc();
  try {
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(document));
    const before = Y.encodeStateVector(peer);
    type(peer);
    const message = frame(document, Y.encodeStateAsUpdate(peer, before));
    encodeStateAsUpdate.mockClear();
    await expect(guard.beforeSync?.(message)).resolves.toBeUndefined();
    const pageCopies = encodeStateAsUpdate.mock.calls.filter(([doc]) => doc === document).length;
    await guard.afterHandleMessage?.({
      connection: message.connection,
    } as afterHandleMessagePayload);
    return pageCopies;
  } finally {
    peer.destroy();
  }
}

test('a rich-text keystroke on a large page is admitted without copying the page', async () => {
  const document = largePage();
  try {
    expect(document.getText('source').length).toBeGreaterThan(350_000);
    expect(await admitKeystroke(document, (peer) => firstText(peer).insert(0, 'y'))).toBe(0);
  } finally {
    document.destroy();
  }
});

test('a source keystroke on a large page is admitted without copying the page', async () => {
  const document = largePage();
  try {
    expect(await admitKeystroke(document, (peer) => peer.getText('source').insert(0, 'y'))).toBe(0);
  } finally {
    document.destroy();
  }
});

test('a keystroke in a brain over its resident budget is refused without copying the page', async () => {
  const document = largePage();
  const overBudget = new ResidentSlots(10, () => ['other.md'], {
    bytes: 1_000,
    unloadedBytes: 0,
    loadingSizeOf: () => undefined,
    sizeOf: (name) => (name === 'other.md' ? 2_000 : undefined),
    grownSizeOf: () => undefined,
  });
  const guard = createCollaborationSizeGuard(docExtensions, () => overBudget);
  const peer = new Y.Doc();
  try {
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(document));
    const before = Y.encodeStateVector(peer);
    firstText(peer).insert(0, 'y');
    const message = frame(document, Y.encodeStateAsUpdate(peer, before));
    encodeStateAsUpdate.mockClear();
    await expect(guard.beforeSync?.(message)).rejects.toMatchObject({ reason: 'resident-limit' });
    expect(encodeStateAsUpdate.mock.calls.filter(([doc]) => doc === document)).toHaveLength(0);
  } finally {
    peer.destroy();
    document.destroy();
  }
});

test('a keystroke on a page holding back structs it cannot release is admitted without copying the page', async () => {
  const document = largePage();
  const absent = new Y.Doc();
  try {
    Y.applyUpdate(absent, Y.encodeStateAsUpdate(document));
    absent.getText('source').insert(0, 'a');
    const afterFirst = Y.encodeStateVector(absent);
    absent.getText('source').insert(0, 'b');
    Y.applyUpdate(document, Y.encodeStateAsUpdate(absent, afterFirst));
    expect(document.store.pendingStructs).not.toBeNull();
    expect(
      await admitKeystroke(document, (typist) => typist.getText('source').insert(0, 'y')),
    ).toBe(0);
  } finally {
    absent.destroy();
    document.destroy();
  }
});

test('in a brain over its resident budget, a small edit that shortens the page is admitted', async () => {
  const document = new Document('page.md');
  document.getText('source').insert(0, 'a long word here\n');
  const overBudget = new ResidentSlots(10, () => ['other.md'], {
    bytes: 1_000,
    unloadedBytes: 0,
    loadingSizeOf: () => undefined,
    sizeOf: (name) => (name === 'other.md' ? 2_000 : undefined),
    grownSizeOf: () => undefined,
  });
  const guard = createCollaborationSizeGuard(docExtensions, () => overBudget);
  const peer = new Y.Doc();
  try {
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(document));
    const before = Y.encodeStateVector(peer);
    peer.transact(() => {
      peer.getText('source').delete(2, 4);
      peer.getText('source').insert(2, 'w');
    });
    const message = frame(document, Y.encodeStateAsUpdate(peer, before));
    await expect(guard.beforeSync?.(message)).resolves.toBeUndefined();
    await guard.afterHandleMessage?.({
      connection: message.connection,
    } as afterHandleMessagePayload);
  } finally {
    peer.destroy();
    document.destroy();
  }
});
