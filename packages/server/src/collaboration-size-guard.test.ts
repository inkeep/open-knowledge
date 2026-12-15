import {
  type afterHandleMessagePayload,
  type beforeSyncPayload,
  Document,
} from '@hocuspocus/server';
import { documentSourceBytes } from '@inkeep/openknowledge-core';
import { expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { deriveFragmentFromYtext } from './bridge-intake.ts';
import { createCollaborationSizeGuard } from './collaboration-size-guard.ts';
import { createDocExtensions } from './doc-extensions.ts';
import { acquireDocumentMutation } from './document-mutation.ts';
import { mdManager, schema } from './md-manager.ts';
import { getMetrics } from './metrics.ts';
import { setupServerObservers } from './server-observers.ts';
import * as telemetryApi from './telemetry-api.ts';

const docExtensions = createDocExtensions();

function frame(document: Document, payload: Uint8Array): beforeSyncPayload {
  return {
    documentName: document.name,
    document,
    payload,
    type: 2,
    connection: { readOnly: false, messageAddress: document.name, send() {} },
  } as beforeSyncPayload;
}

test('a pending frame is checked against the preceding applied update, not its earlier preview', async () => {
  const guard = createCollaborationSizeGuard(docExtensions);
  const document = new Document('growth');
  const peers = [new Y.Doc(), new Y.Doc()];
  try {
    document.getText('source').insert(0, 'seed\n');
    const updates = peers.map((peer, index) => {
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(document));
      const before = Y.encodeStateVector(peer);
      peer.getText('source').insert(0, String(index).repeat(300_000));
      return Y.encodeStateAsUpdate(peer, before);
    });
    const firstUpdate = updates[0];
    const secondUpdate = updates[1];
    if (firstUpdate === undefined || secondUpdate === undefined)
      throw new Error('Both peer updates must be prepared');
    const first = frame(document, firstUpdate);
    const second = frame(document, secondUpdate);
    await guard.beforeSync?.(first);
    let finished = false;
    const next = Promise.resolve(guard.beforeSync?.(second)).then(
      () => {
        finished = true;
        return { accepted: true };
      },
      (error: unknown) => {
        finished = true;
        return { accepted: false, error };
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(finished).toBe(false);
    Y.applyUpdate(document, first.payload);
    await guard.afterHandleMessage?.({
      connection: first.connection,
    } as afterHandleMessagePayload);
    expect(await next).toMatchObject({
      accepted: false,
      error: { reason: 'document-open-too-large' },
    });
    expect(document.getText('source').length).toBe(300_005);
  } finally {
    for (const peer of peers) peer.destroy();
    document.destroy();
  }
});

test('a temporarily read-only connection cannot bypass validation before admission restores access', async () => {
  const document = new Document('growth');
  const peer = new Y.Doc();
  try {
    peer.getText('source').insert(0, 'x'.repeat(524_289));
    const message = frame(document, Y.encodeStateAsUpdate(peer));
    message.connection.readOnly = true;
    await expect(
      createCollaborationSizeGuard(docExtensions).beforeSync?.(message),
    ).rejects.toMatchObject({
      reason: 'document-open-too-large',
    });
    expect(document.getText('source').length).toBe(0);
  } finally {
    peer.destroy();
    document.destroy();
  }
});

test('a small rich-text edit that would take a CRLF page past the page-open limit is refused', async () => {
  const document = new Document('growth');
  const peer = new Y.Doc();
  try {
    document.getText('source').insert(0, `${'x'.repeat(524_279)}\r\n\r\ny\r\n`);
    deriveFragmentFromYtext(document);
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(document));
    const before = Y.encodeStateVector(peer);
    const paragraph = peer.getXmlFragment('default').get(0);
    if (!(paragraph instanceof Y.XmlElement)) throw new Error('Expected paragraph');
    const text = paragraph.get(0);
    if (!(text instanceof Y.XmlText)) throw new Error('Expected paragraph text');
    text.insert(0, 'abc');
    await expect(
      createCollaborationSizeGuard(docExtensions).beforeSync?.(
        frame(document, Y.encodeStateAsUpdate(peer, before)),
      ),
    ).rejects.toMatchObject({
      reason: 'document-open-too-large',
    });
    expect(document.getText('source').length).toBe(524_286);
  } finally {
    peer.destroy();
    document.destroy();
  }
});

function pasteParagraphs(peer: Y.Doc, count: number): void {
  const paragraphs = Array.from({ length: count }, (_, index) => {
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText(`pasted line ${index}`)]);
    return paragraph;
  });
  const fragment = peer.getXmlFragment('default');
  fragment.insert(fragment.length, paragraphs);
}

