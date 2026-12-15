import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { scanStorableDiskAssets } from './asset-lane.ts';

const FILTER = {
  isExcluded: () => false,
  isPathIgnored: () => false,
  isDirExcluded: () => false,
  isSkillFolderFile: () => false,
  isSkillFolderFileAsync: async () => false,
};

let folder: string;

beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-first-import-scan-')));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

test('the first-import scan leaves every file a document name could hold to the import', async () => {
  const files: Record<string, string | Buffer> = {
    'page.md': '# Page\n',
    'legacy.md': Buffer.from('Caf\xe9\n', 'latin1'),
    'notes.txt': 'plain\n',
    'latin1.txt': Buffer.from('Caf\xe9\n', 'latin1'),
    'diagram.mmd': 'graph TD\n',
    'images/corrupt.png': 'this is not an image\n',
    'tools/payload.exe': Buffer.from([0x4d, 0x5a, 0x90, 0x00]),
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), content);
  }

  const found = await scanStorableDiskAssets(folder, FILTER);

  expect([...found.keys()].sort()).toEqual(['images/corrupt.png', 'tools/payload.exe']);
});

test('the first-import scan keeps a text file that yields its name to a same-name page', async () => {
  await writeFile(join(folder, 'real.csv.md'), '# Notes on the data\n');
  await writeFile(join(folder, 'real.csv'), 'local,csv\n');
  await writeFile(join(folder, 'plain.csv'), 'plain,csv\n');

  const found = await scanStorableDiskAssets(folder, FILTER);

  expect([...found.keys()].sort()).toEqual(['real.csv']);
});
