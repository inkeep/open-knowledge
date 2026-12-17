import { randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { ProviderPool } from './provider-pool.test-helper';
import { RecoveryPreservationError } from './recovered-edits';
import { captureRestartEdits } from './recovered-edits-preservation';
import { currentRecoveryFailure } from './recovery-failure';

vi.mock('./recovered-edits-preservation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./recovered-edits-preservation')>();
  return { ...actual, captureRestartEdits: vi.fn(actual.captureRestartEdits) };
});

const pools: ProviderPool[] = [];

type ActiveEntry = Extract<NonNullable<ReturnType<ProviderPool['open']>>, { kind: 'active' }>;

afterEach(() => {
  for (const pool of pools.splice(0)) pool.dispose();
  vi.restoreAllMocks();
  switchBrainScope({ brainPath: null });
});

function createPool(): ProviderPool {
  const pool = new ProviderPool(5, 'ws://127.0.0.1:1/collab');
  pool.setExpectedServerInstanceId('server-one');
  pools.push(pool);
  return pool;
}

function page(): string {
  return `recovery-failure-${randomUUID()}`;
}

function openPage(pool: ProviderPool, documentPath: string): ActiveEntry {
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected an active pool entry');
  entry.observerCleanup = () => {};
  return entry;
}

async function attachedPersistence(entry: ActiveEntry) {
  await expect.poll(() => entry.persistence).not.toBeNull();
  const persistence = entry.persistence;
  if (persistence === null) throw new Error('expected persistence to attach');
  await persistence.whenSynced;
  return persistence;
}

function typeUnsent(entry: ActiveEntry, text: string): void {
  entry.provider.document.getText('source').insert(0, text);
}

function refusePreservationOf(pool: ProviderPool, refused: string) {
  const preserve = pool.preservePendingEdits.bind(pool);
  return vi
    .spyOn(pool, 'preservePendingEdits')
    .mockImplementation((documentPath, ...rest) =>
      documentPath === refused
        ? Promise.reject(new DOMException('quota', 'QuotaExceededError'))
        : preserve(documentPath, ...rest),
    );
}

test('a page whose unsent edits could not be kept stays reported while other pages keep theirs, until its own copy is kept', async () => {
  const pool = createPool();
  const failing = page();
  const other = page();
  await attachedPersistence(openPage(pool, failing));
  await attachedPersistence(openPage(pool, other));
  const refusal = refusePreservationOf(pool, failing);

  await expect(pool.closeAndClearPersistence(failing)).rejects.toBeInstanceOf(
    RecoveryPreservationError,
  );
  expect(currentRecoveryFailure()).not.toBeNull();

  await pool.closeAndClearPersistence(other);
  expect(currentRecoveryFailure()).not.toBeNull();

  refusal.mockRestore();
  const preserve = pool.preservePendingEdits.bind(pool);
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const held = vi
    .spyOn(pool, 'preservePendingEdits')
    .mockImplementation(async (documentPath, ...rest) => {
      await released;
      return preserve(documentPath, ...rest);
    });
  const keeping = pool.closeAndClearPersistence(failing);
  await expect.poll(() => held.mock.calls.length).toBe(1);
  expect(currentRecoveryFailure()).not.toBeNull();

  release();
  await keeping;
  expect(currentRecoveryFailure()).toBeNull();
});

test('a page that keeps its unsent edits as it closes clears its earlier failure to keep them', async () => {
  const pool = createPool();
  const failing = page();
  const entry = openPage(pool, failing);
  await attachedPersistence(entry);
  const refusal = refusePreservationOf(pool, failing);
  await expect(pool.closeAndClearPersistence(failing)).rejects.toBeInstanceOf(
    RecoveryPreservationError,
  );
  refusal.mockRestore();
  typeUnsent(entry, 'Unsent line.\n');

  pool.close(failing);

  await expect.poll(currentRecoveryFailure).toBeNull();
});

