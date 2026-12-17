import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { UNKNOWN_BRANCH_SENTINEL } from './client-persistence';
import { ProviderPool } from './provider-pool.test-helper';
import { readReplayOutboxEntry, writeReplayOutboxEntry } from './replay-outbox';
import { localBrainScope } from './stored-names.test-helper';

vi.mock('./replay-outbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./replay-outbox')>();
  return {
    ...actual,
    readReplayOutboxEntry: vi.fn(actual.readReplayOutboxEntry),
    consumeReplayOutboxEntry: vi.fn(actual.consumeReplayOutboxEntry),
  };
});

const DUMMY_WS = 'ws://localhost:1/collab';

function uniquePath(): string {
  return `pp-durable-${randomUUID()}`;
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
});

describe('ProviderPool durable replay outbox', () => {
  it('recovers an unsynced edit from the durable outbox on a fresh open', async () => {
    const documentPath = uniquePath();
    const marker = `durable-recovered-${randomUUID()}`;
    const { delta, fullState } = buildSourceOnlyState(marker);
    await writeReplayOutboxEntry(
      { branch: UNKNOWN_BRANCH_SENTINEL, documentPath, storageScope: localBrainScope() },
      { delta, fullState },
    );

    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    entry.provider.emit('synced', { state: true });

    const recovered = await waitFor(() =>
      entry.provider.document.getText('source').toString().includes(marker),
    );
    expect(recovered).toBe(true);
    expect(
      await readReplayOutboxEntry({
        branch: UNKNOWN_BRANCH_SENTINEL,
        documentPath,
        storageScope: localBrainScope(),
      }),
    ).toBeNull();
  });

  it('does not re-apply after a completed recovery (exactly-once across reopen)', async () => {
    const documentPath = uniquePath();
    const marker = `once-only-${randomUUID()}`;
    const { delta, fullState } = buildSourceOnlyState(marker);
    await writeReplayOutboxEntry(
      { branch: UNKNOWN_BRANCH_SENTINEL, documentPath, storageScope: localBrainScope() },
      { delta, fullState },
    );

    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    entry.provider.emit('synced', { state: true });
    await waitFor(() => entry.provider.document.getText('source').toString().includes(marker));
    pool.dispose();

    pool = new ProviderPool(3, DUMMY_WS);
    const entry2 = pool.open(documentPath);
    if (!entry2) throw new Error('expected entry2');
    entry2.observerCleanup = () => {};
    entry2.provider.emit('synced', { state: true });
    await wait(80);
    expect(entry2.provider.document.getText('source').toString()).toBe('');
    expect(
      await readReplayOutboxEntry({
        branch: UNKNOWN_BRANCH_SENTINEL,
        documentPath,
        storageScope: localBrainScope(),
      }),
    ).toBeNull();
  });

  it('a second `synced` never re-enters the replay', async () => {
    const documentPath = uniquePath();
    const marker = `single-fire-${randomUUID()}`;
    const { delta, fullState } = buildSourceOnlyState(marker);
    await writeReplayOutboxEntry(
      { branch: UNKNOWN_BRANCH_SENTINEL, documentPath, storageScope: localBrainScope() },
      { delta, fullState },
    );

    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};

    vi.mocked(readReplayOutboxEntry).mockClear();

    entry.provider.emit('synced', { state: true });
    entry.provider.emit('synced', { state: true });

    const recovered = await waitFor(() =>
      entry.provider.document.getText('source').toString().includes(marker),
    );
    expect(recovered).toBe(true);
    await wait(80);

    expect(vi.mocked(readReplayOutboxEntry)).toHaveBeenCalledTimes(1);
    expect(entry.provider.document.getText('source').toString()).toBe(marker);
  });

  it('consumes the outbox and does not crash on a corrupt buffer', async () => {
    const documentPath = uniquePath();
    const real = buildSourceOnlyState('some real content that will be truncated');
    const truncated = real.fullState.slice(0, 4);
    await writeReplayOutboxEntry(
      { branch: UNKNOWN_BRANCH_SENTINEL, documentPath, storageScope: localBrainScope() },
      {
        delta: truncated,
        fullState: truncated,
      },
    );

    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    entry.provider.emit('synced', { state: true });

    let consumed = false;
    for (let i = 0; i < 60 && !consumed; i += 1) {
      consumed =
        (await readReplayOutboxEntry({
          branch: UNKNOWN_BRANCH_SENTINEL,
          documentPath,
          storageScope: localBrainScope(),
        })) === null;
      if (!consumed) await wait(10);
    }
    expect(consumed).toBe(true);
    expect(entry.provider.document.getText('source').toString()).toBe('');
  });
});

