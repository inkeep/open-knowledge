import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { Doc } from 'yjs';
import { ProviderPool } from '@/editor/provider-pool.test-helper';
import { RecoveryPreservationError } from '@/editor/recovered-edits';
import { captureRestartEdits } from '@/editor/recovered-edits-preservation';
import {
  clearRecoveryFailure,
  currentRecoveryFailure,
  reportRecoveryFailure,
} from '@/editor/recovery-failure';
import { toast } from '@/lib/toast';
import { getBrainScopeSignal, switchBrainScope } from './brain-scope';
import {
  navigateAfterBrainSave,
  registerBrainSessionRecovery,
  saveBrainWorkBeforeSwitch,
} from './brain-session-ended';

vi.mock('@/lib/toast', { spy: true });

function saveFailures() {
  return vi
    .mocked(toast.show)
    .mock.calls.map(([notice]) => notice)
    .filter(
      (notice) =>
        notice.tone === 'error' &&
        !(notice.actions?.main.kind === 'retry' && notice.actions.main.busy),
    );
}

function saveSuccesses() {
  return vi
    .mocked(toast.show)
    .mock.calls.map(([notice]) => notice)
    .filter((notice) => notice.tone === 'success');
}

const outboxLookup = vi.hoisted(() => ({ timesOut: false }));

vi.mock('@/editor/replay-outbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/replay-outbox')>();
  return {
    ...actual,
    readReplayOutboxEntry: async (key: Parameters<typeof actual.readReplayOutboxEntry>[0]) => {
      if (outboxLookup.timesOut)
        throw new actual.ReplayOutboxTimeoutError('read', key.documentPath, new Promise(() => {}));
      return actual.readReplayOutboxEntry(key);
    },
  };
});

vi.mock('@/editor/recovered-edits-preservation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/recovered-edits-preservation')>();
  return { ...actual, captureRestartEdits: vi.fn(actual.captureRestartEdits) };
});

const pools: ProviderPool[] = [];

const SAVE_WARNING =
  'Your edits could not be saved on this device. Keep this tab open and try again.';

beforeEach(() => {
  outboxLookup.timesOut = false;
  vi.mocked(toast.show).mockClear();
  vi.stubGlobal(
    'window',
    Object.assign(Object.create(globalThis), { location: new URL('http://127.0.0.1/') }),
  );
  switchBrainScope({ brainPath: null });
});

afterEach(() => {
  for (const pool of pools.splice(0)) pool.dispose();
  switchBrainScope({ brainPath: null });
  toast.clearAll();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('leaving to sign in again keeps the tab, with the save warning and Try again, while a closed page’s edits could not be kept on this device, even when the open editor saves', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const save = openWorkSave();
  reportRecoveryFailure(new Doc(), getBrainScopeSignal(), async () => {});
  const leave = vi.fn(() => undefined);

  const left = await navigateAfterBrainSave(leave, 'sign-in');

  expect(save).toHaveBeenCalledWith('kept');
  expect({ left, leaveCalls: leave.mock.calls.length }).toEqual({ left: false, leaveCalls: 0 });
  expect(saveFailures().at(-1)).toMatchObject({
    title: SAVE_WARNING,
    actions: { main: { kind: 'retry' } },
  });
});

test('leaving to sign in again goes ahead without a save warning when nothing is left to save and no editor is open', async () => {
  const leave = vi.fn(() => undefined);

  const left = await navigateAfterBrainSave(leave, 'sign-in');

  expect({ left, leaveCalls: leave.mock.calls.length }).toEqual({ left: true, leaveCalls: 1 });
  expect(saveFailures()).toHaveLength(0);
});

function clickTryAgain(): void {
  const action = saveFailures().at(-1)?.actions?.main;
  if (action?.kind !== 'retry') throw new Error('Expected a save retry action');
  Reflect.apply(action.onSelect, undefined, []);
}

interface ClosedPageWithUnkeptEdits {
  readonly freeDeviceStorage: () => void;
  readonly keepAttempts: () => number;
}

function closedPageWithUnkeptEdits(): ClosedPageWithUnkeptEdits {
  const edits = new Doc();
  const whileShown = getBrainScopeSignal();
  let storageFull = true;
  let attempts = 0;
  const keep = async (): Promise<void> => {
    attempts += 1;
    await Promise.resolve();
    if (storageFull) reportRecoveryFailure(edits, whileShown, keep);
    else clearRecoveryFailure(edits, whileShown);
  };
  reportRecoveryFailure(edits, whileShown, keep);
  return {
    freeDeviceStorage: () => {
      storageFull = false;
    },
    keepAttempts: () => attempts,
  };
}

function openWorkSave() {
  const save = vi.fn<(unsent: 'kept' | 'refused') => Promise<void>>(async () => {});
  onTestFinished(registerBrainSessionRecovery({ save, resume: () => {} }));
  return save;
}

test('Try again, once the device can keep a closed page’s edits again, keeps them, says they are saved, and the next Sign in again leaves', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const page = closedPageWithUnkeptEdits();
  const leave = vi.fn(() => undefined);

  expect(await navigateAfterBrainSave(leave, 'sign-in')).toBe(false);
  expect(saveFailures()).toHaveLength(1);

  page.freeDeviceStorage();
  clickTryAgain();
  await vi.waitFor(() =>
    expect(saveSuccesses().map((notice) => notice.title)).toContain(
      'Your edits are saved. Sign in again to continue.',
    ),
  );
  expect(saveFailures()).toHaveLength(1);
  expect(currentRecoveryFailure()).toBeNull();

  expect(await navigateAfterBrainSave(leave, 'sign-in')).toBe(true);
  expect(leave).toHaveBeenCalledTimes(1);
});

