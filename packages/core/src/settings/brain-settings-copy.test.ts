import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { brainSettingsCopyPath, hasBrainSettingsCopy } from './brain-settings-copy.ts';

let root: string;
let folder: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-has-settings-copy-')));
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  folder = join(root, 'notes');
  await mkdir(folder);
  await writeFile(join(root, 'outside.yml'), 'brain:\n  name: Outside\n');
});

afterEach(() => {
  vi.unstubAllEnvs();
  return rm(root, { recursive: true, force: true });
});

test('a saved copy that is a regular file marks the folder as a brain', async () => {
  await mkdir(dirname(brainSettingsCopyPath(folder)), { recursive: true });
  await writeFile(brainSettingsCopyPath(folder), 'brain:\n  name: Saved\n');
  expect(hasBrainSettingsCopy(folder)).toBe(true);
});

test('a saved copy that is a symlink does not mark the folder as a brain', async () => {
  await mkdir(dirname(brainSettingsCopyPath(folder)), { recursive: true });
  await symlink(join(root, 'outside.yml'), brainSettingsCopyPath(folder));
  expect(hasBrainSettingsCopy(folder)).toBe(false);
});

test('a saved copy reached through a symlinked settings directory does not mark the folder as a brain', async () => {
  const elsewhere = join(root, 'elsewhere');
  await mkdir(join(elsewhere, 'local'), { recursive: true });
  await writeFile(join(elsewhere, 'local', 'brain-settings.yml'), 'brain:\n  name: Outside\n');
  const settingsDir = dirname(dirname(brainSettingsCopyPath(folder)));
  await mkdir(dirname(settingsDir), { recursive: true });
  await symlink(elsewhere, settingsDir);
  expect(hasBrainSettingsCopy(folder)).toBe(false);
});