const PAGE_OPEN_LIMIT = 524_288;

function peerFrame(document: Y.Doc, edit: (peer: Y.Doc) => void): Uint8Array {
  const peer = new Y.Doc();
  try {
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(document));
    const before = Y.encodeStateVector(peer);
    edit(peer);
    return Y.encodeStateAsUpdate(peer, before);
  } finally {
    peer.destroy();
  }
}

function pasteParagraphsFrame(document: Y.Doc): Uint8Array {
  return peerFrame(document, (peer) => pasteParagraphs(peer, 300));
}

function settledGrowth(source: string, edit: (document: Y.Doc) => Uint8Array): number {
  const document = new Y.Doc();
  document.getText('source').insert(0, source);
  deriveFragmentFromYtext(document);
  const detach = setupServerObservers({
    doc: document,
    xmlFragment: document.getXmlFragment('default'),
    ytext: document.getText('source'),
    mdManager,
    schema,
    docName: 'settled.md',
    deferGuardEnabled: false,
    telemetry: 'silent',
  });
  try {
    const before = documentSourceBytes(document.getText('source').toString());
    Y.applyUpdate(document, edit(document));
    return documentSourceBytes(document.getText('source').toString()) - before;
  } finally {
    detach();
    document.destroy();
  }
}

async function admits(source: string, edit: (document: Y.Doc) => Uint8Array): Promise<boolean> {
  const document = new Document('growth');
  const guard = createCollaborationSizeGuard(docExtensions);
  try {
    document.getText('source').insert(0, source);
    deriveFragmentFromYtext(document);
    const message = frame(document, edit(document));
    const refusal = await Promise.resolve(guard.beforeSync?.(message)).then(
      () => undefined,
      (error: unknown) => error,
    );
    await guard.afterHandleMessage?.({
      connection: message.connection,
    } as afterHandleMessagePayload);
    if (refusal === undefined) return true;
    expect(refusal).toMatchObject({ reason: 'document-open-too-large' });
    return false;
  } finally {
    document.destroy();
  }
}

function pagePasteFrame(document: Document, pageBytes: number): beforeSyncPayload {
  document.getText('source').insert(0, `${'x'.repeat(pageBytes - 1)}\n`);
  deriveFragmentFromYtext(document);
  return frame(document, pasteParagraphsFrame(document));
}

test('a large rich-text paste that fits near the page-open limit is admitted and stays within it', async () => {
  const document = new Document('growth');
  const guard = createCollaborationSizeGuard(docExtensions);
  const message = pagePasteFrame(document, 510_000);
  const detach = setupServerObservers({
    doc: document,
    xmlFragment: document.getXmlFragment('default'),
    ytext: document.getText('source'),
    mdManager,
    schema,
    docName: document.name,
    deferGuardEnabled: false,
  });
  try {
    expect(510_000 + 2 * message.payload.byteLength).toBeGreaterThan(524_288);
    await expect(guard.beforeSync?.(message)).resolves.toBeUndefined();
    Y.applyUpdate(document, message.payload);
    const settled = new TextEncoder().encode(document.getText('source').toString()).byteLength;
    expect(settled).toBeGreaterThan(510_000);
    expect(settled).toBeLessThanOrEqual(524_288);
  } finally {
    detach();
    await guard.afterHandleMessage?.({
      connection: message.connection,
    } as afterHandleMessagePayload);
    document.destroy();
  }
});

test('a large rich-text paste that would cross the page-open limit is refused', async () => {
  const document = new Document('growth');
  try {
    const message = pagePasteFrame(document, 522_000);
    await expect(
      createCollaborationSizeGuard(docExtensions).beforeSync?.(message),
    ).rejects.toMatchObject({ reason: 'document-open-too-large' });
    expect(document.getXmlFragment('default').length).toBe(1);
  } finally {
    document.destroy();
  }
});

