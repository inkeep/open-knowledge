import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  cleanupBuilderFixtures,
  runBuilder,
} from '../support/electron-builder-wrapper.test-helper';
import {
  activeApplicationIdentifier,
  activeAssociatedDomains,
} from '../support/entitlements-plist.test-helper';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const projectCliResources = [{ from: '../cli/project', to: 'cli/project', filter: ['**/*.mjs'] }];
const cloudLauncher = {
  from: 'resources/cli/bin/openknowledge.sh',
  to: 'cli/bin/openknowledge-cloud.sh',
};
const archKeyedDriver = {
  from: `build/sqlite-driver-staging/\${arch}/node_modules`,
  to: 'cli/node_modules',
  filter: ['**/*'],
};

afterEach(cleanupBuilderFixtures);

const baseRebuild = parseYaml(
  readFileSync(join(desktopRoot, 'electron-builder.yml'), 'utf8'),
).npmRebuild;

test('a Cloud mac build with its profile keeps the signing plist that claims the granted identifiers after the menu bar app is added', async () => {
  const { fixture, result } = await runBuilder(
    ['--mac', '--publish', 'never'],
    0,
    false,
    'darwin',
    'cloud',
    {},
    true,
    ['build/embedded.cloud.provisionprofile'],
  );
  expect(result.status, result.stderr).toBe(0);
  const generated = parseYaml(
    readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'),
  );
  expect(generated.mac.extraFiles).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ from: 'menubar/OpenKnowledge Cloud Menu.app' }),
    ]),
  );
  expect(generated.mac.provisioningProfile).toBe('build/embedded.cloud.provisionprofile');
  const signing = readFileSync(join(fixture, generated.mac.entitlements), 'utf8');

  expect(signing).toMatch(
    /<key>com\.apple\.application-identifier<\/key>\s*<string>6NZGSG335T\.com\.inkeep\.open-knowledge\.cloud<\/string>/,
  );
  expect(signing).toContain('<string>applinks:app.openknowledge.com</string>');
});

test.each([
  ['stable', 'build/embedded.provisionprofile', '6NZGSG335T.com.inkeep.open-knowledge'],
  ['beta', 'build/embedded.beta.provisionprofile', '6NZGSG335T.com.inkeep.open-knowledge.beta'],
] as const)(
  'a %s mac build with its profile hands the builder a signing plist with its application identifier and the Cloud host',
  async (variant, profilePath, applicationIdentifier) => {
    const { fixture, result } = await runBuilder(
      ['--mac', '--publish', 'never'],
      0,
      false,
      'darwin',
      variant,
      {},
      true,
      [profilePath],
    );
    expect(result.status, result.stderr).toBe(0);
    const generated = parseYaml(
      readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'),
    );
    expect(generated.mac.provisioningProfile).toBe(profilePath);
    const signing = readFileSync(join(fixture, generated.mac.entitlements), 'utf8');

    expect(activeApplicationIdentifier(signing)).toBe(applicationIdentifier);
    expect(activeAssociatedDomains(signing)).toEqual(['applinks:app.openknowledge.com']);
  },
);

test.each(['darwin', 'win32', 'linux'] as const)(
  'a Cloud mac build on %s stages the SQLite driver and ships it beside the cli',
  async (platform) => {
    const { fixture, result } = await runBuilder(
      ['--mac', '--publish', 'never'],
      0,
      false,
      platform,
      'cloud',
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(fixture, 'sqlite-driver.json'), 'utf8'))).toEqual([
      '--mac',
      '--publish',
      'never',
    ]);
    expect(existsSync(join(fixture, 'project-cli.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(fixture, 'prepare-sqlite.json'), 'utf8'))).toEqual([
      '--mac',
      '--publish',
      'never',
    ]);
    const entry = join(fixture, 'node_modules/electron-builder/cli.js');
    const args = ['--mac', '--publish', 'never', '--config', '.variant-build/electron-builder.yml'];
    expect(JSON.parse(readFileSync(join(fixture, 'spawn.json'), 'utf8'))).toEqual({
      command: process.execPath,
      args: [entry, ...args],
      shell: false,
      platform,
    });
    expect(JSON.parse(readFileSync(join(fixture, 'invocation.json'), 'utf8'))).toEqual({
      execPath: process.execPath,
      entry,
      args,
      cwd: fixture,
      marker: 'forwarded',
    });
    const generated = parseYaml(
      readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'),
    );
    expect(generated.npmRebuild).toBe(baseRebuild);
    expect(generated.extraResources).toContainEqual(archKeyedDriver);
    expect(generated.extraResources).toEqual(expect.arrayContaining(projectCliResources));
    expect(generated.mac.extraResources).toContainEqual(cloudLauncher);
    expect(generated.mac.icon).toBe('build/okglass.icon');
  },
);

test('a Cloud Linux build stages the glibc-floor SQLite driver beside the cli', async () => {
  const args = ['--linux', 'deb:x64', 'rpm:x64', '--publish', 'never'];
  const { fixture, result } = await runBuilder(args, 0, false, 'linux', 'cloud');
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(readFileSync(join(fixture, 'sqlite-driver.json'), 'utf8'))).toEqual(args);
  const generated = parseYaml(
    readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'),
  );
  expect(generated.npmRebuild).toBe(false);
  expect(generated.linux.icon).toBe('build/linux-icons');
  expect(generated.extraResources).toContainEqual(archKeyedDriver);
  expect(existsSync(join(fixture, 'project-cli.json'))).toBe(false);
  expect(generated.extraResources).toEqual(expect.arrayContaining(projectCliResources));
});

test.each(['darwin', 'win32', 'linux'] as const)(
  'a Cloud Windows build on %s stages the project CLI and an SQLite driver per arch, without the menu-bar app',
  async (platform) => {
    const args = ['--win', '--publish', 'never'];
    const { fixture, result } = await runBuilder(args, 0, false, platform, 'cloud');
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(fixture, 'prepare-sqlite.json'), 'utf8'))).toEqual(args);
    expect(JSON.parse(readFileSync(join(fixture, 'sqlite-driver.json'), 'utf8'))).toEqual(args);
    expect(existsSync(join(fixture, 'project-cli.json'))).toBe(false);
    expect(existsSync(join(fixture, 'menubar.json'))).toBe(false);
    const generated = parseYaml(
      readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'),
    );
    expect(generated.npmRebuild).toBe(baseRebuild);
    expect(generated.extraResources).toContainEqual(archKeyedDriver);
    expect(generated.extraResources).toEqual(expect.arrayContaining(projectCliResources));
    expect(generated.win.extraResources).toContainEqual({
      from: 'resources/cli/bin/ok.cmd',
      to: 'cli/bin/openknowledge-cloud.cmd',
    });
    expect(generated.mac.extraFiles ?? []).not.toContainEqual(
      expect.objectContaining({ to: 'Library/LoginItems/OpenKnowledge Cloud Menu.app' }),
    );
  },
);