test('a page with nothing left unsent as it closes clears its earlier failure to keep its edits', async () => {
  const pool = createPool();
  const failing = page();
  await attachedPersistence(openPage(pool, failing));
  const refusal = refusePreservationOf(pool, failing);
  await expect(pool.closeAndClearPersistence(failing)).rejects.toBeInstanceOf(
    RecoveryPreservationError,
  );
  refusal.mockRestore();
  expect(currentRecoveryFailure()).not.toBeNull();

  pool.close(failing);

  expect(currentRecoveryFailure()).toBeNull();
});

test('edits a closing page could not keep stay reported after a later copy of that page is kept', async () => {
  const pool = createPool();
  const closing = page();
  const entry = openPage(pool, closing);
  const persistence = await attachedPersistence(entry);
  vi.spyOn(persistence, 'flushFullState').mockRejectedValue(
    new DOMException('quota', 'QuotaExceededError'),
  );
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  typeUnsent(entry, 'Unsent line.\n');

  pool.close(closing);
  await expect.poll(currentRecoveryFailure).not.toBeNull();

  const reopened = openPage(pool, closing);
  await attachedPersistence(reopened);
  typeUnsent(reopened, 'Later line.\n');
  let keptAsItClosed = false;
  reopened.provider.on('destroy', () => {
    keptAsItClosed = true;
  });
  pool.close(closing);
  await expect.poll(() => keptAsItClosed).toBe(true);

  expect(currentRecoveryFailure()).not.toBeNull();
});

test('a server restart reports a page whose unsent edits it cannot keep, and clears it once a later restart keeps them', async () => {
  const pool = createPool();
  const restarting = page();
  const entry = openPage(pool, restarting);
  pool.setActive(restarting);
  typeUnsent(entry, 'Unsent line.\n');
  vi.mocked(captureRestartEdits).mockRejectedValueOnce(
    new DOMException('quota', 'QuotaExceededError'),
  );
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  await pool.keepUnsentEditsForNextServer();
  expect(currentRecoveryFailure()).not.toBeNull();

  await pool.keepUnsentEditsForNextServer();
  expect(currentRecoveryFailure()).toBeNull();
});

test('a server restart clears an earlier failure to keep a page that has nothing left unsent', async () => {
  const pool = createPool();
  const failing = page();
  await attachedPersistence(openPage(pool, failing));
  pool.setActive(failing);
  const refusal = refusePreservationOf(pool, failing);
  await expect(pool.closeAndClearPersistence(failing)).rejects.toBeInstanceOf(
    RecoveryPreservationError,
  );
  refusal.mockRestore();
  expect(currentRecoveryFailure()).not.toBeNull();

  await pool.keepUnsentEditsForNextServer();

  expect(currentRecoveryFailure()).toBeNull();
});

test('a closing page whose edits fail to be kept after another brain opens is not reported in that brain', async () => {
  const pool = createPool();
  const closing = page();
  const entry = openPage(pool, closing);
  const persistence = await attachedPersistence(entry);
  const { promise: refused, reject: refuse } = Promise.withResolvers<void>();
  refused.catch(() => {});
  vi.spyOn(persistence, 'flushFullState').mockReturnValue(refused);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  typeUnsent(entry, 'Unsent line.\n');

  pool.close(closing);
  switchBrainScope({ brainPath: '/acme/another-brain' });
  refuse(new DOMException('quota', 'QuotaExceededError'));
  await expect
    .poll(() => warn.mock.calls.some(([message]) => message === '[Recovery] teardown refused'))
    .toBe(true);

  expect(currentRecoveryFailure()).toBeNull();
});

