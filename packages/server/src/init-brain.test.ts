import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findEnclosingBrainRoot } from './fs/find-brain-root.ts';
import { initContent } from './init-brain.ts';

describe('initContent', () => {
  let root: string;
  let folder: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-content-init-')));
    folder = join(root, 'notes');
    mkdirSync(folder);
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('initializes on each machine without syncing machine state back to the other', () => {
    const first = join(root, 'first');
    const second = join(root, 'second');
    writeFileSync(join(folder, 'notes.md'), '# Notes');
    for (const [home, known] of [
      [first, false],
      [second, false],
      [first, true],
    ] as const) {
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      expect(findEnclosingBrainRoot(folder) !== null).toBe(known);
      const result = initContent(folder);
      expect(result.created).toEqual(known ? [] : ['.openknowledge/']);
      expect(findEnclosingBrainRoot(folder)?.rootPath).toBe(folder);
      expect(readdirSync(folder)).toEqual(['notes.md']);
    }
  });

  it('discovers an initialized managed brain without treating home as a brain', () => {
    const managed = join(root, '.openknowledge-beta', 'brains', 'notes');
    mkdirSync(managed, { recursive: true });
    expect(findEnclosingBrainRoot(managed)).toBeNull();
    initContent(managed);
    expect(findEnclosingBrainRoot(managed)?.rootPath).toBe(managed);
    expect(findEnclosingBrainRoot(root)).toBeNull();
  });

  it('shares one identity across aliases of the same folder', () => {
    const alias = join(root, 'alias');
    symlinkSync(folder, alias, 'junction');
    initContent(alias);
    expect(brainStateRoot(alias)).toBe(brainStateRoot(folder));
    expect(initContent(folder).created).toEqual([]);
    expect(readdirSync(folder)).toEqual([]);
  });

  it('leaves pre-existing settings and ignore rules byte-for-byte intact', () => {
    const config = join(folder, '.openknowledge');
    mkdirSync(config);
    writeFileSync(join(config, 'config.yml'), '# my settings\r\n');
    writeFileSync(join(config, '.gitignore'), 'cache/\n');
    initContent(folder);
    initContent(folder);
    expect(readFileSync(join(config, 'config.yml'), 'utf8')).toBe('# my settings\r\n');
    expect(readFileSync(join(config, '.gitignore'), 'utf8')).toBe('cache/\n');
    expect(readdirSync(config).sort()).toEqual(['.gitignore', 'config.yml']);
  });

  it.each(['.gitignore', 'config.yml'])('never follows a planted %s symlink', (name) => {
    const config = join(folder, '.openknowledge');
    mkdirSync(config);
    const target = join(root, 'outside');
    symlinkSync(target, join(config, name));
    initContent(folder);
    expect(existsSync(target)).toBe(false);
  });

  it('never writes through a symlinked .openknowledge directory in the content folder', () => {
    const target = join(root, 'outside');
    mkdirSync(target);
    symlinkSync(target, join(folder, '.openknowledge'), 'junction');
    initContent(folder);
    expect(readdirSync(target)).toEqual([]);
  });
});