test.each([
  ['a CRLF page', (bytes: number) => `${'x'.repeat(bytes - 2)}\r\n`],
  [
    'a page stored in non-canonical markdown',
    (bytes: number) => {
      const body = '## H\n- item\n'.repeat(200);
      return `${body}${'x'.repeat(bytes - body.length - 1)}\n`;
    },
  ],
])(
  'on %s, a large paste is admitted exactly when the settled page stays within the page-open limit',
  async (_shape, page) => {
    const sample = page(60_000);
    expect(mdManager.serialize(mdManager.parse(sample))).not.toBe(sample);
    const growth = settledGrowth(sample, pasteParagraphsFrame);
    const fitting = PAGE_OPEN_LIMIT - growth;
    expect(fitting + settledGrowth(page(fitting), pasteParagraphsFrame)).toBe(PAGE_OPEN_LIMIT);
    expect(await admits(page(fitting), pasteParagraphsFrame)).toBe(true);
    expect(await admits(page(fitting + 1), pasteParagraphsFrame)).toBe(false);
  },
);

test('a small frame that releases held-back structs is sized with them', async () => {
  const document = new Document('growth');
  const guard = createCollaborationSizeGuard(docExtensions);
  const peer = new Y.Doc();
  try {
    document.getText('source').insert(0, 'y'.repeat(PAGE_OPEN_LIMIT - 20_000));
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(document));
    const start = Y.encodeStateVector(peer);
    const source = peer.getText('source');
    source.insert(source.length, 'a');
    const afterFirst = Y.encodeStateVector(peer);
    const first = Y.encodeStateAsUpdate(peer, start);
    source.insert(source.length, 'x'.repeat(30_000));
    const held = frame(document, Y.encodeStateAsUpdate(peer, afterFirst));
    await expect(guard.beforeSync?.(held)).resolves.toBeUndefined();
    Y.applyUpdate(document, held.payload);
    await guard.afterHandleMessage?.({ connection: held.connection } as afterHandleMessagePayload);
    expect(document.store.pendingStructs).not.toBeNull();
    await expect(guard.beforeSync?.(frame(document, first))).rejects.toMatchObject({
      reason: 'document-open-too-large',
    });
  } finally {
    peer.destroy();
    document.destroy();
  }
});

test.each([
  [
    'a one-byte keystroke',
    (document: Y.Doc) => peerFrame(document, (typist) => typist.getText('source').insert(0, 'k')),
  ],
  [
    'a deletion',
    (document: Y.Doc) => peerFrame(document, (typist) => typist.getText('source').delete(0, 1)),
  ],
  ['an update the page already holds', (document: Y.Doc) => peerFrame(document, () => undefined)],
])(
  '%s sent after a local write makes held-back structs releasable is sized with them',
  async (_frame, nextFrame) => {
    const document = new Document('growth');
    const guard = createCollaborationSizeGuard(docExtensions);
    const future = new Y.Doc();
    const peer = new Y.Doc();
    try {
      document.getText('source').insert(0, 'y'.repeat(PAGE_OPEN_LIMIT - 20_000));
      Y.applyUpdate(future, Y.encodeStateAsUpdate(document));
      future.clientID = document.clientID;
      future.getText('source').insert(0, 'f');
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(future));
      const afterFuture = Y.encodeStateVector(peer);
      peer.getText('source').insert(1, 'x'.repeat(30_000));
      const held = frame(document, Y.encodeStateAsUpdate(peer, afterFuture));
      await expect(guard.beforeSync?.(held)).resolves.toBeUndefined();
      Y.applyUpdate(document, held.payload);
      await guard.afterHandleMessage?.({
        connection: held.connection,
      } as afterHandleMessagePayload);
      expect(document.store.pendingStructs).not.toBeNull();
      document.getText('source').insert(0, 'q');
      await expect(guard.beforeSync?.(frame(document, nextFrame(document)))).rejects.toMatchObject({
        reason: 'document-open-too-large',
      });
    } finally {
      future.destroy();
      peer.destroy();
      document.destroy();
    }
  },
);

