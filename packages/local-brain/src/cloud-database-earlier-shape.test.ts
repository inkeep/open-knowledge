import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { liveDocuments } from './cloud-database.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';
import { brainDatabasePath } from './state-root.ts';

let base: string;
let folder: string;
let stateRoot: string;
let runtime: LocalBrainRuntime | undefined;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-cloud-database-earlier-shape-')));
  folder = join(base, 'handbook');
  stateRoot = join(base, 'state');
  await mkdir(stateRoot);
  await mkdir(join(folder, 'guides'), { recursive: true });
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await writeFile(join(folder, 'guides/setup.mdx'), '# Setup\n');
  await writeFile(join(folder, 'beta.md.md'), '# Beta\n');
  await writeFile(join(folder, 'readme.txt'), 'plain\n');
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  await rm(base, { recursive: true, force: true });
});

async function importedDatabase(): Promise<string> {
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      throw error;
    },
  });
  const { projectId } = runtime.project;
  await runtime.close();
  runtime = undefined;
  return brainDatabasePath(stateRoot, projectId);
}

async function documentPaths(file: string): Promise<{ docName: string; path: string }[]> {
  const db = openNodeSqliteDb(file);
  try {
    return (await liveDocuments(db))
      .map(({ docName, path }) => ({ docName, path }))
      .sort((left, right) => left.path.localeCompare(right.path));
  } finally {
    db.close();
  }
}

const EXPECTED = [
  { docName: 'beta.md', path: 'beta.md.md' },
  { docName: 'guides/setup', path: 'guides/setup.mdx' },
  { docName: 'note', path: 'note.md' },
  { docName: 'readme.txt', path: 'readme.txt' },
];

test('live documents keep their file names and paths', async () => {
  const file = await importedDatabase();
  expect(await documentPaths(file)).toEqual(EXPECTED);
});
