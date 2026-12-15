import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { parse } from 'yaml';
import { stageSqlitePackage } from './sqlite-package-staging.mjs';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const installed = dirname(
  createRequire(join(desktopRoot, '../sqlite-storage/package.json')).resolve(
    'better-sqlite3/package.json',
  ),
);

function files(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort();
}

function prebuiltEngine(packageRoot: string): string | null {
  const loader = createRequire(join(packageRoot, 'package.json'))('./lib/binding.js') as {
    getPrebuildPath(): string | null;
  };
  return loader.getPrebuildPath();
}

describe('the packaged better-sqlite3 tree loads only the engine the build supplies', () => {
  let root: string;
  let staged: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'ok-sqlite-package-staging-'));
    staged = join(root, 'node_modules', 'better-sqlite3');
    stageSqlitePackage(installed, staged);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('the staged package keeps its manifest and the JavaScript its loader runs', () => {
    const runtime = (packageRoot: string) =>
      files(packageRoot).filter((path) => path === 'package.json' || path.startsWith(`lib${sep}`));
    expect(runtime(installed)).toContain(join('lib', 'binding.js'));
    expect(runtime(staged)).toEqual(runtime(installed));
  });

  test('the staged loader finds no prebuilt engine to load ahead of the supplied binding', () => {
    expect(prebuiltEngine(installed)).not.toBeNull();
    expect(prebuiltEngine(staged)).toBeNull();
  });

  test('both packaged CLI module layouts resolve the staged driver through native ESM resolution', () => {
    const resources = join(root, 'resources');
    const config = parse(readFileSync(join(desktopRoot, 'electron-builder.yml'), 'utf8')) as {
      extraResources: { from: string; to: string }[];
    };
    for (const rule of config.extraResources) {
      if (rule.from === 'build/sqlite-staging/node_modules/better-sqlite3') {
        stageSqlitePackage(installed, join(resources, rule.to));
      }
    }
    for (const directory of [
      join(resources, 'cli', 'dist'),
      join(resources, 'app.asar.unpacked', 'node_modules', '@inkeep', 'openknowledge', 'dist'),
    ]) {
      mkdirSync(directory, { recursive: true });
      const entry = join(directory, 'resolve-driver.mjs');
      writeFileSync(
        entry,
        "import Database from 'better-sqlite3'; if (typeof Database !== 'function') process.exit(1); process.stdout.write(import.meta.resolve('better-sqlite3'));\n",
      );
      const child = spawnSync(process.execPath, [entry], { encoding: 'utf8', timeout: 10_000 });
      expect(child.error, directory).toBeUndefined();
      expect(child.status, `${directory}: ${child.stderr}`).toBe(0);
      expect(
        fileURLToPath(child.stdout).startsWith(`${realpathSync(resources)}${sep}`),
        child.stdout,
      ).toBe(true);
    }
  });

  test('the staged package carries no prebuilt engine for any platform', () => {
    expect(files(installed).filter((path) => path.endsWith('.node'))).not.toEqual([]);
    expect(files(staged).filter((path) => path.endsWith('.node'))).toEqual([]);
  });

  test('restaging over a tree that still holds prebuilt engines leaves none behind', () => {
    const restaged = join(root, 'restaged', 'node_modules', 'better-sqlite3');
    cpSync(join(installed, 'prebuilds'), join(restaged, 'prebuilds'), { recursive: true });
    expect(files(restaged).filter((path) => path.endsWith('.node'))).not.toEqual([]);

    stageSqlitePackage(installed, restaged);

    expect(files(restaged).filter((path) => path.endsWith('.node'))).toEqual([]);
    expect(prebuiltEngine(restaged)).toBeNull();
  });
});
