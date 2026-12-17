import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createContentFilter } from './content-filter.ts';
import {
  type DiskEvent,
  nextUnechoedWriteDue,
  registerWrite,
  startWatcher,
  takeUnechoedRemovedWrites,
  type WatcherHandle,
  writeTracker,
} from './file-watcher.ts';
import {
  forgetNativeSubscriptions,
  nativeSubscriptionOn,
} from './parcel-watcher-double.test-helper.ts';
import { contentHash } from './version-hash.ts';

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import('./parcel-watcher-double.test-helper.ts');
  return parcelWatcherModule;
});

const ECHO_DEADLINE_MS = 1_000;
const PAGES = ['left', 'middle', 'right'];

let contentDir: string;
const handles: WatcherHandle[] = [];

beforeEach(() => {
  writeTracker.clear();
  contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-unechoed-save-')));
  mkdirSync(join(contentDir, '.openknowledge'));
  for (const page of PAGES) writeFileSync(pagePath(page), `# ${page}\n`);
});

afterEach(async () => {
  vi.useRealTimers();
  for (const handle of handles.splice(0)) await handle.unsubscribe();
  forgetNativeSubscriptions();
  writeTracker.clear();
  rmSync(contentDir, { recursive: true, force: true });
});

function pagePath(page: string): string {
  return join(contentDir, `${page}.md`);
}

function saveAsOwnWrite(path: string, bytes: string): void {
  registerWrite(path, contentHash(bytes));
  writeFileSync(path, bytes);
}

async function watchContent(): Promise<{
  watcher: WatcherHandle;
  events: DiskEvent[];
  recoveries: () => number;
}> {
  const events: DiskEvent[] = [];
  let recoveries = 0;
  const watcher = await startWatcher(
    contentDir,
    async (event) => {
      events.push(event);
    },
    createContentFilter({ projectDir: contentDir, contentDir }),
    {
      forceBackend: 'parcel',
      platform: 'linux',
      onRecoveryComplete: async () => {
        recoveries += 1;
      },
    },
  );
  handles.push(watcher);
  return { watcher, events, recoveries: () => recoveries };
}

function deletedNames(events: readonly DiskEvent[]): string[] {
  return events.flatMap((event) => (event.kind === 'delete' ? [event.documentPath] : [])).sort();
}

test('a page removed after a save whose events the watcher never delivered is taken in as deleted', async () => {
  const left = pagePath('left');
  const { watcher, events, recoveries } = await watchContent();

  saveAsOwnWrite(left, '# left\n\nSaved.\n');
  unlinkSync(left);

  await expect
    .poll(() => events, { timeout: 10_000 })
    .toEqual([{ kind: 'delete', path: left, documentPath: 'left.md' }]);
  expect([...watcher.getAllFilesIndex()].map(([name]) => name)).not.toContain('left.md');
  expect(recoveries()).toBe(1);
});

test('saves removed together arm one pending check and reconcile in one recovery', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const { events, recoveries } = await watchContent();
  const idle = vi.getTimerCount();

  for (const page of PAGES) {
    saveAsOwnWrite(pagePath(page), `# ${page}\n\nSaved.\n`);
    expect(vi.getTimerCount()).toBe(idle + 1);
  }
  for (const page of PAGES) unlinkSync(pagePath(page));
  vi.advanceTimersByTime(ECHO_DEADLINE_MS);
  vi.useRealTimers();

  await expect
    .poll(() => deletedNames(events), { timeout: 10_000 })
    .toEqual(PAGES.map((page) => `${page}.md`).sort());
  expect(recoveries()).toBe(1);
});

test('a save still on disk is verified once and arms nothing further', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const { events, recoveries } = await watchContent();
  const idle = vi.getTimerCount();

  saveAsOwnWrite(pagePath('left'), '# left\n\nSaved.\n');
  expect(vi.getTimerCount()).toBe(idle + 1);
  vi.advanceTimersByTime(ECHO_DEADLINE_MS);

  expect(vi.getTimerCount()).toBe(idle);
  expect(writeTracker.has(pagePath('left'))).toBe(true);
  expect(events).toEqual([]);
  expect(recoveries()).toBe(0);
});

test('a save whose echo is delivered leaves nothing to reconcile', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const left = pagePath('left');
  const { events, recoveries } = await watchContent();
  const idle = vi.getTimerCount();

  saveAsOwnWrite(left, '# left\n\nSaved.\n');
  await nativeSubscriptionOn(contentDir).deliver([{ type: 'update', path: left }]);
  expect(writeTracker.has(left)).toBe(false);
  vi.advanceTimersByTime(ECHO_DEADLINE_MS);

  expect(vi.getTimerCount()).toBe(idle);
  expect(events).toEqual([]);
  expect(recoveries()).toBe(0);
});

test('a removal the watcher already took in triggers no recovery', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const left = pagePath('left');
  const { events, recoveries } = await watchContent();
  const idle = vi.getTimerCount();

  saveAsOwnWrite(left, '# left\n\nSaved.\n');
  unlinkSync(left);
  await nativeSubscriptionOn(contentDir).deliver([{ type: 'delete', path: left }]);
  expect(events).toEqual([{ kind: 'delete', path: left, documentPath: 'left.md' }]);
  expect(writeTracker.has(left)).toBe(true);
  vi.advanceTimersByTime(ECHO_DEADLINE_MS);
  expect(vi.getTimerCount()).toBe(idle);
  expect(writeTracker.has(left)).toBe(false);
  vi.useRealTimers();

  await nativeSubscriptionOn(contentDir).deliver([{ type: 'update', path: pagePath('middle') }]);

  expect(recoveries()).toBe(0);
  expect(deletedNames(events)).toEqual(['left.md']);
});

test('stopping the watcher cancels a pending check', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const left = pagePath('left');
  const { watcher, events, recoveries } = await watchContent();
  const idle = vi.getTimerCount();

  saveAsOwnWrite(left, '# left\n\nSaved.\n');
  unlinkSync(left);
  expect(vi.getTimerCount()).toBe(idle + 1);
  await watcher.unsubscribe();
  handles.splice(handles.indexOf(watcher), 1);

  expect(vi.getTimerCount()).toBeLessThan(idle + 1);
  vi.advanceTimersByTime(ECHO_DEADLINE_MS * 5);
  expect(events).toEqual([]);
  expect(recoveries()).toBe(0);
});

test('an unechoed save is reported only once its file is gone and its echo is overdue', () => {
  const left = pagePath('left');
  const savedAt = Date.now();
  saveAsOwnWrite(left, '# left\n\nSaved.\n');
  unlinkSync(left);

  expect(nextUnechoedWriteDue(contentDir)).toBeGreaterThanOrEqual(savedAt + ECHO_DEADLINE_MS);
  expect(takeUnechoedRemovedWrites(contentDir, savedAt)).toEqual([]);
  expect(takeUnechoedRemovedWrites(join(contentDir, '.openknowledge'), savedAt + 60_000)).toEqual(
    [],
  );
  expect(takeUnechoedRemovedWrites(contentDir, savedAt + 60_000)).toEqual([left]);
  expect(writeTracker.has(left)).toBe(false);
  expect(nextUnechoedWriteDue(contentDir)).toBeUndefined();
});
