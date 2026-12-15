import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { openLocalBrain } from './open.ts';
import { moveLocalBrainsFolder } from './store-folder.ts';

const race = vi.hoisted(() => ({
  afterRename: undefined as undefined | ((from: string) => Promise<void>),
}));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...actual,
    tracedRename: async (from: string, to: string) => {
      await actual.tracedRename(from, to);
      const afterRename = race.afterRename;
      race.afterRename = undefined;
      await afterRename?.(from);
    },
  };
});

let base: string;
let stateRoot: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-store-folder-race-')));
  stateRoot = join(base, 'state');
});

afterEach(async () => {
  race.afterRename = undefined;
  await rm(base, { recursive: true, force: true });
});

test('reports the store moved without its link when an earlier version makes projects again right after the rename, and later starts leave both alone', async () => {
  const folder = join(base, 'wiki');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'note.md'), '# wiki\n');
  const brain = await openLocalBrain({ projectDir: folder, folder, stateRoot });
  brain.close();
  await rename(join(stateRoot, 'brains'), join(stateRoot, 'projects'));
  race.afterRename = async (from) => {
    await mkdir(join(from, 'imported-by-an-earlier-version'), { recursive: true });
  };

  expect(await moveLocalBrainsFolder(stateRoot)).toEqual({
    outcome: 'moved-without-link',
    from: join(stateRoot, 'projects'),
    to: join(stateRoot, 'brains'),
    error: expect.objectContaining({ code: 'EEXIST' }),
  });

  expect((await lstat(join(stateRoot, 'projects'))).isSymbolicLink()).toBe(false);
  expect(await readdir(join(stateRoot, 'brains'))).toContain(brain.projectId);
  expect(await moveLocalBrainsFolder(stateRoot)).toEqual({ outcome: 'not-needed' });
  expect(await readdir(join(stateRoot, 'projects'))).toEqual(['imported-by-an-earlier-version']);
});