test('Try again while a closed page’s edits still cannot be kept tries to keep them again and shows the save warning again, not saved', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const page = closedPageWithUnkeptEdits();
  const leave = vi.fn(() => undefined);

  expect(await navigateAfterBrainSave(leave, 'sign-in')).toBe(false);
  const attemptsBeforeTryAgain = page.keepAttempts();

  clickTryAgain();
  await vi.waitFor(() => expect(saveFailures()).toHaveLength(2));

  expect(page.keepAttempts()).toBeGreaterThan(attemptsBeforeTryAgain);
  expect(saveFailures().at(-1)).toMatchObject({
    title: SAVE_WARNING,
    actions: { main: { kind: 'retry' } },
  });
  expect(saveSuccesses()).toHaveLength(0);
  expect(currentRecoveryFailure()).not.toBeNull();
  expect(leave).not.toHaveBeenCalled();
});

test('Sign in again from the account recovery dialog, once the device can keep a closed page’s edits again, keeps them and leaves', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const page = closedPageWithUnkeptEdits();
  const leave = vi.fn(() => undefined);

  expect(await navigateAfterBrainSave(leave, 'sign-in')).toBe(false);

  page.freeDeviceStorage();

  expect(await navigateAfterBrainSave(leave, 'sign-in')).toBe(true);
  expect(leave).toHaveBeenCalledTimes(1);
  expect(currentRecoveryFailure()).toBeNull();
});

test('switching brains stays, with the save warning, while a closed page’s edits cannot be kept, and the open work is still saved as refused', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const save = openWorkSave();
  closedPageWithUnkeptEdits();

  expect(await saveBrainWorkBeforeSwitch({ unsent: 'refused' })).toBe(false);

  expect(save).toHaveBeenCalledWith('refused');
  expect(save).not.toHaveBeenCalledWith('kept');
  expect(saveFailures().at(-1)).toMatchObject({
    title: SAVE_WARNING,
    actions: { main: { kind: 'retry' } },
  });
  expect(currentRecoveryFailure()).not.toBeNull();
});

test('a brain switch and its Try again agree: both stay while a closed page’s edits cannot be kept, and both go ahead once they are kept', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const save = openWorkSave();
  const page = closedPageWithUnkeptEdits();

  expect(await saveBrainWorkBeforeSwitch()).toBe(false);

  clickTryAgain();
  await vi.waitFor(() => expect(saveFailures()).toHaveLength(2));
  expect(saveSuccesses()).toHaveLength(0);
  expect(await saveBrainWorkBeforeSwitch()).toBe(false);

  page.freeDeviceStorage();
  clickTryAgain();
  await vi.waitFor(() =>
    expect(saveSuccesses().map((notice) => notice.title)).toContain(
      'Your edits are saved. Try leaving again to continue.',
    ),
  );
  expect(await saveBrainWorkBeforeSwitch()).toBe(true);
  expect(currentRecoveryFailure()).toBeNull();

  expect(save).toHaveBeenCalledWith('kept');
  expect(save).not.toHaveBeenCalledWith('refused');
});

test('leaving keeps the tab, with the save warning, when keeping a closed page’s edits never finishes before the save time runs out', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  reportRecoveryFailure(new Doc(), getBrainScopeSignal(), () => new Promise<void>(() => {}));
  const leave = vi.fn(() => undefined);
  const pending = Symbol('pending');

  const left = navigateAfterBrainSave(leave, 'sign-in');
  await vi.advanceTimersByTimeAsync(0);
  expect(currentRecoveryFailure()?.retrying).toBe(true);
  expect(await Promise.race([left, Promise.resolve(pending)])).toBe(pending);
  expect(vi.getTimerCount()).toBe(1);

  await vi.runOnlyPendingTimersAsync();

  expect(await Promise.race([left, Promise.resolve(pending)])).toBe(false);
  expect(leave).not.toHaveBeenCalled();
  expect(saveFailures().at(-1)).toMatchObject({
    title: SAVE_WARNING,
    actions: { main: { kind: 'retry' } },
  });
});

