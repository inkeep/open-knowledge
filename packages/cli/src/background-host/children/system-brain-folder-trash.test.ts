import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OsTrashOutcome } from '@inkeep/openknowledge-local-brain';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { systemBrainFolderTrash } from './system-brain-folder-trash.ts';

let root: string;
let trashed: string[];

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'brain-folder-trash-')));
  trashed = [];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function folder(name: string): string {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return path;
}

function identity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  return { device: String(stat.dev), inode: String(stat.ino), birth: String(stat.birthtimeNs) };
}

function trashAnswering(outcome: OsTrashOutcome, homeDir = join(root, 'home')) {
  const trash = systemBrainFolderTrash({
    platform: 'darwin',
    osTrash: async (path) => {
      trashed.push(path);
      return outcome;
    },
    location: { homeDir, isVolumeRoot: () => false, isFilesystemRoot: () => false },
  });
  if (trash === null) throw new Error('macOS has a Trash helper');
  return trash;
}

test('a computer with no Trash helper, such as Windows, has no Trash to offer', () => {
  expect(systemBrainFolderTrash({ platform: 'win32' })).toBeNull();
});

test('a brain folder is handed to the system Trash by its real path', async () => {
  const notes = folder('notes');

  expect(await trashAnswering({ kind: 'moved' })(notes, identity(notes))).toEqual({
    kind: 'moved',
  });
  expect(trashed).toEqual([notes]);
});

test.each([
  ['the home folder', 'home', 'your home folder'],
  [
    'a settings folder',
    'home/.config/notes',
    'a folder of settings or keys for your computer or its apps',
  ],
])('%s is never offered to the Trash', async (_place, name, kind) => {
  const unsafe = folder(name);

  expect(await trashAnswering({ kind: 'moved' })(unsafe, identity(unsafe))).toEqual({
    kind: 'refused',
    trash: 'permission-denied',
    detail: `This folder is ${kind}, so OpenKnowledge did not move it to the Trash. Delete the brain and keep its folder instead, and remove any files you no longer want yourself.`,
  });
  expect(trashed).toEqual([]);
});

test('a folder that is gone is refused as not found without asking the Trash', async () => {
  expect(await trashAnswering({ kind: 'moved' })(join(root, 'gone'), identity(root))).toMatchObject(
    {
      kind: 'refused',
      trash: 'not-found',
    },
  );
  expect(trashed).toEqual([]);
});

test('a Trash helper that is missing or fails is reported as such', async () => {
  const notes = folder('notes');

  expect(await trashAnswering({ kind: 'unavailable' })(notes, identity(notes))).toEqual({
    kind: 'unavailable',
  });
  expect(
    await trashAnswering({
      kind: 'failed',
      helper: '/usr/bin/trash',
      error: new Error('The volume does not support the Trash.'),
    })(notes, identity(notes)),
  ).toEqual({
    kind: 'refused',
    trash: 'system-error',
    detail: 'The volume does not support the Trash.',
  });
});

test.each(['directory', 'symlink'])(
  'a replacement %s is refused before asking the Trash',
  async (replacement) => {
    const notes = folder('notes');
    const verified = identity(notes);
    const moved = join(root, 'moved');
    renameSync(notes, moved);
    if (replacement === 'symlink') symlinkSync(moved, notes, 'junction');
    else mkdirSync(notes);
    expect(await trashAnswering({ kind: 'moved' })(notes, verified)).toMatchObject({
      kind: 'refused',
      trash: 'system-error',
    });
    expect(trashed).toEqual([]);
  },
);

test('reusing the same device and inode does not admit a folder with another birth time', async () => {
  const notes = folder('notes');
  const verified = identity(notes);
  expect(
    await trashAnswering({ kind: 'moved' })(notes, {
      ...verified,
      birth: String(BigInt(verified.birth) + 1n),
    }),
  ).toMatchObject({
    kind: 'refused',
    trash: 'system-error',
  });
  expect(trashed).toEqual([]);
});

test('a timeout leaves the outcome of the move uncertain', async () => {
  const notes = folder('notes');
  expect(
    await trashAnswering({
      kind: 'timed-out',
      helper: '/usr/bin/trash',
      error: new Error('timeout'),
    })(notes, identity(notes)),
  ).toMatchObject({
    kind: 'refused',
    trash: 'system-error',
    detail: expect.stringContaining('Check the folder and Trash'),
  });
});
