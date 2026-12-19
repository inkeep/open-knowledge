import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createIgnoreRepository } from '../../../test-support/ignore-repository.test-helper.ts';
import {
  createFolderRouter,
  createFolderScope,
  mayReadFile,
  scopedRouter,
} from './folder-scope.ts';
import { walkFolder } from './folder-walk.ts';

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'folder-rules-')));
  createIgnoreRepository(root);
  mkdirSync(join(root, '.openknowledge'));
  writeFileSync(join(root, '.openknowledge/config.yml'), '');
  mkdirSync(join(root, 'notes/notes'), { recursive: true });
  for (const name of ['keep.md', 'keep.png', 'notes/draft.md', 'notes/chart.png']) {
    writeFileSync(join(root, 'notes', name), 'fixture');
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function checkSelection(folder: string, prefix: string) {
  const scope = createFolderScope(folder);
  const snapshot = scope.createDiscoverySnapshot();
  const router = createFolderRouter(folder, snapshot, {
    admitsRead: (path) => mayReadFile(scope, path),
  });
  const walk = await walkFolder(folder, scopedRouter(router, snapshot), snapshot);
  expect(walk.entryFailures).toEqual([]);
  expect(walk.unlisted).toEqual([]);
  const selected = new Set([...walk.document, ...walk.asset]);
  for (const [name, expected] of [
    ['keep.md', true],
    ['keep.png', true],
    ['notes/draft.md', false],
    ['notes/chart.png', false],
  ] as const) {
    const path = prefix + name;
    expect.soft(selected.has(path), path).toBe(expected);
    expect.soft(mayReadFile(scope, path), path).toBe(expected);
  }
}

test('the walk and direct reads honor rules in a re-included directory', async () => {
  writeFileSync(join(root, '.gitignore'), 'notes\n!notes/\n');
  writeFileSync(join(root, 'notes/.gitignore'), 'notes/\n');
  await checkSelection(root, 'notes/');
  await checkSelection(join(root, 'notes'), '');
});

test.each(['/', '!', '!/'])('a nested %s leaves saved folder choices intact', async (entry) => {
  writeFileSync(join(root, '.gitignore'), 'notes/notes/\n');
  writeFileSync(join(root, 'notes/.gitignore'), `${entry}\n`);
  await checkSelection(root, 'notes/');
});