type ActiveEntry = Extract<NonNullable<ReturnType<ProviderPool['open']>>, { kind: 'active' }>;

function createPool(): ProviderPool {
  const pool = new ProviderPool(5, 'ws://127.0.0.1:1/collab');
  pool.setExpectedServerInstanceId('server-one');
  pools.push(pool);
  return pool;
}

async function openStoredPage(pool: ProviderPool) {
  const documentPath = `closed-page-edits-${randomUUID()}`;
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected an active pool entry');
  entry.observerCleanup = () => {};
  await expect.poll(() => entry.persistence).not.toBeNull();
  const persistence = entry.persistence;
  if (persistence === null) throw new Error('expected persistence to attach');
  await persistence.whenSynced;
  return { documentPath, entry, persistence };
}

function typeUnsent(entry: ActiveEntry, text: string): void {
  entry.provider.document.getText('source').insert(0, text);
}

function openEditorOn(pool: ProviderPool): void {
  onTestFinished(
    registerBrainSessionRecovery({ save: () => pool.prepareForNavigation(), resume: () => {} }),
  );
}

function holdClosingKeep(persistence: NonNullable<ActiveEntry['persistence']>) {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  promise.catch(() => {});
  const flush = vi.spyOn(persistence, 'flushFullState').mockReturnValueOnce(promise);
  return { flush, kept: () => resolve(), refused: (error: unknown) => reject(error) };
}

const STILL_WAITING = Symbol('still waiting');

async function outcomeOnceQueuedWorkHasRun<T>(pending: Promise<T>) {
  await new Promise<void>((resolve) => setImmediate(resolve));
  return Promise.race([pending, Promise.resolve(STILL_WAITING)]);
}

const storageFull = () => new DOMException('quota', 'QuotaExceededError');

test('preservation retry: leaving to sign in again goes ahead once this device answers again, after looking up a page’s unsent copy timed out while it was removed elsewhere', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const pool = createPool();
  const { documentPath } = await openStoredPage(pool);
  openEditorOn(pool);
  outboxLookup.timesOut = true;
  await expect(
    pool.closeAndClearPersistence(documentPath, false, 'document-deleted'),
  ).rejects.toBeInstanceOf(RecoveryPreservationError);
  expect(currentRecoveryFailure()).not.toBeNull();
  outboxLookup.timesOut = false;
  const leave = vi.fn(() => undefined);

  const left = await navigateAfterBrainSave(leave, 'sign-in');

  expect({ left, leaveCalls: leave.mock.calls.length }).toEqual({ left: true, leaveCalls: 1 });
  expect(currentRecoveryFailure()).toBeNull();
  expect(saveFailures().map((notice) => notice.title)).not.toContain(SAVE_WARNING);
});

test('preservation retry: leaving to sign in again keeps the tab, with the save warning, while looking up a page’s unsent copy on this device still times out', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const pool = createPool();
  const { documentPath } = await openStoredPage(pool);
  openEditorOn(pool);
  outboxLookup.timesOut = true;
  await expect(
    pool.closeAndClearPersistence(documentPath, false, 'document-deleted'),
  ).rejects.toBeInstanceOf(RecoveryPreservationError);
  const leave = vi.fn(() => undefined);

  const left = await navigateAfterBrainSave(leave, 'sign-in');

  expect({ left, leaveCalls: leave.mock.calls.length }).toEqual({ left: false, leaveCalls: 0 });
  expect(currentRecoveryFailure()).not.toBeNull();
  expect(saveFailures().at(-1)).toMatchObject({
    title: SAVE_WARNING,
    actions: { main: { kind: 'retry' } },
  });
});

test('closing keep in flight: leaving to sign in again with no editor open waits while a closed page’s edits are still being kept on this device, then goes ahead once they are kept', async () => {
  const pool = createPool();
  const { documentPath, entry, persistence } = await openStoredPage(pool);
  const keep = holdClosingKeep(persistence);
  typeUnsent(entry, 'Unsent line.\n');
  pool.close(documentPath);
  expect(keep.flush).toHaveBeenCalledTimes(1);
  expect(currentRecoveryFailure()).toBeNull();
  const leave = vi.fn(() => undefined);

  const left = navigateAfterBrainSave(leave, 'sign-in');

  expect(await outcomeOnceQueuedWorkHasRun(left)).toBe(STILL_WAITING);
  expect(leave).not.toHaveBeenCalled();
  keep.kept();
  expect(await left).toBe(true);
  expect(leave).toHaveBeenCalledTimes(1);
  expect(saveFailures()).toHaveLength(0);
});