test.each([
  [
    'a one-byte source keystroke',
    (document: Y.Doc) => peerFrame(document, (typist) => typist.getText('source').insert(0, 'k')),
  ],
  [
    'a source deletion',
    (document: Y.Doc) => peerFrame(document, (typist) => typist.getText('source').delete(0, 1)),
  ],
  ['an update the page already holds', (document: Y.Doc) => peerFrame(document, () => undefined)],
])('%s that releases held-back editor content is sized with it', async (_frame, nextFrame) => {
  const document = new Document('growth');
  const guard = createCollaborationSizeGuard(docExtensions);
  const future = new Y.Doc();
  const peer = new Y.Doc();
  try {
    document.getText('source').insert(0, `${'y'.repeat(PAGE_OPEN_LIMIT - 2_001)}\n`);
    deriveFragmentFromYtext(document);
    Y.applyUpdate(future, Y.encodeStateAsUpdate(document));
    future.clientID = document.clientID;
    future.getXmlFragment('default').insert(1, [new Y.XmlElement('paragraph')]);
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(future));
    const afterFuture = Y.encodeStateVector(peer);
    pasteParagraphs(peer, 300);
    const held = frame(document, Y.encodeStateAsUpdate(peer, afterFuture));
    await expect(guard.beforeSync?.(held)).resolves.toBeUndefined();
    Y.applyUpdate(document, held.payload);
    await guard.afterHandleMessage?.({ connection: held.connection } as afterHandleMessagePayload);
    expect(document.store.pendingStructs).not.toBeNull();
    document.getXmlFragment('default').insert(1, [new Y.XmlElement('paragraph')]);
    await expect(guard.beforeSync?.(frame(document, nextFrame(document)))).rejects.toMatchObject({
      reason: 'document-open-too-large',
    });
  } finally {
    future.destroy();
    peer.destroy();
    document.destroy();
  }
});

test('a shorter replacement on an oversized page is admitted', async () => {
  const oversized = 'x'.repeat(PAGE_OPEN_LIMIT + 10);
  const replaceTenWithOne = (document: Y.Doc) =>
    peerFrame(document, (peer) =>
      peer.transact(() => {
        peer.getText('source').delete(0, 10);
        peer.getText('source').insert(0, 'y');
      }),
    );
  expect(await admits(oversized, replaceTenWithOne)).toBe(true);
});

test('a deletion on an oversized page is admitted', async () => {
  const document = new Document('growth');
  const peer = new Y.Doc();
  const guard = createCollaborationSizeGuard(docExtensions);
  let message: beforeSyncPayload | undefined;
  try {
    document.getText('source').insert(0, 'x'.repeat(524_300));
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(document));
    const before = Y.encodeStateVector(peer);
    peer.getText('source').delete(0, 100);
    message = frame(document, Y.encodeStateAsUpdate(peer, before));
    await expect(guard.beforeSync?.(message)).resolves.toBeUndefined();
  } finally {
    if (message)
      await guard.afterHandleMessage?.({
        connection: message.connection,
      } as afterHandleMessagePayload);
    peer.destroy();
    document.destroy();
  }
});

test('source growth exactly at the page-open byte limit is accepted', async () => {
  const document = new Document('growth');
  const peer = new Y.Doc();
  const guard = createCollaborationSizeGuard(docExtensions);
  let message: beforeSyncPayload | undefined;
  try {
    peer.getText('source').insert(0, 'x'.repeat(524_288));
    message = frame(document, Y.encodeStateAsUpdate(peer));
    await expect(guard.beforeSync?.(message)).resolves.toBeUndefined();
  } finally {
    if (message)
      await guard.afterHandleMessage?.({
        connection: message.connection,
      } as afterHandleMessagePayload);
    peer.destroy();
    document.destroy();
  }
});

test('an equal-size replacement on an oversized page is refused', async () => {
  const document = new Document('growth');
  const peer = new Y.Doc();
  try {
    document.getText('source').insert(0, 'x'.repeat(524_289));
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(document));
    const before = Y.encodeStateVector(peer);
    peer.transact(() => {
      peer.getText('source').delete(0, 1);
      peer.getText('source').insert(0, 'y');
    });
    await expect(
      createCollaborationSizeGuard(docExtensions).beforeSync?.(
        frame(document, Y.encodeStateAsUpdate(peer, before)),
      ),
    ).rejects.toMatchObject({ reason: 'document-open-too-large' });
  } finally {
    peer.destroy();
    document.destroy();
  }
});

