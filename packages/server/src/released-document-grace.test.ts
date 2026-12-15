import {
  type connectedPayload,
  type Document,
  type Extension,
  Hocuspocus,
  type onDisconnectPayload,
} from '@hocuspocus/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createReleasedDocumentGrace } from './released-document-grace.ts';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

async function released(hocuspocus: Hocuspocus, name: string): Promise<Document> {
  await hocuspocus.openDirectConnection(name);
  const document = hocuspocus.documents.get(name);
  if (document === undefined) throw new Error(`${name} did not load`);
  document.removeDirectConnection();
  return document;
}

function lastSocketClosed(
  grace: ReturnType<typeof createReleasedDocumentGrace>,
  document: Document,
): Promise<unknown> {
  return (
    grace.extension.onDisconnect?.({
      document,
      documentName: document.name,
      clientsCount: document.getConnectionsCount(),
      socketId: 'browser-socket',
    } as onDisconnectPayload) ?? Promise.resolve()
  );
}

function socketConnected(
  grace: ReturnType<typeof createReleasedDocumentGrace>,
  documentName: string,
): Promise<unknown> {
  return grace.extension.connected?.({ documentName } as connectedPayload) ?? Promise.resolve();
}

function setup(options: {
  graceMs?: number;
  maxHeld?: number;
  retains?: (name: string) => boolean;
  onUnloadFailed?: (name: string, error: unknown) => void;
  extensions?: Extension[];
}) {
  const hocuspocus = new Hocuspocus({ quiet: true, extensions: options.extensions ?? [] });
  const grace = createReleasedDocumentGrace(hocuspocus, {
    graceMs: options.graceMs ?? 60_000,
    maxHeld: options.maxHeld ?? 4,
    retains: options.retains ?? (() => true),
    onUnloadFailed: options.onUnloadFailed ?? (() => undefined),
  });
  hocuspocus.configuration.extensions.push(grace.extension);
  return { hocuspocus, grace };
}

test('a document stays resident for the grace window after its last socket closes, then unloads at the next load', async () => {
  const { hocuspocus, grace } = setup({ graceMs: 60_000 });
  const document = await released(hocuspocus, 'tracker');
  const timersBeforeRelease = vi.getTimerCount();

  await lastSocketClosed(grace, document);
  expect(grace.heldDocuments()).toEqual(['tracker']);
  expect(vi.getTimerCount()).toBe(timersBeforeRelease);
  await vi.advanceTimersByTimeAsync(59_000);
  await released(hocuspocus, 'notes');
  expect(hocuspocus.documents.get('tracker')).toBe(document);
  expect(hocuspocus.shouldUnloadDocument(document)).toBe(false);

  await vi.advanceTimersByTimeAsync(1_000);
  await released(hocuspocus, 'agenda');
  await vi.advanceTimersByTimeAsync(0);
  expect(hocuspocus.documents.has('tracker')).toBe(false);
  expect(grace.heldDocuments()).toEqual([]);
});

test('a reconnect within the window reuses the loaded document and restarts the window when it closes', async () => {
  const { hocuspocus, grace } = setup({ graceMs: 60_000 });
  const document = await released(hocuspocus, 'tracker');
  await lastSocketClosed(grace, document);
  await vi.advanceTimersByTimeAsync(50_000);

  const reconnected = await hocuspocus.openDirectConnection('tracker');
  expect(hocuspocus.documents.get('tracker')).toBe(document);
  const timersBeforeRelease = vi.getTimerCount();
  document.removeDirectConnection();
  await lastSocketClosed(grace, document);
  expect(vi.getTimerCount()).toBe(timersBeforeRelease);
  await vi.advanceTimersByTimeAsync(50_000);
  await released(hocuspocus, 'notes');
  expect(hocuspocus.documents.get('tracker')).toBe(document);

  await vi.advanceTimersByTimeAsync(10_000);
  await released(hocuspocus, 'agenda');
  await vi.advanceTimersByTimeAsync(0);
  expect(hocuspocus.documents.has('tracker')).toBe(false);
  expect(reconnected.document).toBe(document);
});

test('a socket close after the window releases the expired holds before holding its own document', async () => {
  const { hocuspocus, grace } = setup({ graceMs: 60_000, maxHeld: 2 });
  const first = await released(hocuspocus, 'first');
  const second = await released(hocuspocus, 'second');
  const third = await released(hocuspocus, 'third');
  await lastSocketClosed(grace, first);
  await lastSocketClosed(grace, second);

  await vi.advanceTimersByTimeAsync(60_000);
  await lastSocketClosed(grace, third);
  await vi.advanceTimersByTimeAsync(0);

  expect(hocuspocus.documents.has('first')).toBe(false);
  expect(hocuspocus.documents.has('second')).toBe(false);
  expect(hocuspocus.documents.get('third')).toBe(third);
  expect(grace.heldDocuments()).toEqual(['third']);
});