test('closing keep in flight: leaving to sign in again with no editor open keeps the tab, with the save warning, when a closed page’s edits still being kept then cannot be kept', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const pool = createPool();
  const { documentPath, entry, persistence } = await openStoredPage(pool);
  const keep = holdClosingKeep(persistence);
  keep.flush.mockRejectedValue(storageFull());
  typeUnsent(entry, 'Unsent line.\n');
  pool.close(documentPath);
  const leave = vi.fn(() => undefined);

  const left = navigateAfterBrainSave(leave, 'sign-in');

  expect(await outcomeOnceQueuedWorkHasRun(left)).toBe(STILL_WAITING);
  keep.refused(storageFull());
  expect(await left).toBe(false);
  expect(leave).not.toHaveBeenCalled();
  expect(currentRecoveryFailure()).not.toBeNull();
  expect(saveFailures().at(-1)).toMatchObject({
    title: SAVE_WARNING,
    actions: { main: { kind: 'retry' } },
  });
});

test('closing keep in flight: switching brains with no editor open waits while a closed page’s edits are still being kept on this device, then goes ahead once they are kept', async () => {
  const pool = createPool();
  const { documentPath, entry, persistence } = await openStoredPage(pool);
  const keep = holdClosingKeep(persistence);
  typeUnsent(entry, 'Unsent line.\n');
  pool.close(documentPath);

  const switched = saveBrainWorkBeforeSwitch();

  expect(await outcomeOnceQueuedWorkHasRun(switched)).toBe(STILL_WAITING);
  keep.kept();
  expect(await switched).toBe(true);
  expect(currentRecoveryFailure()).toBeNull();
  expect(saveFailures()).toHaveLength(0);
});

test('closing keep in flight: leaving another brain does not wait for a page still being kept from the brain shown before it', async () => {
  const pool = createPool();
  const { documentPath, entry, persistence } = await openStoredPage(pool);
  const keep = holdClosingKeep(persistence);
  typeUnsent(entry, 'Unsent line.\n');
  pool.close(documentPath);
  switchBrainScope({ brainPath: '/acme/another-brain' });
  const leave = vi.fn(() => undefined);

  const left = navigateAfterBrainSave(leave, 'sign-in');

  expect(await outcomeOnceQueuedWorkHasRun(left)).toBe(true);
  expect(leave).toHaveBeenCalledTimes(1);
  keep.kept();
});

async function serverRestartCouldNotKeepUnsentEdits(pool: ProviderPool, keeping: () => void) {
  const { documentPath, entry } = await openStoredPage(pool);
  pool.setActive(documentPath);
  openEditorOn(pool);
  typeUnsent(entry, 'Unsent line.\n');
  keeping();
  await pool.keepUnsentEditsForNextServer();
  expect(captureRestartEdits).toHaveBeenCalled();
  expect(currentRecoveryFailure()).not.toBeNull();
}

test('restart keep retry: leaving to sign in again goes ahead once this device can keep a page’s unsent edits again, after keeping them for a server restart failed', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const pool = createPool();
  await serverRestartCouldNotKeepUnsentEdits(pool, () => {
    vi.mocked(captureRestartEdits).mockRejectedValueOnce(storageFull());
  });
  const leave = vi.fn(() => undefined);

  const left = await navigateAfterBrainSave(leave, 'sign-in');

  expect({ left, leaveCalls: leave.mock.calls.length }).toEqual({ left: true, leaveCalls: 1 });
  expect(currentRecoveryFailure()).toBeNull();
  expect(saveFailures().map((notice) => notice.title)).not.toContain(SAVE_WARNING);
});

test('restart keep retry: leaving to sign in again keeps the tab, with the save warning and Try again, while this device still cannot keep a page’s unsent edits from a server restart', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => {
    vi.mocked(captureRestartEdits).mockReset();
  });
  const pool = createPool();
  await serverRestartCouldNotKeepUnsentEdits(pool, () => {
    vi.mocked(captureRestartEdits).mockRejectedValue(storageFull());
  });
  const leave = vi.fn(() => undefined);

  const left = await navigateAfterBrainSave(leave, 'sign-in');

  expect({ left, leaveCalls: leave.mock.calls.length }).toEqual({ left: false, leaveCalls: 0 });
  expect(currentRecoveryFailure()).not.toBeNull();
  expect(saveFailures().at(-1)).toMatchObject({
    title: SAVE_WARNING,
    actions: { main: { kind: 'retry' } },
  });
});
