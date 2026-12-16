import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { findEnclosingBrainRoot } from '../fs/find-brain-root.ts';
import { initContent } from '../init-brain.ts';
import { acquireServerLock, releaseServerLock } from '../server-lock.ts';
import { skillsLockPath } from '../skill-provenance.ts';
import { brainDirOfLockDir, getLocalDir } from './paths.ts';

afterEach(() => vi.unstubAllEnvs());

function brainFolder() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-folder-paths-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const folder = join(root, 'notes');
  mkdirSync(home);
  mkdirSync(folder);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  return { home, folder };
}

test.each(['stable', 'beta', 'cloud', 'dev'])(
  '%s leaves the content folder clean and other channels find its state and locks',
  (channel) => {
    const { home, folder } = brainFolder();
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    writeFileSync(join(folder, 'hello.md'), 'hello');
    const key = createHash('sha256').update(folder).digest('hex').slice(0, 32);
    const state = join(home, '.openknowledge', 'folders', key);
    const config = join(state, '.openknowledge');
    expect(initContent(folder).created).not.toEqual([]);
    expect(readdirSync(folder)).toEqual(['hello.md']);
    expect(getLocalDir(folder)).toBe(join(config, 'local'));
    expect(brainDirOfLockDir(getLocalDir(folder))).toBe(folder);
    expect(skillsLockPath(folder).startsWith(config)).toBe(true);
    if (process.platform !== 'win32') {
      for (const path of [state, config]) expect(statSync(path).mode & 0o777).toBe(0o700);
    }

    const child = join(folder, 'subfolder');
    mkdirSync(child);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel === 'stable' ? 'beta' : 'stable');
    expect(findEnclosingBrainRoot(child)).toEqual({ rootPath: folder, distance: 1 });
    expect(getLocalDir(folder)).toBe(join(config, 'local'));
    expect(initContent(folder).created).toEqual([]);
  },
);

test('the skills lock for the home directory stays at the home directory', () => {
  const { home } = brainFolder();
  expect(skillsLockPath(home).startsWith(join(home, '.openknowledge', 'folders'))).toBe(false);
});

test('a live server still identifies its notes folder if the folder record is damaged', () => {
  const { folder } = brainFolder();
  initContent(folder);
  const dir = getLocalDir(folder);
  writeFileSync(join(dir, '..', '..', 'folder.json'), '{');
  acquireServerLock(dir, { port: 3000, worktreeRoot: folder });
  try {
    expect(brainDirOfLockDir(dir)).toBe(folder);
  } finally {
    releaseServerLock(dir);
  }
});
