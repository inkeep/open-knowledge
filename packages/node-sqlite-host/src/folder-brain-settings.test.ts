import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { brainSettingsCopyPath } from '@inkeep/openknowledge-core/brain-discovery';
import type { FolderSyncHold } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { folderBrainSettings } from './folder-brain-settings.ts';

const warned = vi.hoisted(() => [] as unknown[][]);

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    getLogger: () => ({
      warn: (...args: unknown[]) => {
        warned.push(args);
      },
    }),
  };
});

const SETTING = 'content.attachmentFolderPath';
const ON_MAIN = 'content:\n  attachmentFolderPath: ./media\n';
const ON_OTHER = 'content:\n  attachmentFolderPath: ./other-media\n';
const PLANTED = 'content:\n  attachmentFolderPath: ./planted\n';

const OFF_BRANCH: FolderSyncHold = {
  pause: { kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'other' },
  description: 'this folder is on other, not main',
};
const CHECKING_OUT: FolderSyncHold = {
  pause: { kind: 'busy', path: '', lockedBranch: 'main', checkedOutBranch: 'main' },
  description: 'Git is changing files in this folder',
};

let root: string;
let folder: string;
const settingsFile = (): string => join(folder, '.openknowledge', 'config.yml');

beforeEach(async () => {
  warned.length = 0;
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-brain-settings-')));
  folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await mkdir(dirname(brainSettingsCopyPath(folder)), { recursive: true });
  await writeFile(brainSettingsCopyPath(folder), ON_MAIN);
});

afterEach(() => rm(root, { recursive: true, force: true }));

interface FolderState {
  long?: FolderSyncHold;
  short?: FolderSyncHold;
}

function lockedFolder(state: FolderState, afterEntryCheck: () => void = () => undefined) {
  return {
    now: () => state.long,
    settled: async () => {
      const { long } = state;
      afterEntryCheck();
      return long;
    },
    heldNow: () => state.long ?? state.short,
    written: () => undefined,
  };
}

test('a read while Git is checking out a branch comes from the saved copy', async () => {
  await writeFile(settingsFile(), ON_OTHER);
  const service = folderBrainSettings(folder, lockedFolder({ short: CHECKING_OUT }));
  expect(await service.value(SETTING)).toBe('./media');
});

test('a settings change refused when the folder leaves its branch after the entry check leaves the file as it is', async () => {
  await writeFile(settingsFile(), ON_OTHER);
  const state: FolderState = {};
  const service = folderBrainSettings(
    folder,
    lockedFolder(state, () => {
      state.long = OFF_BRANCH;
    }),
  );

  await expect(
    service.change({ set: { [SETTING]: './elsewhere' }, reset: [] }),
  ).rejects.toMatchObject({
    name: 'FolderSyncPausedError',
    pause: OFF_BRANCH.pause,
  });
  expect(await readFile(settingsFile(), 'utf8')).toBe(ON_OTHER);
});

test('a paused read does not follow a saved copy that is a symlink', async () => {
  await writeFile(join(root, 'planted.yml'), PLANTED);
  await rm(brainSettingsCopyPath(folder));
  await symlink(join(root, 'planted.yml'), brainSettingsCopyPath(folder));
  await writeFile(settingsFile(), ON_OTHER);

  const value = await folderBrainSettings(folder, lockedFolder({ long: OFF_BRANCH })).value(
    SETTING,
  );
  expect([value, warned.length]).toEqual(['./{{filename}}.assets', 1]);
});

test('an unreadable saved copy is logged with the file that failed', async () => {
  await writeFile(brainSettingsCopyPath(folder), 'content: [\n');
  await folderBrainSettings(folder, lockedFolder({ long: OFF_BRANCH })).value(SETTING);
  expect(warned).toEqual([
    [
      expect.objectContaining({ file: brainSettingsCopyPath(folder) }),
      expect.stringContaining('cannot be read'),
    ],
  ]);
});
