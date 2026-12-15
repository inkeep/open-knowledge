import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireServerLock, releaseServerLock } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { backfillLocalBrainMetadata, discoverLocalBrains } from './discovery.ts';
import { type OpenLocalBrain, openLocalBrain } from './open.ts';
import { moveLocalBrainsFolder } from './store-folder.ts';

let base: string;
let stateRoot: string;
let folder: string;
const opened: OpenLocalBrain[] = [];
const locks: string[] = [];

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-store-folder-')));
  stateRoot = join(base, 'state');
  folder = join(base, 'wiki');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'note.md'), '# wiki\n');
});

afterEach(async () => {
  for (const lockDir of locks.splice(0)) releaseServerLock(lockDir);
  for (const brain of opened.splice(0)) brain.close();
  await rm(base, { recursive: true, force: true });
});

async function open(): Promise<OpenLocalBrain> {
  const brain = await openLocalBrain({ projectDir: folder, folder, stateRoot });
  opened.push(brain);
  return brain;
}

function close(brain: OpenLocalBrain): void {
  brain.close();
  opened.splice(opened.indexOf(brain), 1);
}

async function storedUnderProjects(): Promise<string> {
  const brain = await open();
  close(brain);
  await rename(join(stateRoot, 'brains'), join(stateRoot, 'projects'));
  return brain.projectId;
}

test('moves a projects store an earlier version wrote to brains, and its brains open and list from there', async () => {
  const brainId = await storedUnderProjects();

  expect(await moveLocalBrainsFolder(stateRoot)).toEqual({
    outcome: 'moved',
    from: join(stateRoot, 'projects'),
    to: join(stateRoot, 'brains'),
  });

  expect((await lstat(join(stateRoot, 'brains'))).isDirectory()).toBe(true);
  const reopened = await open();
  expect(reopened.projectId).toBe(brainId);
  expect(reopened.db.file).toBe(join(stateRoot, 'brains', brainId, 'project.sqlite'));
  expect((await reopened.db.query('SELECT name FROM docs')).rows).toEqual([{ name: 'note.md' }]);
  await backfillLocalBrainMetadata({ stateRoot });
  expect(discoverLocalBrains({ stateRoot })).toEqual([
    expect.objectContaining({ kind: 'imported', projectId: brainId }),
  ]);
});

test('leaves projects as a link to brains, so an earlier version that looks only there reaches the same databases', async () => {
  const brainId = await storedUnderProjects();
  await moveLocalBrainsFolder(stateRoot);

  expect((await lstat(join(stateRoot, 'projects'))).isSymbolicLink()).toBe(true);
  expect(await realpath(join(stateRoot, 'projects', brainId, 'project.sqlite'))).toBe(
    join(stateRoot, 'brains', brainId, 'project.sqlite'),
  );
  await mkdir(join(stateRoot, 'projects', 'written-by-an-earlier-version'));
  expect(await readdir(join(stateRoot, 'brains'))).toContain('written-by-an-earlier-version');
  expect(await moveLocalBrainsFolder(stateRoot)).toEqual({ outcome: 'not-needed' });
});

test('leaves the projects store in place while a brain from it is open, and moves it once that brain closes', async () => {
  await storedUnderProjects();
  const brain = await open();

  expect(await moveLocalBrainsFolder(stateRoot)).toEqual({
    outcome: 'brain-open',
    heldBy: folder,
  });
  expect(await readdir(stateRoot)).toContain('projects');
  expect(await readdir(stateRoot)).not.toContain('brains');
  expect((await brain.db.query('SELECT name FROM docs')).rows).toEqual([{ name: 'note.md' }]);

  close(brain);
  expect(await moveLocalBrainsFolder(stateRoot)).toMatchObject({ outcome: 'moved' });
});

test('leaves the projects store in place while a named brain in it is served', async () => {
  const named = join(stateRoot, 'projects', 'scratch');
  await mkdir(named, { recursive: true });
  acquireServerLock(named, { port: 0, worktreeRoot: named });
  locks.push(named);

  expect(await moveLocalBrainsFolder(stateRoot)).toEqual({
    outcome: 'brain-open',
    heldBy: named,
  });
  expect(await readdir(stateRoot)).toEqual(['projects']);
});

test('leaves the projects store in place while a named brain in it is starting and has not written its server lock yet', async () => {
  const named = join(stateRoot, 'projects', 'scratch');
  await mkdir(named, { recursive: true });
  await writeFile(join(named, 'server.lock'), '');

  expect(await moveLocalBrainsFolder(stateRoot)).toEqual({
    outcome: 'brain-open',
    heldBy: named,
  });
  expect(await readdir(stateRoot)).toEqual(['projects']);
});

test('changes nothing when brains is already the store, even with a projects folder beside it', async () => {
  const brain = await open();
  close(brain);
  await mkdir(join(stateRoot, 'projects', 'stray'), { recursive: true });

  expect(await moveLocalBrainsFolder(stateRoot)).toEqual({ outcome: 'not-needed' });
  expect(await readdir(join(stateRoot, 'brains'))).toContain(brain.projectId);
  expect(await readdir(join(stateRoot, 'projects'))).toEqual(['stray']);
});

test('creates no store folder where there is none', async () => {
  await mkdir(stateRoot, { recursive: true });

  expect(await moveLocalBrainsFolder(stateRoot)).toEqual({ outcome: 'not-needed' });
  expect(await readdir(stateRoot)).toEqual([]);
});