test('a rich-text size check leaves live observer metrics unchanged and creates no spans', async () => {
  const document = new Document('growth');
  const peer = new Y.Doc();
  const guard = createCollaborationSizeGuard(docExtensions);
  const spans = vi.spyOn(telemetryApi, 'withSpanSync');
  let message: beforeSyncPayload | undefined;
  try {
    document.getText('source').insert(0, 'seed\r\n');
    deriveFragmentFromYtext(document);
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(document));
    const before = Y.encodeStateVector(peer);
    const paragraph = peer.getXmlFragment('default').get(0);
    if (!(paragraph instanceof Y.XmlElement)) throw new Error('Expected paragraph');
    const text = paragraph.get(0);
    if (!(text instanceof Y.XmlText)) throw new Error('Expected paragraph text');
    text.insert(0, 'more ');
    message = frame(document, Y.encodeStateAsUpdate(peer, before));
    const metrics = getMetrics();
    spans.mockClear();
    await guard.beforeSync?.(message);
    expect(getMetrics()).toEqual(metrics);
    expect(spans).not.toHaveBeenCalled();
    expect(document.getText('source').toString()).toBe('seed\r\n');
    const detach = setupServerObservers({
      doc: document,
      xmlFragment: document.getXmlFragment('default'),
      ytext: document.getText('source'),
      mdManager,
      schema,
      docName: document.name,
      deferGuardEnabled: false,
    });
    try {
      Y.applyUpdate(document, message.payload);
      expect(document.getText('source').toString()).toContain('more seed');
      expect(getMetrics()).not.toEqual(metrics);
      expect(spans).toHaveBeenCalled();
    } finally {
      detach();
    }
  } finally {
    if (message)
      await guard.afterHandleMessage?.({
        connection: message.connection,
      } as afterHandleMessagePayload);
    spans.mockRestore();
    peer.destroy();
    document.destroy();
  }
});

test('a page waiting for an agent mutation does not block another page', async () => {
  const guard = createCollaborationSizeGuard(docExtensions);
  const busy = new Document('busy');
  const free = new Document('free');
  const peer = new Y.Doc();
  peer.getText('source').insert(0, 'new text');
  const waiting = frame(busy, Y.encodeStateAsUpdate(peer));
  const independent = frame(free, Y.encodeStateAsUpdate(peer));
  const release = await acquireDocumentMutation(busy);
  const pending = Promise.resolve(guard.beforeSync?.(waiting));
  let admitted = false;
  const available = Promise.resolve(guard.beforeSync?.(independent)).then(() => {
    admitted = true;
  });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(admitted).toBe(true);
  } finally {
    await guard.afterHandleMessage?.({
      connection: independent.connection,
    } as afterHandleMessagePayload);
    release();
    await pending;
    await guard.afterHandleMessage?.({
      connection: waiting.connection,
    } as afterHandleMessagePayload);
    await available;
    await guard.afterHandleMessage?.({
      connection: independent.connection,
    } as afterHandleMessagePayload);
    busy.destroy();
    free.destroy();
    peer.destroy();
  }
});

test('an integrated frame does not wait for another page admission', async () => {
  const guard = createCollaborationSizeGuard(docExtensions);
  const busy = new Document('busy');
  const redundant = new Document('redundant');
  const peer = new Y.Doc();
  peer.getText('source').insert(0, 'new text');
  const first = frame(busy, Y.encodeStateAsUpdate(peer));
  const duplicate = frame(redundant, Y.encodeStateAsUpdate(redundant));
  await guard.beforeSync?.(first);
  let admitted = false;
  const pending = Promise.resolve(guard.beforeSync?.(duplicate)).then(() => {
    admitted = true;
  });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(admitted).toBe(true);
  } finally {
    await guard.afterHandleMessage?.({ connection: first.connection } as afterHandleMessagePayload);
    await pending;
    await guard.afterHandleMessage?.({
      connection: duplicate.connection,
    } as afterHandleMessagePayload);
    busy.destroy();
    redundant.destroy();
    peer.destroy();
  }
});

test('a producer-refused frame does not wait for another page admission', async () => {
  const guard = createCollaborationSizeGuard(
    docExtensions,
    undefined,
    async ({ documentName }) => documentName !== 'refused',
  );
  const busy = new Document('busy');
  const refused = new Document('refused');
  const peer = new Y.Doc();
  peer.getText('source').insert(0, 'new text');
  const first = frame(busy, Y.encodeStateAsUpdate(peer));
  const rejected = frame(refused, Y.encodeStateAsUpdate(peer));
  await guard.beforeSync?.(first);
  let finished = false;
  const pending = Promise.resolve(guard.beforeSync?.(rejected)).then(() => {
    finished = true;
  });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(finished).toBe(true);
    expect(refused.getText('source').length).toBe(0);
  } finally {
    await guard.afterHandleMessage?.({ connection: first.connection } as afterHandleMessagePayload);
    await pending;
    await guard.afterHandleMessage?.({
      connection: rejected.connection,
    } as afterHandleMessagePayload);
    busy.destroy();
    refused.destroy();
    peer.destroy();
  }
});