test('a document reconnected within its window and closed again after it is held afresh, not unloaded', async () => {
  const { hocuspocus, grace } = setup({ graceMs: 60_000 });
  const document = await released(hocuspocus, 'tracker');
  await lastSocketClosed(grace, document);
  await vi.advanceTimersByTimeAsync(50_000);

  document.addDirectConnection();
  await vi.advanceTimersByTimeAsync(20_000);
  document.removeDirectConnection();
  await lastSocketClosed(grace, document);
  await vi.advanceTimersByTimeAsync(0);

  expect(hocuspocus.documents.get('tracker')).toBe(document);
  expect(hocuspocus.shouldUnloadDocument(document)).toBe(false);
  expect(grace.heldDocuments()).toEqual(['tracker']);
});

test('holding more than the cap unloads the longest-held document first', async () => {
  const { hocuspocus, grace } = setup({ maxHeld: 2 });
  for (const name of ['first', 'second', 'third'])
    await lastSocketClosed(grace, await released(hocuspocus, name));
  await vi.advanceTimersByTimeAsync(0);

  expect(hocuspocus.documents.has('first')).toBe(false);
  expect([...hocuspocus.documents.keys()].sort()).toEqual(['second', 'third']);
  expect(grace.heldDocuments()).toEqual(['second', 'third']);
});

test('an explicit unload, as delete and rename issue, releases the hold and unloads at once', async () => {
  const { hocuspocus, grace } = setup({});
  const document = await released(hocuspocus, 'tracker');
  await lastSocketClosed(grace, document);

  await hocuspocus.unloadDocument(document);
  expect(hocuspocus.documents.has('tracker')).toBe(false);
  expect(grace.heldDocuments()).toEqual([]);
});

test('a document the runtime does not retain unloads as soon as its last socket closes', async () => {
  const { hocuspocus, grace } = setup({ retains: (name) => name !== '__system__' });
  const document = await released(hocuspocus, '__system__');
  await lastSocketClosed(grace, document);

  expect(grace.heldDocuments()).toEqual([]);
  expect(hocuspocus.shouldUnloadDocument(document)).toBe(true);
});

test('a document another connection still holds is not retained', async () => {
  const { hocuspocus, grace } = setup({});
  const document = await released(hocuspocus, 'tracker');
  document.addDirectConnection();
  await lastSocketClosed(grace, document);

  expect(grace.heldDocuments()).toEqual([]);
});

