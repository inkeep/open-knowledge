import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { waitForLoneFileWindowAt } from './lone-file-window';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function folderWith(...names: string[]): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-lone-file-window-')));
  roots.push(root);
  mkdirSync(join(root, 'notes'));
  for (const name of names) writeFileSync(join(root, 'notes', name), `# ${name}\n`);
  return join(root, 'notes');
}

function windowShowing(path: string | null) {
  return { label: path, evaluate: () => Promise.resolve(path) };
}

test('finds the lone-file window whose session names the file, among other windows', async () => {
  const notes = folderWith('trip-notes.md', 'packing-list.md');
  const main = windowShowing(null);
  const first = windowShowing(join(notes, 'trip-notes.md'));
  const second = windowShowing(join(notes, 'packing-list.md'));

  const found = await waitForLoneFileWindowAt(
    { windows: () => [main, first, second] },
    join(notes, 'packing-list.md'),
    { timeout: 1_000 },
  );

  expect(found).toBe(second);
});

test.skipIf(process.platform === 'win32')(
  'matches a session that names the file through another spelling of its folder',
  async () => {
    const notes = folderWith('packing-list.md');
    const alias = join(notes, '..', 'alias');
    symlinkSync(notes, alias);
    const opened = windowShowing(join(alias, 'packing-list.md'));

    const found = await waitForLoneFileWindowAt(
      { windows: () => [opened] },
      join(notes, 'packing-list.md'),
      { timeout: 1_000 },
    );

    expect(found).toBe(opened);
  },
);

test('waits for a window that opens after the wait began', async () => {
  const notes = folderWith('trip-notes.md', 'packing-list.md');
  const windows = [windowShowing(join(notes, 'trip-notes.md'))];
  const later = windowShowing(join(notes, 'packing-list.md'));
  let asked = 0;

  const found = await waitForLoneFileWindowAt(
    {
      windows: () => {
        asked += 1;
        if (asked === 2) windows.push(later);
        return windows;
      },
    },
    join(notes, 'packing-list.md'),
    { timeout: 5_000 },
  );

  expect(found).toBe(later);
});

test('gives up naming what the lone-file windows show when none shows the file', async () => {
  const notes = folderWith('trip-notes.md', 'packing-list.md');

  await expect(
    waitForLoneFileWindowAt(
      { windows: () => [windowShowing(null), windowShowing(join(notes, 'trip-notes.md'))] },
      join(notes, 'packing-list.md'),
      { timeout: 500 },
    ),
  ).rejects.toThrow(/no lone-file window shows .*packing-list\.md.*trip-notes\.md/s);
});
