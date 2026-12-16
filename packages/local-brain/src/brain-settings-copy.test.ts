import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { brainLockDir, brainSettingsCopyPath } from '@inkeep/openknowledge-core/brain-discovery';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { BrainSettingsCopy } from './brain-settings-copy.ts';

const hidden = vi.hoisted(() => ({
  file: undefined as string | undefined,
  noHardLinks: false,
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((path: Parameters<typeof fs.lstatSync>[0], options?: object) =>
    String(path) === hidden.file && options !== undefined
      ? undefined
      : fs.lstatSync(path, options)) as typeof fs.lstatSync;
  return {
    ...fs,
    existsSync: (path: Parameters<typeof fs.existsSync>[0]) =>
      String(path) === hidden.file ? false : fs.existsSync(path),
    lstatSync,
    linkSync: (...args: Parameters<typeof fs.linkSync>) => {
      if (hidden.noHardLinks)
        throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
      fs.linkSync(...args);
    },
  };
});

const SAVED = 'brain:\n  name: Saved\n';
const OUTSIDE = 'brain:\n  name: Outside\n';

let root: string;
let folder: string;
const file = (): string => join(folder, '.openknowledge', 'config.yml');
const readOrMissing = (path: string): Promise<string> =>
  readFile(path, 'utf8').catch(() => 'missing');

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-brain-settings-copy-')));
  folder = join(root, 'notes');
  hidden.file = undefined;
  hidden.noHardLinks = false;
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await mkdir(brainLockDir(folder), { recursive: true });
  await writeFile(join(root, 'outside.yml'), OUTSIDE);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('restoring the settings file from its saved copy', () => {
  test('writes the saved copy when the file is missing', async () => {
    await writeFile(brainSettingsCopyPath(folder), SAVED);
    expect(new BrainSettingsCopy(folder).restoreIfMissing()).toBe(true);
    expect(await readFile(file(), 'utf8')).toBe(SAVED);
  });

  test('never replaces a file that appears after the check for it', async () => {
    await writeFile(brainSettingsCopyPath(folder), SAVED);
    await writeFile(file(), 'brain:\n  name: Fresh\n');
    hidden.file = file();

    new BrainSettingsCopy(folder).restoreIfMissing();
    expect(await readFile(file(), 'utf8')).toBe('brain:\n  name: Fresh\n');
  });

  test('writes the saved copy on a drive that refuses hard links', async () => {
    await writeFile(brainSettingsCopyPath(folder), SAVED);
    hidden.noHardLinks = true;

    expect(new BrainSettingsCopy(folder).restoreIfMissing()).toBe(true);
    expect(await readFile(file(), 'utf8')).toBe(SAVED);
  });

  test('does not follow a saved copy that is a symlink', async () => {
    await symlink(join(root, 'outside.yml'), brainSettingsCopyPath(folder));

    expect(new BrainSettingsCopy(folder).restoreIfMissing()).toBe(false);
    expect(await readOrMissing(file())).toBe('missing');
  });
});

describe('refreshing the saved copy', () => {
  test('does not copy a settings file that is a symlink', async () => {
    await symlink(join(root, 'outside.yml'), file());

    new BrainSettingsCopy(folder).refresh();
    expect(await readOrMissing(brainSettingsCopyPath(folder))).toBe('missing');
  });

  test('does not copy through a settings directory that is a symlink', async () => {
    const elsewhere = join(root, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, 'config.yml'), OUTSIDE);
    await rm(join(folder, '.openknowledge'), { recursive: true });
    await symlink(elsewhere, join(folder, '.openknowledge'));

    expect(() => new BrainSettingsCopy(folder).refresh()).not.toThrow();
    expect(await readOrMissing(join(elsewhere, 'local', 'brain-settings.yml'))).toBe('missing');
  });
});

describe('on the Cloud product, whose brain state lives outside the folder', () => {
  beforeEach(async () => {
    const home = join(root, 'home');
    await mkdir(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  });

  test("the copy follows the folder's settings file and a switch writes it back there", async () => {
    expect(dirname(brainSettingsCopyPath(folder)).startsWith(folder)).toBe(false);
    await writeFile(file(), SAVED);

    const copy = new BrainSettingsCopy(folder);
    copy.refresh();
    expect(await readFile(brainSettingsCopyPath(folder), 'utf8')).toBe(SAVED);

    await rm(file());
    expect(copy.restoreIfMissing()).toBe(true);
    expect(await readFile(file(), 'utf8')).toBe(SAVED);
  });
});
