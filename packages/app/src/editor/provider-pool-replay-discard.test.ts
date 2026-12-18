import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { UNKNOWN_BRANCH_SENTINEL } from './client-persistence';
import { ProviderPool } from './provider-pool.test-helper';
import { readReplayOutboxEntry, writeReplayOutboxEntry } from './replay-outbox';
import { localBrainScope } from './stored-names.test-helper';

const DUMMY_WS = 'ws://localhost:1/collab';

function uniquePath(): string {
  return `pp-discard-${randomUUID()}`;
}

function buildSourceOnlyState(text: string): { delta: Uint8Array; fullState: Uint8Array } {
  const doc = new Y.Doc();
  doc.getText('source').insert(0, text);
  const fullState = Y.encodeStateAsUpdate(doc);
  const delta = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(new Y.Doc()));
  doc.destroy();
  return { delta, fullState };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await wait(10);
  }
  return predicate();
}

let pool: ProviderPool;
afterEach(() => {
  pool?.dispose();
  vi.restoreAllMocks();
});

describe('ProviderPool replay-buffer discard reaches the durable mirror', () => {
  it('close() retains the durable record so a reopen recovers pending edits', async () => {
    const documentPath = uniquePath();
    const marker = `closed-${randomUUID()}`;
    const { delta, fullState } = buildSourceOnlyState(marker);
    await writeReplayOutboxEntry(
      { branch: UNKNOWN_BRANCH_SENTINEL, documentPath, storageScope: localBrainScope() },
      { delta, fullState },
    );

    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    pool.__test_seedBufferedUpdate(documentPath, delta, {
      fullState,
      durable: true,
      branch: UNKNOWN_BRANCH_SENTINEL,
    });

    pool.close(documentPath);

    expect(pool.__test_hasBufferedUpdate(documentPath)).toBe(true);
    await vi.waitFor(async () => {
      expect(
        await readReplayOutboxEntry({
          branch: UNKNOWN_BRANCH_SENTINEL,
          documentPath,
          storageScope: localBrainScope(),
        }),
      ).not.toBeNull();
    });

    const reopened = pool.open(documentPath);
    if (!reopened) throw new Error('expected reopened entry');
    reopened.observerCleanup = () => {};
    reopened.provider.emit('synced', { state: true });
    await vi.waitFor(
      () => expect(reopened.provider.document.getText('source').toString()).toBe(marker),
      { timeout: 2_000 },
    );
    expect(reopened.provider.document.getText('source').toString()).toBe(marker);
  });

  it('a buffer with no durable mirror replays even when the outbox probe throws', async () => {
    const documentPath = uniquePath();
    const marker = `ram-only-${randomUUID()}`;
    const { delta, fullState } = buildSourceOnlyState(marker);

    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    pool.__test_seedBufferedUpdate(documentPath, delta, { fullState, durable: false });

    vi.spyOn(indexedDB, 'databases').mockRejectedValue(new Error('databases() unavailable'));

    entry.provider.emit('synced', { state: true });

    expect(
      await waitFor(() => entry.provider.document.getText('source').toString() === marker),
    ).toBe(true);
  });

  it('reports the in-process loss when the entry is replaced mid-consume', async () => {
    const documentPath = uniquePath();
    const { delta, fullState } = buildSourceOnlyState(`abandoned-${randomUUID()}`);
    await writeReplayOutboxEntry(
      { branch: UNKNOWN_BRANCH_SENTINEL, documentPath, storageScope: localBrainScope() },
      { delta, fullState },
    );

    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    pool.__test_seedBufferedUpdate(documentPath, delta, {
      fullState,
      durable: true,
      branch: UNKNOWN_BRANCH_SENTINEL,
    });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    entry.provider.emit('synced', { state: true });
    pool.close(documentPath);

    await vi.waitFor(() => {
      const events = warn.mock.calls
        .map(([first]) => (typeof first === 'string' ? first : ''))
        .filter((line) => line.includes('ok-buffer-replay-abandoned'));
      expect(events).not.toHaveLength(0);
    });
  });
});
