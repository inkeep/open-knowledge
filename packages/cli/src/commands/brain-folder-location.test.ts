import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initContent, isProjectRoot } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { setUpBrainFolder } from './brain-folder-location.ts';

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-brain-folder-')));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('setting up a folder as a brain', () => {
  test('a fresh folder is ready without adding files to it', async () => {
    const folder = join(root, 'notes');
    mkdirSync(folder);
    expect(await setUpBrainFolder(folder)).toEqual({
      kind: 'ready',
      brainRoot: folder,
      initialized: true,
    });
    expect(isProjectRoot(folder)).toBe(true);
    expect(existsSync(join(folder, '.openknowledge'))).toBe(false);
  });

  test('a folder inside a brain names the brain folder and is not set up', async () => {
    const parent = join(root, 'work');
    const folder = join(parent, 'inner');
    mkdirSync(folder, { recursive: true });
    initContent(parent);
    expect(await setUpBrainFolder(folder)).toEqual({ kind: 'inside-brain', brainRoot: parent });
    expect(existsSync(join(folder, '.openknowledge'))).toBe(false);
  });

  test('the home folder is refused', async () => {
    const home = join(root, 'home');
    mkdirSync(home);
    vi.stubEnv('HOME', home);
    expect(await setUpBrainFolder(home)).toEqual({ kind: 'refused', reason: 'home-directory' });
    expect(existsSync(join(home, '.openknowledge'))).toBe(false);
  });

  test('a folder of keys under the home folder is refused and not set up', async () => {
    const home = join(root, 'home');
    const keys = join(home, '.ssh');
    mkdirSync(keys, { recursive: true });
    vi.stubEnv('HOME', home);
    expect(await setUpBrainFolder(keys)).toEqual({ kind: 'refused', reason: 'settings-folder' });
    expect(existsSync(join(keys, '.openknowledge'))).toBe(false);
  });

  test('a folder that is already a brain root is ready as it is', async () => {
    const folder = join(root, 'notes');
    mkdirSync(folder);
    initContent(folder);
    expect(await setUpBrainFolder(folder)).toEqual({
      kind: 'ready',
      brainRoot: folder,
      initialized: false,
    });
  });

  test('a brain root in the home folder is refused the way start refuses it', async () => {
    const home = join(root, 'home');
    mkdirSync(home);
    initContent(home);
    vi.stubEnv('HOME', home);
    expect(await setUpBrainFolder(home)).toEqual({ kind: 'refused', reason: 'home-directory' });
  });
});
