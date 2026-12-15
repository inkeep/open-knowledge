import { chmod, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { findFolderDatabases } from './folder-databases.ts';
import { identifyRoot } from './inventory.ts';
import { brainLocatorPath } from './locator.ts';
import { importMappingPath } from './mapping.ts';
import { openLocalBrain } from './open.ts';
import { brainDatabasePath } from './state-root.ts';

let sandbox: string;
let folder: string;
let stateRoot: string;

beforeEach(async () => {
  sandbox = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-databases-')));
  await writeFile(join(sandbox, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(sandbox, 'notes');
  stateRoot = join(sandbox, 'state');
  await mkdir(folder);
  await writeFile(join(folder, 'note.md'), '# Note\n');
});

afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

async function importFolder(): Promise<string> {
  const brain = await openLocalBrain({ projectDir: folder, folder, stateRoot });
  brain.close();
  return brain.projectId;
}

async function forgetPointers(): Promise<void> {
  await rm(brainLocatorPath(folder));
  await rm(importMappingPath(stateRoot, await identifyRoot(folder)));
}

test('finds the database bound to the folder in the brains store and in a projects store an earlier version wrote', async () => {
  const brainId = await importFolder();
  const bound = (store: string) => [
    {
      projectId: brainId,
      databasePath: join(stateRoot, store, brainId, 'project.sqlite'),
      rootPath: folder,
    },
  ];
  const found = () =>
    findFolderDatabases({ stateRoot, boundTo: (rootPath) => rootPath === folder }).found;

  expect(found()).toEqual(bound('brains'));
  await rename(join(stateRoot, 'brains'), join(stateRoot, 'projects'));
  expect(found()).toEqual(bound('projects'));
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'lists a database it cannot look at as uninspectable and still finds the others',
  async () => {
    const hidden = await importFolder();
    await forgetPointers();
    const visible = await importFolder();
    const hiddenDirectory = join(stateRoot, 'brains', hidden);
    await chmod(hiddenDirectory, 0o000);
    try {
      const databases = findFolderDatabases({
        stateRoot,
        boundTo: (rootPath) => rootPath === folder,
      });

      expect(databases.found).toEqual([
        {
          projectId: visible,
          databasePath: brainDatabasePath(stateRoot, visible),
          rootPath: folder,
        },
      ]);
      expect(databases.uninspectable).toEqual([
        {
          projectId: hidden,
          databasePath: brainDatabasePath(stateRoot, hidden),
          reason: 'unreadable',
          detail: expect.stringContaining('EACCES'),
        },
      ]);
    } finally {
      await chmod(hiddenDirectory, 0o700);
    }
  },
);