describe('ProviderPool durable replay outbox brain scoping', () => {
  const BRAIN_A_PATH = '/Users/dev/repo/.worktrees/a';
  const BRAIN_B_PATH = '/Users/dev/repo/.worktrees/b';
  const BRAIN_A = localBrainScope('aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa');
  const BRAIN_B = localBrainScope('bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb');

  it("recovers an edit written under the pool's own brain namespace", async () => {
    const documentPath = uniquePath();
    const marker = `scoped-recovered-${randomUUID()}`;
    const { delta, fullState } = buildSourceOnlyState(marker);
    await writeReplayOutboxEntry(
      { branch: UNKNOWN_BRANCH_SENTINEL, documentPath, storageScope: BRAIN_A },
      { delta, fullState },
    );

    pool = new ProviderPool(3, DUMMY_WS, { storageNamespace: BRAIN_A_PATH, storageScope: BRAIN_A });
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    entry.provider.emit('synced', { state: true });

    const recovered = await waitFor(() =>
      entry.provider.document.getText('source').toString().includes(marker),
    );
    expect(recovered).toBe(true);
  });

  it("never touches a sibling brain's buffered edit", async () => {
    const documentPath = uniquePath();
    const marker = `sibling-only-${randomUUID()}`;
    const { delta, fullState } = buildSourceOnlyState(marker);
    await writeReplayOutboxEntry(
      { branch: UNKNOWN_BRANCH_SENTINEL, documentPath, storageScope: BRAIN_A },
      { delta, fullState },
    );

    pool = new ProviderPool(3, DUMMY_WS, { storageNamespace: BRAIN_B_PATH, storageScope: BRAIN_B });
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    vi.mocked(readReplayOutboxEntry).mockClear();
    entry.provider.emit('synced', { state: true });

    const replayRan = await waitFor(() =>
      vi
        .mocked(readReplayOutboxEntry)
        .mock.calls.some(
          ([key]) => key.documentPath === documentPath && key.storageScope === BRAIN_B,
        ),
    );
    expect(replayRan).toBe(true);

    expect(entry.provider.document.getText('source').toString()).not.toContain(marker);
    expect(
      await readReplayOutboxEntry({
        branch: UNKNOWN_BRANCH_SENTINEL,
        documentPath,
        storageScope: BRAIN_A,
      }),
    ).not.toBeNull();
  });

  it('writes the outbox under the pool brain namespace on a mismatch recycle', async () => {
    pool = new ProviderPool(3, DUMMY_WS, { storageNamespace: BRAIN_A_PATH, storageScope: BRAIN_A });
    pool.setExpectedServerInstanceId('durable-scoped-epoch');
    const documentPath = uniquePath();
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    pool.setActive(documentPath);
    entry.provider.emit('synced', { state: true });
    entry.provider.document.getText('source').insert(0, `parked-${randomUUID()}`);

    entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
    await pool.awaitMismatchSettled();

    expect(
      await readReplayOutboxEntry({
        branch: UNKNOWN_BRANCH_SENTINEL,
        documentPath,
        storageScope: BRAIN_A,
      }),
    ).not.toBeNull();
    expect(
      await readReplayOutboxEntry({
        branch: UNKNOWN_BRANCH_SENTINEL,
        documentPath,
        storageScope: localBrainScope(),
      }),
    ).toBeNull();
  });

  it('retains the outbox under the pool brain namespace on close()', async () => {
    const documentPath = uniquePath();
    const marker = `discard-scoped-${randomUUID()}`;
    const { delta, fullState } = buildSourceOnlyState(marker);
    await writeReplayOutboxEntry(
      { branch: UNKNOWN_BRANCH_SENTINEL, documentPath, storageScope: BRAIN_A },
      { delta, fullState },
    );

    pool = new ProviderPool(3, DUMMY_WS, { storageNamespace: BRAIN_A_PATH, storageScope: BRAIN_A });
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    pool.__test_seedBufferedUpdate(documentPath, delta, {
      fullState,
      durable: true,
      branch: UNKNOWN_BRANCH_SENTINEL,
    });

    pool.close(documentPath);

    await vi.waitFor(async () => {
      expect(
        await readReplayOutboxEntry({
          branch: UNKNOWN_BRANCH_SENTINEL,
          documentPath,
          storageScope: BRAIN_A,
        }),
      ).not.toBeNull();
    });
  });

  it('emits recovery telemetry carrying the brain as a digest, not a path', async () => {
    pool = new ProviderPool(3, DUMMY_WS, { storageNamespace: BRAIN_A_PATH, storageScope: BRAIN_A });
    pool.setExpectedServerInstanceId('telemetry-scoped-epoch');
    const documentPath = uniquePath();
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    pool.setActive(documentPath);

    const warned: string[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
      if (typeof line === 'string') warned.push(line);
    });
    try {
      entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
      await pool.awaitMismatchSettled();
    } finally {
      warnSpy.mockRestore();
    }

    const events = warned
      .filter((line) => line.includes('ok-buffer-replay-skipped'))
      .map((line) => JSON.parse(line) as Record<string, string>);
    expect(events.length).toBeGreaterThan(0);

    const event = events[0] as Record<string, string>;
    expect(event.project).toMatch(/^[0-9a-f]+$/);
    expect(event.project).not.toBe(BRAIN_A_PATH);
  });
});
