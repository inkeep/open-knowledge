import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  cleanupBuilderFixtures,
  runBuilder,
} from '../support/electron-builder-wrapper.test-helper';

const projectCliResources = [{ from: '../cli/project', to: 'cli/project', filter: ['**/*.mjs'] }];
const archKeyedDriver = {
  from: `build/sqlite-driver-staging/\${arch}/node_modules`,
  to: 'cli/node_modules',
  filter: ['**/*'],
};

beforeEach(() => {
  vi.stubEnv('BUILD_VERSION', undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupBuilderFixtures();
});

test.each([
  ['stable', '--mac', 'openknowledge'],
  ['stable', '--dir', 'openknowledge'],
  ['beta', '--mac', 'openknowledge-beta'],
  ['legacy-beta', '--mac', 'openknowledge'],
] as const)(
  'a %s %s build bundles the project CLI, its launcher and the SQLite driver it reads local brains with',
  async (variant, target, command) => {
    const args = [target, '--publish', 'never'];
    const { fixture, result } = await runBuilder(args, 0, false, 'darwin', variant);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(fixture, 'project-cli.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(fixture, 'sqlite-driver.json'), 'utf8'))).toEqual(args);
    const generated = parseYaml(
      readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'),
    );
    expect(generated.extraResources).toEqual(expect.arrayContaining(projectCliResources));
    expect(generated.extraResources).toContainEqual(archKeyedDriver);
    expect(generated.extraResources).not.toContainEqual(
      expect.objectContaining({ to: 'cli/release.json' }),
    );
    expect(generated.mac.extraResources).toContainEqual({
      from: 'resources/cli/bin/openknowledge.sh',
      to: `cli/bin/${command}.sh`,
    });
  },
);

test('a Stable Linux build bundles the project CLI and the SQLite driver staged for its arch', async () => {
  const { fixture, result } = await runBuilder(
    ['--linux', 'deb:x64', '--publish', 'never'],
    0,
    false,
    'linux',
    'stable',
  );
  expect(result.status, result.stderr).toBe(0);
  expect(existsSync(join(fixture, 'project-cli.json'))).toBe(true);
  expect(JSON.parse(readFileSync(join(fixture, 'sqlite-driver.json'), 'utf8'))).toEqual([
    '--linux',
    'deb:x64',
    '--publish',
    'never',
  ]);
  const generated = parseYaml(
    readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'),
  );
  expect(generated.extraResources).toEqual(expect.arrayContaining(projectCliResources));
  expect(generated.extraResources).toContainEqual(archKeyedDriver);
});

test.each([
  ['stable', 'openknowledge'],
  ['beta', 'openknowledge-beta'],
] as const)(
  'a %s Windows build bundles the project CLI behind its %s.cmd command, with the SQLite driver staged per arch',
  async (variant, command) => {
    const args = ['--win', '--publish', 'never'];
    const { fixture, result } = await runBuilder(args, 0, false, 'win32', variant);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(fixture, 'project-cli.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(fixture, 'sqlite-driver.json'), 'utf8'))).toEqual(args);
    const generated = parseYaml(
      readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'),
    );
    expect(generated.extraResources).toEqual(expect.arrayContaining(projectCliResources));
    expect(generated.extraResources).toContainEqual(archKeyedDriver);
    expect(generated.extraResources).not.toContainEqual(
      expect.objectContaining({ to: 'cli/release.json' }),
    );
    expect(generated.win.extraResources).toContainEqual({
      from: 'resources/cli/bin/ok.cmd',
      to: `cli/bin/${command}.cmd`,
    });
  },
);

test.each([
  ['stable', '--mac', 'darwin'],
  ['beta', '--mac', 'darwin'],
  ['legacy-beta', '--mac', 'darwin'],
  ['stable', '--win', 'win32'],
  ['beta', '--win', 'win32'],
  ['stable', '--linux', 'linux'],
] as const)(
  'a released %s %s build carries its version in cli/release.json',
  async (variant, target, platform) => {
    vi.stubEnv('BUILD_VERSION', '0.89.20');
    const { fixture, result } = await runBuilder(
      [target, '--publish', 'never'],
      0,
      false,
      platform,
      variant,
    );
    expect(result.status, result.stderr).toBe(0);
    const generated = parseYaml(
      readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'),
    );
    const stamp = (generated.extraResources as { from: string; to: string }[]).find(
      (resource) => resource.to === 'cli/release.json',
    );
    expect(stamp).toBeDefined();
    const from = stamp?.from ?? '';
    expect(JSON.parse(readFileSync(isAbsolute(from) ? from : join(fixture, from), 'utf8'))).toEqual(
      { version: '0.89.20' },
    );
  },
);
