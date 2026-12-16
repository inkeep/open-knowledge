import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { LocalImportProgressListener } from './import.ts';
import { identifyRoot } from './inventory.ts';
import { importMappingPath } from './mapping.ts';
import { type OpenLocalBrain, openLocalBrain } from './open.ts';
import { brainDatabasePath } from './state-root.ts';

const publication = vi.hoisted(() => ({ refused: false }));
const removal = vi.hoisted(() => ({ refused: new Set<string>() }));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...actual,
    tracedRm: async (path: string, options?: Parameters<typeof actual.tracedRm>[1]) => {
      if (removal.refused.has(path))
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${path}'`), {
          code: 'EBUSY',
        });
      return actual.tracedRm(path, options);
    },
  };
});

vi.mock('./locator.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./locator.ts')>();
  return {
    ...actual,
    publishBrainLocator: async (...args: Parameters<typeof actual.publishBrainLocator>) => {
      if (publication.refused)
        throw Object.assign(new Error('Operation not permitted (os error 1)'), { code: 'EPERM' });
      return actual.publishBrainLocator(...args);
    },
  };
});

let sandbox: string;
let folder: string;
let stateRoot: string;
const opened: OpenLocalBrain[] = [];

beforeEach(async () => {
  sandbox = await realpath(await mkdtemp(join(tmpdir(), 'ok-identity-change-')));
  await writeFile(join(sandbox, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(sandbox, 'notes');
  stateRoot = join(sandbox, 'state');
  await mkdir(folder);
  for (let index = 0; index < 5; index++)
    await writeFile(join(folder, `note-${index}.md`), `# Note ${index}\n`);
});

afterEach(async () => {
  publication.refused = false;
  removal.refused.clear();
  for (const brain of opened.splice(0)) brain.close();
  await rm(sandbox, { recursive: true, force: true });
});

function openOptions(onImportProgress?: LocalImportProgressListener) {
  return {
    projectDir: folder,
    folder,
    stateRoot,
    converge: { projectDir: folder },
    ...(onImportProgress === undefined ? {} : { onImportProgress }),
  };
}

async function open(): Promise<OpenLocalBrain> {
  const brain = await openLocalBrain(openOptions());
  opened.push(brain);
  return brain;
}

async function firstOpenFailingAtActivation(): Promise<void> {
  publication.refused = true;
  try {
    await expect(openLocalBrain(openOptions())).rejects.toThrow(
      'Operation not permitted (os error 1)',
    );
  } finally {
    publication.refused = false;
  }
}

async function firstOpenFailingAtCapture(): Promise<void> {
  await expect(
    openLocalBrain(
      openOptions((progress) => {
        if (progress.phase === 'importing' && progress.done === 2)
          throw new Error('stopped while reading the folder');
      }),
    ),
  ).rejects.toThrow('stopped while reading the folder');
}

async function remount(): Promise<void> {
  const before = await identifyRoot(folder);
  const away = join(sandbox, 'unmounted');
  await rename(folder, away);
  await cp(away, folder, { recursive: true });
  await rm(away, { recursive: true });
  expect((await identifyRoot(folder)).inode).not.toBe(before.inode);
}

async function brainDatabases(): Promise<string[]> {
  const names = await readdir(join(stateRoot, 'brains')).catch(() => []);
  return names.filter((name) => existsSync(brainDatabasePath(stateRoot, name)));
}

async function importMappings(): Promise<string[]> {
  return (await readdir(join(stateRoot, 'imports'))).filter((name) => name.endsWith('.json'));
}

test('first opens that fail at activation leave one unfinished copy across remounts, and the open that succeeds lists no earlier brain', async () => {
  await firstOpenFailingAtActivation();
  await remount();
  await firstOpenFailingAtActivation();
  await remount();
  await firstOpenFailingAtActivation();
  expect(await brainDatabases()).toHaveLength(1);
  expect(await importMappings()).toHaveLength(1);

  await remount();
  const brain = await open();

  expect(await brainDatabases()).toEqual([brain.projectId]);
  expect(await importMappings()).toEqual([
    basename(importMappingPath(stateRoot, await identifyRoot(folder))),
  ]);
  expect(brain.earlierBrainDatabases).toBeUndefined();
  expect((await brain.db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'active' },
  ]);
});

test('a first open that fails while reading the folder leaves no copy behind once the folder is remounted and opened', async () => {
  await firstOpenFailingAtCapture();
  const abandoned = await brainDatabases();
  expect(abandoned).toHaveLength(1);
  await remount();

  const brain = await open();

  expect(await brainDatabases()).toEqual([brain.projectId]);
  expect(brain.projectId).not.toBe(abandoned[0]);
  expect(brain.earlierBrainDatabases).toBeUndefined();
  expect(
    (
      await brain.db.query<{ count: number }>(
        'SELECT count(*) AS count FROM docs WHERE deleted_at IS NULL',
      )
    ).rows[0]?.count,
  ).toBe(5);
});

test('an unfinished first import that cannot be removed after a remount is kept and not listed as an earlier brain', async () => {
  await firstOpenFailingAtActivation();
  const [abandoned] = await brainDatabases();
  await remount();
  removal.refused.add(dirname(brainDatabasePath(stateRoot, abandoned)));

  const brain = await open();

  expect((await brainDatabases()).sort()).toEqual([abandoned, brain.projectId].sort());
  expect(brain.earlierBrainDatabases).toBeUndefined();
});

test('an unfinished first import whose old mapping cannot be removed after a remount keeps its database, and a later first open removes it', async () => {
  await firstOpenFailingAtActivation();
  const [abandoned] = await brainDatabases();
  const oldMapping = importMappingPath(stateRoot, await identifyRoot(folder));
  await remount();
  removal.refused.add(oldMapping);
  await firstOpenFailingAtActivation();
  expect(await brainDatabases()).toContain(abandoned);
  removal.refused.clear();

  const brain = await open();

  expect(await brainDatabases()).toEqual([brain.projectId]);
  expect(existsSync(oldMapping)).toBe(false);
});

test('a first open that fails at activation resumes as the same brain when the folder identity is unchanged', async () => {
  await firstOpenFailingAtActivation();
  const [resumable] = await brainDatabases();

  const brain = await open();

  expect(brain.projectId).toBe(resumable);
  expect(await brainDatabases()).toEqual([resumable]);
  expect((await brain.db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'active' },
  ]);
});

test('an activated brain whose folder lost its OpenKnowledge folder and changed identity is kept and listed as an earlier brain', async () => {
  const first = await open();
  opened.splice(opened.indexOf(first), 1);
  first.close();
  await rm(join(brainStateRoot(folder), '.openknowledge'), { recursive: true });
  await remount();

  const second = await open();

  expect(second.projectId).not.toBe(first.projectId);
  expect((await brainDatabases()).sort()).toEqual([first.projectId, second.projectId].sort());
  expect(second.earlierBrainDatabases).toEqual([brainDatabasePath(stateRoot, first.projectId)]);
});