test('a page that closed without keeping its unsent edits holds them until Try again keeps them', async () => {
  const pool = createPool();
  const closing = page();
  const entry = openPage(pool, closing);
  const persistence = await attachedPersistence(entry);
  const flush = vi
    .spyOn(persistence, 'flushFullState')
    .mockRejectedValueOnce(new DOMException('quota', 'QuotaExceededError'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  let released = false;
  entry.provider.on('destroy', () => {
    released = true;
  });
  typeUnsent(entry, 'Unsent line.\n');
  pool.close(closing);
  await expect.poll(currentRecoveryFailure).not.toBeNull();
  expect(released).toBe(false);
  expect(entry.provider.document.getText('source').toString()).toBe('Unsent line.\n');
  expect(currentRecoveryFailure()?.keepAgain).toBeTypeOf('function');

  currentRecoveryFailure()?.keepAgain?.();

  await expect.poll(currentRecoveryFailure).toBeNull();
  expect(flush).toHaveBeenCalledTimes(2);
  expect(released).toBe(true);
});

test('Try again on a page that closed without keeping its edits shows the attempt running, then that it still could not keep them', async () => {
  const pool = createPool();
  const closing = page();
  const entry = openPage(pool, closing);
  const persistence = await attachedPersistence(entry);
  const { promise: retried, reject: refuseAgain } = Promise.withResolvers<void>();
  retried.catch(() => {});
  const flush = vi
    .spyOn(persistence, 'flushFullState')
    .mockRejectedValueOnce(new DOMException('quota', 'QuotaExceededError'))
    .mockReturnValueOnce(retried);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  typeUnsent(entry, 'Unsent line.\n');
  pool.close(closing);
  await expect.poll(currentRecoveryFailure).not.toBeNull();
  expect(currentRecoveryFailure()).toMatchObject({ retrying: false, retryFailed: false });

  currentRecoveryFailure()?.keepAgain?.();

  expect(currentRecoveryFailure()?.retrying).toBe(true);
  refuseAgain(new DOMException('quota', 'QuotaExceededError'));
  await expect.poll(() => currentRecoveryFailure()?.retryFailed).toBe(true);
  expect(flush).toHaveBeenCalledTimes(2);
  expect(currentRecoveryFailure()?.keepAgain).toBeTypeOf('function');
});

test('Try again after a failed Try again tries once more and keeps the edits', async () => {
  const pool = createPool();
  const closing = page();
  const entry = openPage(pool, closing);
  const persistence = await attachedPersistence(entry);
  const flush = vi
    .spyOn(persistence, 'flushFullState')
    .mockRejectedValueOnce(new DOMException('quota', 'QuotaExceededError'))
    .mockRejectedValueOnce(new DOMException('quota', 'QuotaExceededError'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  typeUnsent(entry, 'Unsent line.\n');
  pool.close(closing);
  await expect.poll(currentRecoveryFailure).not.toBeNull();
  currentRecoveryFailure()?.keepAgain?.();
  await expect.poll(() => currentRecoveryFailure()?.retryFailed).toBe(true);

  currentRecoveryFailure()?.keepAgain?.();

  await expect.poll(currentRecoveryFailure).toBeNull();
  expect(flush).toHaveBeenCalledTimes(3);
});

test('Try again on a page that failed to keep its edits while it stays open keeps them once this device can, and the page stays open', async () => {
  const pool = createPool();
  const failing = page();
  const entry = openPage(pool, failing);
  await attachedPersistence(entry);
  const refusal = refusePreservationOf(pool, failing);
  await expect(pool.closeAndClearPersistence(failing)).rejects.toBeInstanceOf(
    RecoveryPreservationError,
  );
  expect(currentRecoveryFailure()).toEqual({
    keepAgain: expect.any(Function),
    retrying: false,
    retryFailed: false,
  });

  currentRecoveryFailure()?.keepAgain?.();
  await expect.poll(() => currentRecoveryFailure()?.retryFailed).toBe(true);
  expect(currentRecoveryFailure()?.keepAgain).toBeTypeOf('function');

  refusal.mockRestore();
  currentRecoveryFailure()?.keepAgain?.();

  await expect.poll(currentRecoveryFailure).toBeNull();
  expect(pool.entries.get(failing)).toBe(entry);
});
