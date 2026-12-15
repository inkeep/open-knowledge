import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { initContent } from '../init-brain.ts';
import { skillsLockPath } from '../skill-provenance.ts';
import { brainDirOfLockDir, getLocalDir } from './paths.ts';

afterEach(() => vi.unstubAllEnvs());

function cloudFolder() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cloud-paths-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const folder = join(root, 'notes');
  mkdirSync(home);
  mkdirSync(folder);
  vi.stubEnv('HOME', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  return { home, folder };
}

test('a Cloud folder lock directory leads back to the folder it serves', () => {
  const { folder } = cloudFolder();
  initContent(folder);
  expect(brainDirOfLockDir(getLocalDir(folder))).toBe(folder);
});

test('the skills lock for a Cloud folder stays out of the folder', () => {
  const { home, folder } = cloudFolder();
  expect(skillsLockPath(folder).startsWith(join(home, '.openknowledge-cloud', 'folders'))).toBe(
    true,
  );
});

test('the skills lock for the home directory stays at the home directory', () => {
  const { home } = cloudFolder();
  expect(skillsLockPath(home).startsWith(join(home, '.openknowledge-cloud'))).toBe(false);
});

test('setting up a Cloud folder reports its state directory as new only the first time', () => {
  const { folder } = cloudFolder();
  expect(initContent(folder).created).not.toEqual([]);
  expect(initContent(folder).created).toEqual([]);
});
