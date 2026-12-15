import { FSWatcher } from 'chokidar';
import { expect, onTestFinished, test, vi } from 'vitest';

test('a late directory read consumes its own missed changes without retiring a newer read', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const watcher = new FSWatcher();
  const key = 'directory-read';
  try {
    const first = watcher._throttle('readdir', key, 1_000);
    if (first === false) throw new Error('The first directory read was not admitted');
    expect(watcher._throttle('readdir', key, 1_000)).toBe(false);
    expect(watcher._throttle('readdir', key, 1_000)).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);

    const second = watcher._throttle('readdir', key, 1_000);
    if (second === false) throw new Error('The newer directory read was not admitted');
    expect(watcher._throttle('readdir', key, 1_000)).toBe(false);
    expect(first.clear()).toBe(2);
    expect(watcher._throttle('readdir', key, 1_000)).toBe(false);
    expect(first.clear()).toBe(0);
    expect(watcher._throttle('readdir', key, 1_000)).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(second.clear()).toBe(3);
    expect(second.clear()).toBe(0);
  } finally {
    await watcher.close();
  }
});
