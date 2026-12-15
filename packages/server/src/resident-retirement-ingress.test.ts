import { type Connection, Document, Hocuspocus } from '@hocuspocus/server';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { closeRemovedResidents } from './brain-lifecycle.ts';
import {
  createResidentRetirementOwner,
  isRecognizedResidentRetirement,
  ResidentRetirementError,
  residentRetirementRetryDelayMs,
} from './resident-retirement.ts';
import { parseDocId } from './storage/doc-id.ts';
import type { DocLifetime, ResidentBinding } from './storage/providers.ts';

const PAGE_LIFETIME: DocLifetime = { docId: parseDocId('doc-page'), epoch: 'epoch-page' };
const OTHER_LIFETIME: DocLifetime = { docId: parseDocId('doc-answer'), epoch: 'epoch-answer' };

let hocuspocus: Hocuspocus;
let documents: Map<string, Document>;
let bindings: Map<Document, ResidentBinding>;

beforeEach(() => {
  hocuspocus = new Hocuspocus({ quiet: true });
  documents = hocuspocus.documents;
  bindings = new Map();
});

afterEach(() => {
  for (const document of documents.values()) document.destroy();
  documents.clear();
});

function resident(name: string, bytes: string): Document {
  const document = new Document(name);
  document.getText('source').insert(0, bytes);
  return document;
}

function stuck(document: Document): Connection {
  const connection = {
    close: vi.fn(),
    messageAddress: document.name,
    send: vi.fn(),
  } as unknown as Connection;
  document.addConnection(connection);
  return connection;
}

function sessions(failingClose: { remaining: number } | undefined) {
  return {
    closeAllForDoc: vi.fn(async () => {}),
    closeForDocument: vi.fn(async () => {
      if (failingClose !== undefined && failingClose.remaining > 0) {
        failingClose.remaining -= 1;
        throw new Error('the session manager refused to close');
      }
    }),
    holdClosingDocuments: () => () => {},
  };
}

function lifetimes() {
  return {
    binding: (document: Document): ResidentBinding => bindings.get(document) ?? { kind: 'invalid' },
    isRetired: () => false,
    retire: vi.fn(),
  };
}

function retiredRemoval(lifetime: DocLifetime) {
  return [{ id: lifetime.docId, path: storedDocumentPath('page.md'), epoch: lifetime.epoch }];
}

test('an initial lifecycle fault on a page that stays loaded keeps the exact retirement held in the same owner as a recognized pending retirement, the next pass reports it, and the successor survives', async () => {
  const failing = sessions({ remaining: 1 });
  let time = 0;
  const owner = createResidentRetirementOwner({
    host: hocuspocus,
    sessions: failing,
    now: () => time,
  });
  const page = resident('page.md', 'A bytes');
  const held = stuck(page);
  documents.set('page.md', page);
  bindings.set(page, { kind: 'current', lifetime: PAGE_LIFETIME });

  const failure = await closeRemovedResidents(
    hocuspocus,
    failing,
    { lifetimes: lifetimes(), retirement: owner },
    [storedDocumentPath('page.md')],
    'deleted-upstream',
    retiredRemoval(PAGE_LIFETIME),
  ).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(ResidentRetirementError);
  if (!(failure instanceof ResidentRetirementError)) throw failure;
  expect(isRecognizedResidentRetirement(failure)).toBe(true);
  expect(failure.faults).toEqual([]);
  expect(failure.blocked).toEqual([
    expect.objectContaining({
      name: 'page.md',
      docId: 'doc-page',
      epoch: 'epoch-page',
      removal: 'deleted-upstream',
      attempts: 1,
      faults: 1,
      failed: false,
    }),
  ]);
  expect(failing.closeForDocument).toHaveBeenCalledTimes(1);
  expect(held.close).toHaveBeenCalledTimes(1);
  expect(documents.has('page.md')).toBe(false);
  expect(page.getConnectionsCount()).toBe(1);
  expect(owner.report()).toEqual({ retired: [], blocked: failure.blocked });

  const successor = resident('page.md', 'B bytes');
  documents.delete('page.md');
  documents.set('page.md', successor);
  bindings.set(successor, { kind: 'current', lifetime: OTHER_LIFETIME });

  await expect(owner.drain()).resolves.toEqual({ retired: [], blocked: failure.blocked });
  time += residentRetirementRetryDelayMs(1);
  await expect(owner.drain()).resolves.toEqual({
    retired: [],
    blocked: [
      expect.objectContaining({
        name: 'page.md',
        docId: 'doc-page',
        epoch: 'epoch-page',
        attempts: 2,
        faults: 2,
        failed: false,
      }),
    ],
  });
  expect(documents.get('page.md')).toBe(successor);
  expect(successor.isDestroyed).toBe(false);
  expect(successor.getText('source').toString()).toBe('B bytes');

  page.removeConnection(held);
  page.destroy();
  await expect(owner.drain()).resolves.toEqual({ retired: ['page.md'], blocked: [] });
  expect(documents.get('page.md')).toBe(successor);
  expect(successor.isDestroyed).toBe(false);
  expect(successor.getText('source').toString()).toBe('B bytes');
  expect(owner.report()).toEqual({ retired: [], blocked: [] });
});
