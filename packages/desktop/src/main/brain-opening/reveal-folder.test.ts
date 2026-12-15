import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { revealFolderWith } from './reveal-folder.ts';

const made: string[] = [];

afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

function scratch(): string {
  const folder = mkdtempSync(join(tmpdir(), 'reveal-folder-'));
  made.push(folder);
  return folder;
}

test("reveals a brain's folder that is there, and nothing for one that is gone or is not a folder", () => {
  const revealed: string[] = [];
  const reveal = revealFolderWith({ showItemInFolder: (path) => revealed.push(path) });
  const folder = scratch();
  const file = join(folder, 'note.md');
  writeFileSync(file, '# Note\n');
  expect(reveal(folder)).toBe(true);
  expect(reveal(join(folder, 'gone'))).toBe(false);
  expect(reveal(file)).toBe(false);
  expect(revealed).toEqual([folder]);
});