test('destroy releases every hold without unloading, and holds nothing afterwards', async () => {
  const { hocuspocus, grace } = setup({});
  const document = await released(hocuspocus, 'tracker');
  await lastSocketClosed(grace, document);

  grace.destroy();
  expect(grace.heldDocuments()).toEqual([]);
  expect(document.getConnectionsCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(120_000);
  await released(hocuspocus, 'notes');
  await vi.advanceTimersByTimeAsync(0);
  expect(hocuspocus.documents.get('tracker')).toBe(document);

  await lastSocketClosed(grace, document);
  expect(grace.heldDocuments()).toEqual([]);
});

test('a socket close that lands while delete or rename is unloading the document does not hold it', async () => {
  let drained: () => void = () => undefined;
  const { hocuspocus, grace } = setup({
    extensions: [
      {
        beforeUnloadDocument: () => {
          const { promise, resolve } = Promise.withResolvers<void>();
          drained = resolve;
          return promise;
        },
      },
    ],
  });
  const document = await released(hocuspocus, 'tracker');

  const unloading = hocuspocus.unloadDocument(document);
  await lastSocketClosed(grace, document);
  drained();
  await unloading;

  expect(hocuspocus.documents.has('tracker')).toBe(false);
  expect(grace.heldDocuments()).toEqual([]);
});

test('a socket close after an unload deferred by a pending store does not hold the document', async () => {
  const { hocuspocus, grace } = setup({});
  const document = await released(hocuspocus, 'tracker');
  const storeFinished = await document.saveMutex.acquire();

  await hocuspocus.unloadDocument(document);
  expect(hocuspocus.documents.get('tracker')).toBe(document);
  await lastSocketClosed(grace, document);
  expect(grace.heldDocuments()).toEqual([]);

  storeFinished();
  await hocuspocus.unloadDocument(document);
  expect(hocuspocus.documents.has('tracker')).toBe(false);
});

test('a socket that connects after an unload request makes the document eligible to be held again', async () => {
  const { hocuspocus, grace } = setup({});
  const document = await released(hocuspocus, 'tracker');
  const storeFinished = await document.saveMutex.acquire();
  await hocuspocus.unloadDocument(document);
  storeFinished();

  await socketConnected(grace, 'tracker');
  await lastSocketClosed(grace, document);
  expect(grace.heldDocuments()).toEqual(['tracker']);
});

test('a direct connection disconnecting neither holds its document nor evicts a held one', async () => {
  const { hocuspocus, grace } = setup({ maxHeld: 1 });
  const tracker = await released(hocuspocus, 'tracker');
  await lastSocketClosed(grace, tracker);

  const agent = await hocuspocus.openDirectConnection('agent-notes');
  const disconnected = agent.disconnect();
  await vi.advanceTimersByTimeAsync(0);
  await disconnected;

  expect(grace.heldDocuments()).toEqual(['tracker']);
  expect(hocuspocus.documents.get('tracker')).toBe(tracker);
  expect(hocuspocus.documents.has('agent-notes')).toBe(false);
});

test('an unload that fails at the next load after the window expires is reported with the document name', async () => {
  const failure = new Error('unload hook failed');
  const onUnloadFailed = vi.fn();
  const { hocuspocus, grace } = setup({
    graceMs: 1_000,
    onUnloadFailed,
    extensions: [
      {
        afterUnloadDocument: () => Promise.reject(failure),
      },
    ],
  });
  await lastSocketClosed(grace, await released(hocuspocus, 'tracker'));

  await vi.advanceTimersByTimeAsync(1_000);
  await released(hocuspocus, 'notes');
  await vi.advanceTimersByTimeAsync(0);
  expect(onUnloadFailed).toHaveBeenCalledWith('tracker', failure);
});

test('pressure release reports the exact rejected unload and preserves its error and other holds', async () => {
  const failure = new Error('pressure after-unload failure');
  const failures: Array<readonly [string, unknown]> = [];
  const { hocuspocus, grace } = setup({
    onUnloadFailed: (name, error) => failures.push([name, error]),
    extensions: [
      {
        async afterUnloadDocument({ documentName }) {
          if (documentName === 'first') throw failure;
        },
      },
    ],
  });
  const first = await released(hocuspocus, 'first');
  const second = await released(hocuspocus, 'second');
  try {
    await lastSocketClosed(grace, first);
    await lastSocketClosed(grace, second);
    expect(grace.heldDocuments()).toEqual(['first', 'second']);
    await expect(
      grace.releaseUntil(
        () => hocuspocus.documents.size === 0,
        () => false,
      ),
    ).rejects.toBe(failure);
    expect(failures).toEqual([['first', failure]]);
    expect(hocuspocus.documents.has('first')).toBe(false);
    expect(hocuspocus.documents.get('second')).toBe(second);
    expect(second.getConnectionsCount()).toBe(1);
    expect(grace.heldDocuments()).toEqual(['second']);
  } finally {
    grace.destroy();
    await hocuspocus.unloadDocument(second);
  }
});

test.each(['direct co-owner', 'pending store'] as const)(
  'pressure release does not report legitimate retention by a %s as an unload failure',
  async (owner) => {
    const failures: Array<readonly [string, unknown]> = [];
    const { hocuspocus, grace } = setup({
      onUnloadFailed: (name, error) => failures.push([name, error]),
    });
    const document = await released(hocuspocus, 'tracker');
    await lastSocketClosed(grace, document);
    const finishStore = owner === 'pending store' ? await document.saveMutex.acquire() : undefined;
    if (owner === 'direct co-owner') document.addDirectConnection();
    try {
      expect(grace.heldDocuments()).toEqual(['tracker']);
      expect(
        await grace.releaseUntil(
          () => !hocuspocus.documents.has('tracker'),
          () => false,
        ),
      ).toBe(false);
      expect(hocuspocus.documents.get('tracker')).toBe(document);
      expect(grace.heldDocuments()).toEqual([]);
      expect(document.getConnectionsCount()).toBe(owner === 'direct co-owner' ? 1 : 0);
      expect(failures).toEqual([]);
    } finally {
      finishStore?.();
      if (owner === 'direct co-owner') document.removeDirectConnection();
      grace.destroy();
      await hocuspocus.unloadDocument(document);
    }
  },
);
