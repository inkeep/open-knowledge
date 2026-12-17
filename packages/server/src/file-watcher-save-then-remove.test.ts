import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createContentFilter } from './content-filter.ts';
import {
  type DiskEvent,
  registerWrite,
  startWatcher,
  type WatcherHandle,
  writeTracker,
} from './file-watcher.ts';
import { contentHash } from './version-hash.ts';

const ROUNDS = 8;
const SAVE_TO_CHANGE_MS = 10;

let contentDir: string;
const handles: WatcherHandle[] = [];

beforeEach(() => {
  writeTracker.clear();
  contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-save-then-remove-')));
  mkdirSync(join(contentDir, '.openknowledge'));
  for (let round = 0; round < ROUNDS; round++) {
    writeFileSync(join(contentDir, `page-${round}.md`), `# Page ${round}\n`);
  }
});

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.unsubscribe();
  writeTracker.clear();
  rmSync(contentDir, { recursive: true, force: true });
});

function saveAtomically(path: string, bytes: string): void {
  registerWrite(path, contentHash(bytes));
  const staged = `${path}.tmp.${process.pid}`;
  writeFileSync(staged, bytes);
  renameSync(staged, path);
}

async function watchContent(): Promise<{ watcher: WatcherHandle; events: DiskEvent[] }> {
  const events: DiskEvent[] = [];
  const watcher = await startWatcher(
    contentDir,
    async (event) => {
      events.push(event);
    },
    createContentFilter({ projectDir: contentDir, contentDir }),
    { forceBackend: 'parcel' },
  );
  handles.push(watcher);
  return { watcher, events };
}

function indexedPages(watcher: WatcherHandle): string[] {
  return [...watcher.getAllFilesIndex()]
    .map(([name]) => name)
    .filter((name) => name.startsWith('page-') || name.startsWith('moved-'))
    .sort();
}

function pages(prefix: string): string[] {
  return Array.from({ length: ROUNDS }, (_, round) => `${prefix}-${round}.md`).sort();
}

async function afterEachSave(change: (round: number, page: string) => void): Promise<void> {
  for (let round = 0; round < ROUNDS; round++) {
    const page = join(contentDir, `page-${round}.md`);
    saveAtomically(page, `# Page ${round}\n\nSaved.\n`);
    await new Promise((resolve) => setTimeout(resolve, SAVE_TO_CHANGE_MS));
    change(round, page);
  }
}

test('every page removed right after a save is taken in as deleted', async () => {
  const { watcher, events } = await watchContent();

  await afterEachSave((_, page) => unlinkSync(page));

  const deleted = (): string[] =>
    [
      ...new Set(events.flatMap((event) => (event.kind === 'delete' ? [event.documentPath] : []))),
    ].sort();
  await expect.poll(deleted, { timeout: 15_000 }).toEqual(pages('page'));
  expect(indexedPages(watcher)).toEqual([]);
}, 30_000);

test('every page renamed right after a save is listed only under its new name', async () => {
  const { watcher } = await watchContent();

  await afterEachSave((round, page) => renameSync(page, join(contentDir, `moved-${round}.md`)));

  await expect.poll(() => indexedPages(watcher), { timeout: 15_000 }).toEqual(pages('moved'));
}, 30_000);
