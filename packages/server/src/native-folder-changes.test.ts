import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { getLogger } from './logger.ts';
import { getMetrics } from './metrics.ts';
import { subscribeNativeFolderChanges } from './native-folder-changes.ts';
import {
  forgetNativeSubscriptions,
  latestNativeSubscriptionOn,
  nativeSubscriptionCount,
  nativeSubscriptionOn,
} from './parcel-watcher-double.test-helper.ts';
import { createManualClock } from './watcher-clock.test-helper.ts';
import { installWatcherClock } from './watcher-clock.ts';

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import('./parcel-watcher-double.test-helper.ts');
  return parcelWatcherModule;
});

test.each([
  null,
  'Events were dropped by the FSEvents client. File system must be re-scanned.',
  'Too many events. File system must be re-scanned.',
  'Events were dropped by the kernel. File system must be re-scanned.',
])('native folder keeps the supplied file paths for %s', async (message) => {
  forgetNativeSubscriptions();
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-native-notice-')));
  const file = join(folder, 'note.md');
  await writeFile(file, '# Changed\n');
  const batches: string[][] = [];
  const errors: unknown[] = [];
  const subscription = await subscribeNativeFolderChanges(
    folder,
    (paths) => batches.push([...paths]),
    (error) => errors.push(error),
  );
  try {
    expect(subscription).not.toBeNull();
    await nativeSubscriptionOn(folder).deliver(
      [{ path: file, type: 'update' }],
      message === null ? null : new Error(message),
    );
    expect(batches).toEqual([[file]]);
    expect(errors).toEqual([]);
  } finally {
    await subscription?.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test.each([
  'Events were dropped by the FSEvents client. File system must be re-scanned.',
  'Too many events. File system must be re-scanned.',
  'Events were dropped by the kernel. File system must be re-scanned.',
])('native folder reports %s at warn with its error and event count', async (message) => {
  forgetNativeSubscriptions();
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-native-report-')));
  const reports: unknown[] = [];
  const errors: unknown[] = [];
  const warn = vi.spyOn(getLogger('native-folder-changes'), 'warn').mockImplementation((data) => {
    reports.push(data);
  });
  const subscription = await subscribeNativeFolderChanges(
    folder,
    () => {},
    (error) => errors.push(error),
  );
  try {
    expect(subscription).not.toBeNull();
    const notice = new Error(message);
    await nativeSubscriptionOn(folder).deliver(
      [
        { path: join(folder, 'first.md'), type: 'update' },
        { path: join(folder, 'second.md'), type: 'create' },
      ],
      notice,
    );
    expect(reports).toEqual([{ err: notice, eventCount: 2 }]);
    expect(errors).toEqual([]);
  } finally {
    warn.mockRestore();
    await subscription?.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test('native folder reports nothing at warn for an ordinary batch', async () => {
  forgetNativeSubscriptions();
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-native-quiet-')));
  const file = join(folder, 'note.md');
  const batches: string[][] = [];
  const reports: unknown[] = [];
  const warn = vi.spyOn(getLogger('native-folder-changes'), 'warn').mockImplementation((data) => {
    reports.push(data);
  });
  const subscription = await subscribeNativeFolderChanges(
    folder,
    (paths) => batches.push([...paths]),
    () => {},
  );
  try {
    expect(subscription).not.toBeNull();
    await nativeSubscriptionOn(folder).deliver([{ path: file, type: 'update' }]);
    expect(batches).toEqual([[file]]);
    expect(reports).toEqual([]);
  } finally {
    warn.mockRestore();
    await subscription?.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test('native folder forwards an unrelated error without admitting its paths, subscribes again, and leaves nothing behind once closed', async () => {
  forgetNativeSubscriptions();
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-native-error-')));
  const batches: string[][] = [];
  const errors: unknown[] = [];
  const clock = createManualClock();
  const restoreClock = installWatcherClock(clock);
  const resubscribed: string[] = [];
  const subscription = await subscribeNativeFolderChanges(
    folder,
    (paths) => batches.push([...paths]),
    (error) => errors.push(error),
    { onResubscribed: () => resubscribed.push(folder) },
  );
  try {
    expect(subscription).not.toBeNull();
    const first = nativeSubscriptionOn(folder);
    const error = new Error('Native watcher unavailable');
    const watcherErrorsBefore = getMetrics().watcherErrors;
    await first.deliver([{ path: join(folder, 'note.md'), type: 'update' }], error);
    expect(batches).toEqual([]);
    expect(errors).toEqual([error]);
    expect(getMetrics().watcherErrors - watcherErrorsBefore).toBe(1);
    expect(clock.pendingTimers()).toBe(1);

    clock.advance(0);
    await vi.waitFor(() => expect(resubscribed).toEqual([folder]));
    const second = latestNativeSubscriptionOn(folder);
    expect(nativeSubscriptionCount(folder)).toBe(2);
    await subscription?.close();

    expect(clock.pendingTimers()).toBe(0);
    expect([first.nativeReleases(), second.nativeReleases()]).toEqual([1, 1]);
  } finally {
    await subscription?.close();
    restoreClock();
    await rm(folder, { recursive: true, force: true });
  }
});
