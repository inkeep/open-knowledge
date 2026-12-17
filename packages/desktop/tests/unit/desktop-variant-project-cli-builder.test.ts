import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { capturedTails, spawnSyncBounded } from '../support/bounded-sync-spawn.test-helper';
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

afterEach(async () => {
  await cleanupBuilderFixtures();
});

test.for([
  ['oss', 'linux', 'linux'],
  ['oss', 'mac', 'darwin'],
  ['oss', 'win', 'win32'],
  ['stable', 'linux', 'linux'],
  ['stable', 'mac', 'darwin'],
  ['stable', 'win', 'win32'],
] as const)(
  '%s %s keeps the build manifest in app.asar and stages identical resource bytes',
  async ([variant, platform, host], { task }) => {
    const deadline = performance.now() + task.timeout;
    const { fixture, result } = await runBuilder(
      ['--dir', '--publish', 'never'],
      0,
      false,
      host,
      variant,
      {},
      true,
      [],
      'script',
      { buildVersion: variant === 'stable' ? '0.89.20' : '' },
    );
    expect(result.status, result.stderr).toBe(0);
    const selection = spawnSyncBounded(
      process.execPath,
      [fileURLToPath(new URL('./desktop-build-files.test-helper.mjs', import.meta.url)), platform],
      { cwd: fixture, env: {}, timeoutMs: Math.floor(deadline - performance.now()) },
    );
    expect(selection.status, capturedTails(selection)).toBe(0);
    const staged = join('.variant-build', 'desktop-build.json');
    expect(JSON.parse(selection.stdout)).toEqual({
      filesOnly: [true, true],
      filesWithExclusions: [true, true],
      manifestSources: [staged],
      overlapsManifest: false,
    });
    expect(readFileSync(join(fixture, staged))).toEqual(
      readFileSync(join(fixture, 'out/main/desktop-build.json')),
    );
  },
);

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
    expect(existsSync(join(fixture, 'project-cli.json'))).toBe(false);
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
  expect(existsSync(join(fixture, 'project-cli.json'))).toBe(false);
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
    expect(existsSync(join(fixture, 'project-cli.json'))).toBe(false);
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
    const { fixture, result } = await runBuilder(
      [target, '--publish', 'never'],
      0,
      false,
      platform,
      variant,
      {},
      true,
      [],
      'script',
      { buildVersion: '0.89.20' },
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

test.each(['beta', 'legacy-beta'])(
  'unstamped %s uses the compiled version on the menu and server helper too',
  async (variant) => {
    const { fixture, result } = await runBuilder(
      ['--mac', '--publish', 'never'],
      0,
      false,
      'darwin',
      variant,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(fixture, 'menubar.json'), 'utf8')).version).toBe(
      '0.0.0-beta.0',
    );
    expect(
      readFileSync(join(fixture, '.variant-build/helper-Info.plist'), 'utf8').match(
        /<string>0\.0\.0-beta\.0<\/string>/g,
      ),
    ).toHaveLength(2);
  },
);

test.each(['cli/dist/cli.mjs', 'cli/project/openknowledge.mjs'])(
  'refuses missing %s before native staging',
  async (file) => {
    const { fixture, result } = await runBuilder(
      ['--dir', '--publish', 'never'],
      0,
      false,
      'linux',
      'stable',
      {},
      true,
      [],
      'script',
      { omit: file },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(file);
    expect(existsSync(join(fixture, 'prepare-sqlite.json'))).toBe(false);
  },
);
test.each([
  { updates: 'self-managed' },
  { buildId: 'c'.repeat(64) },
  { rawVariant: 'legacy-beta' },
  { purpose: 'isolated-qa' },
  { slot: 'beta' },
])('refuses stale desktop-build.json %j before packaging', async (change) => {
  const { fixture, result } = await runBuilder(
    ['--dir', '--publish', 'never'],
    0,
    false,
    'linux',
    'stable',
    {},
    true,
    [],
    'script',
    { manifestChanges: change },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('desktop-build.json');
  expect(existsSync(join(fixture, 'invocation.json'))).toBe(false);
});

test('the OSS packager never hands the vendor search-chain wrappers to electron-builder', async () => {
  const { fixture, result } = await runBuilder(
    ['--mac', '--publish', 'never'],
    0,
    false,
    'darwin',
    'oss',
    {},
    false,
  );
  expect(result.status, result.stderr).toBe(0);
  const config = parseYaml(
    readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'),
  );
  expect(config.publish).toBeNull();
  for (const [platform, dest, exe, entry] of [
    ['mac', 'ok.sh', 'OpenKnowledge-OSS', 'dist/cli.mjs'],
    ['mac', 'openknowledge-oss.sh', 'OpenKnowledge-OSS', 'project/openknowledge.mjs'],
    ['linux', 'ok.sh', 'openknowledge-oss', 'dist/cli.mjs'],
    ['win', 'openknowledge-oss.cmd', 'OpenKnowledge-OSS.exe', 'dist/cli.mjs'],
    ['win', 'openknowledge-oss.ps1', 'OpenKnowledge-OSS.exe', 'dist/cli.mjs'],
  ] as const) {
    const file = config[platform].extraResources.find(
      (r: { to: string }) => r.to === 'cli/bin/' + dest,
    );
    expect(file.from).toContain('bin/oss');
    const wrapper = readFileSync(join(fixture, file.from), 'utf8').replaceAll('\\', '/');
    expect(wrapper).toContain(exe);
    expect(wrapper).toContain(entry);
    expect(wrapper).not.toMatch(
      /OpenKnowledge(?!-OSS)|openknowledge-(?:beta|cloud)|APP_BUNDLE_DIR/,
    );
  }
});

test('a QA Beta build cannot sign, publish or acquire release metadata', async () => {
  const run = (args: string[]) =>
    runBuilder(args, 0, false, 'darwin', 'beta', {}, false, [], 'script', {
      purpose: 'isolated-qa',
    });
  const { fixture, result } = await run(['--mac', '--dir', '--publish', 'never']);
  expect(result.status, result.stderr).toBe(0);
  const config = parseYaml(
    readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'),
  );
  expect(config).toMatchObject({
    productName: 'OpenKnowledge Beta',
    publish: null,
    mac: { identity: null, notarize: false },
    dmg: { sign: false },
  });
  expect(config.mac.provisioningProfile).toBeUndefined();
  for (const args of [
    ['--mac', '--publish', 'always'],
    ['--mac', '--publish', 'never', '-c.mac.identity=Signer'],
  ]) {
    const denied = await run(args);
    expect(denied.result.status).toBe(1);
    expect(denied.result.stderr).toContain('--publish never');
    expect(existsSync(join(denied.fixture, 'invocation.json'))).toBe(false);
  }
});
