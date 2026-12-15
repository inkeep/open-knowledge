import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { configureTestGitRepository } from '../../../../test-support/configure-git-fixture.test-helper.ts';
import {
  isHomeDir,
  type ResolveBrainRootOptions,
  type ResolveBrainRootResult,
  resolveBrainRoot,
} from './resolve-brain-root.ts';

const execFileAsync = promisify(execFile);

let tmpRoot: string;
let tmpReal: string;
let fakeHome: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(resolve(tmpdir(), 'ok-resolve-brain-root-'));
  tmpReal = realpathSync(tmpRoot);
  fakeHome = resolve(tmpReal, 'home');
  mkdirSync(fakeHome, { recursive: true });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

const writeOkConfig = (dir: string): void => {
  mkdirSync(resolve(dir, '.openknowledge'), { recursive: true });
  writeFileSync(resolve(dir, '.openknowledge/config.yml'), '$schema: x\n');
};

describe('resolveProjectRoot — ancestor walk wins', () => {
  test('returns cwd as projectRoot when .openknowledge/config.yml is at cwd', () => {
    const brain = resolve(fakeHome, 'project');
    mkdirSync(brain, { recursive: true });
    writeOkConfig(brain);

    const result: ResolveBrainRootResult = resolveBrainRoot(brain, {
      homeDir: fakeHome,
    });

    expect(result).toEqual({
      projectRoot: brain,
      ancestorPromoted: false,
    });
  });

  test('promotes to ancestor when .openknowledge/ is one level up', () => {
    const brain = resolve(fakeHome, 'project');
    const sub = resolve(brain, 'sub');
    mkdirSync(sub, { recursive: true });
    writeOkConfig(brain);

    const result = resolveBrainRoot(sub, {
      homeDir: fakeHome,
    });

    expect(result.projectRoot).toBe(brain);
    expect(result.ancestorPromoted).toBe(true);
  });

  test.each([1, 2, 3, 4, 5])('promotes to ancestor at depth %i levels above cwd', (depth) => {
    const segments = Array.from({ length: depth }, (_, i) => `level${i + 1}`);
    const brain = resolve(fakeHome, 'project');
    const sub = resolve(brain, ...segments);
    mkdirSync(sub, { recursive: true });
    writeOkConfig(brain);

    const result = resolveBrainRoot(sub, {
      homeDir: fakeHome,
    });

    expect(result.projectRoot).toBe(brain);
    expect(result.ancestorPromoted).toBe(true);
  });

  test('walk excludes home itself — picking home does not match home/.openknowledge/', () => {
    writeOkConfig(fakeHome);

    const result = resolveBrainRoot(fakeHome, {
      homeDir: fakeHome,
    });

    expect(result.ancestorPromoted).toBe(false);
    expect(result.projectRoot).toBe(fakeHome);
  });

  test('existing brain below a Git root remains the managed ancestor', () => {
    const repo = resolve(fakeHome, 'repo');
    const docs = resolve(repo, 'docs');
    const api = resolve(docs, 'api');
    mkdirSync(api, { recursive: true });
    mkdirSync(resolve(repo, '.git'));
    writeOkConfig(docs);

    const result = resolveBrainRoot(api, {
      homeDir: fakeHome,
    });

    expect(result.projectRoot).toBe(docs);
    expect(result.ancestorPromoted).toBe(true);
  });
});

describe('resolveProjectRoot — fallback (no ancestor, no git)', () => {
  test('returns cwd as projectRoot without promotion', () => {
    const folder = resolve(fakeHome, 'no-git');
    mkdirSync(folder, { recursive: true });

    const result = resolveBrainRoot(folder, {
      homeDir: fakeHome,
    });

    expect(result.projectRoot).toBe(folder);
    expect(result.ancestorPromoted).toBe(false);
  });

  test('cwd that does not yet exist falls back without throwing', () => {
    const ghost = resolve(fakeHome, 'never-created');

    const result = resolveBrainRoot(ghost, {
      homeDir: fakeHome,
    });

    expect(result.projectRoot).toBe(ghost);
    expect(result.ancestorPromoted).toBe(false);
  });
});

describe('resolveProjectRoot — depth bound', () => {
  test('walk stops at ANCESTOR_WALK_DEPTH_LIMIT (default 30) without finding ancestor', () => {
    const segments = Array.from({ length: 31 }, (_, i) => `l${i}`);
    const leaf = resolve(fakeHome, ...segments);
    mkdirSync(leaf, { recursive: true });
    writeOkConfig(resolve(fakeHome, segments[0]));

    const result = resolveBrainRoot(leaf, {
      homeDir: fakeHome,
    });

    expect(result.ancestorPromoted).toBe(false);
  });
});

describe('resolveProjectRoot — symlink canonicalization', () => {
  test('cwd is canonicalized via realpath before walk', () => {
    const brain = resolve(fakeHome, 'project');
    const realSub = resolve(brain, 'sub');
    mkdirSync(realSub, { recursive: true });
    writeOkConfig(brain);

    const result = resolveBrainRoot(realpathSync(realSub), {
      homeDir: fakeHome,
    });

    expect(result.projectRoot).toBe(brain);
    expect(result.ancestorPromoted).toBe(true);
  });
});

describe('resolveProjectRoot — integration with real git', () => {
  test('keeps the selected subfolder inside an existing Git working tree', async () => {
    const repo = resolve(fakeHome, 'realrepo');
    const docs = resolve(repo, 'docs');
    mkdirSync(docs, { recursive: true });
    await execFileAsync('git', ['init', '--initial-branch=main', repo]);
    configureTestGitRepository(repo);

    const opts: ResolveBrainRootOptions = { homeDir: fakeHome };
    const result = resolveBrainRoot(docs, opts);

    expect(result).toEqual({ projectRoot: realpathSync(docs), ancestorPromoted: false });
  });

  test('keeps a folder outside a Git working tree', () => {
    const folder = resolve(fakeHome, 'plain');
    mkdirSync(folder, { recursive: true });

    const result = resolveBrainRoot(folder, { homeDir: fakeHome });

    expect(result.projectRoot).toBe(folder);
  });
});

describe('resolveProjectRoot — fresh symlink spelling', () => {
  test('returns the canonical selected folder', () => {
    const brain = resolve(fakeHome, 'project');
    const linked = resolve(fakeHome, 'linked');
    mkdirSync(brain);
    symlinkSync(brain, linked);

    expect(resolveBrainRoot(linked, { homeDir: fakeHome })).toEqual({
      projectRoot: brain,
      ancestorPromoted: false,
    });
  });
});

describe('isHomeDir', () => {
  test('true for home itself, false for a folder inside it', () => {
    const inside = resolve(fakeHome, 'notes');
    mkdirSync(inside, { recursive: true });

    expect(isHomeDir(fakeHome, fakeHome)).toBe(true);
    expect(isHomeDir(inside, fakeHome)).toBe(false);
  });

  test('a symlinked spelling of home still compares equal', () => {
    const linked = resolve(tmpReal, 'home-link');
    symlinkSync(fakeHome, linked);

    expect(isHomeDir(linked, fakeHome)).toBe(true);
  });
});
