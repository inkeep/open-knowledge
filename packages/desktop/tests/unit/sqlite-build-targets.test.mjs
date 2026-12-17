import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { parse } from 'yaml';
import { resolveBuilderArgs, sqliteBuildArches } from '../../scripts/sqlite-build-targets.mjs';
import {
  cleanupBuilderFixtures,
  runBuilder,
} from '../support/electron-builder-wrapper.test-helper.ts';

function builderTargets(args, config) {
  const desktop = createRequire(import.meta.url);
  const builder = createRequire(desktop.resolve('electron-builder/package.json'));
  const previous = Error.prepareStackTrace;
  try {
    const { createYargs, configureBuildCommand, normalizeOptions } = builder('./out/builder.js');
    const { computeArchToTargetNamesMap } = builder('app-builder-lib/out/targets/targetFactory.js');
    const { Arch } = builder('builder-util');
    const { targets } = normalizeOptions(configureBuildCommand(createYargs()).parseSync(args));
    return [...targets].flatMap(([platform, raw]) => {
      const packager = { platformSpecificBuildOptions: config[platform.buildConfigurationKey] };
      return [...computeArchToTargetNamesMap(raw, packager, platform)].map(([arch, names]) => ({
        platform: platform.nodeName,
        arch: Arch[arch],
        names,
      }));
    });
  } finally {
    Error.prepareStackTrace = previous;
  }
}

const { scripts } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
);

function installerArgs(alias) {
  const [node, script, ...args] = scripts[alias].split(' ');
  expect([node, script]).toEqual(['node', 'scripts/run-electron-builder.mjs']);
  return args;
}

describe.each([
  ['build:linux', 'linux', ['deb', 'rpm']],
  ['build:win', 'win32', ['nsis']],
])('%s on %s', (alias, platform, names) => {
  afterEach(cleanupBuilderFixtures);
  test.each([
    ['x64', []],
    ['arm64', []],
    ['x64', ['--', '--x64']],
    ['arm64', ['--', '--arm64']],
  ])(
    'packages only the %s host with %j and stages the same SQLite targets',
    async (arch, extra) => {
      const host = { platform, arch };
      const { fixture, result } = await runBuilder(
        [...installerArgs(alias), ...extra],
        0,
        false,
        host,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(readFileSync(join(fixture, 'pnpm.json'), 'utf8'))).toEqual([
        'run',
        'build:desktop',
      ]);
      const { args } = JSON.parse(readFileSync(join(fixture, 'invocation.json'), 'utf8'));
      const config = parse(
        readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'),
      );
      expect(config).toMatchObject({
        appId: 'com.openknowledge.oss',
        productName: 'OpenKnowledge-OSS',
        protocols: [{ schemes: ['openknowledge-oss'] }],
        publish: null,
        mac: { identity: null, notarize: false },
        dmg: { sign: false },
      });
      expect(
        JSON.parse(readFileSync(join(fixture, '.variant-build/desktop-build.json'), 'utf8')),
      ).toMatchObject({
        intent: 'self',
        slot: 'oss',
        embeddedOrigin: null,
        updates: 'self-managed',
      });
      expect(builderTargets(args, config)).toEqual([{ platform, arch, names }]);
      expect(args).toEqual([
        platform === 'linux' ? '--linux' : '--win',
        ...names.map((target) => `${target}:${arch}`),
        '--publish',
        'never',
        '--config',
        '.variant-build/electron-builder.yml',
      ]);
      for (const file of ['prepare-sqlite.json', 'sqlite-driver.json']) {
        const staged = JSON.parse(readFileSync(join(fixture, file), 'utf8'));
        expect(sqliteBuildArches(staged, host)).toEqual([arch]);
        expect(args).toEqual([...staged, '--config', '.variant-build/electron-builder.yml']);
      }
    },
  );
  test.each([
    ['x64', ['--arm64']],
    ['arm64', ['--x64']],
    ['x64', ['--', '--x64', '--arm64']],
    ['arm64', ['--', '--x64', '--arm64']],
  ])('refuses foreign targets on %s with %j before staging', async (arch, extra) => {
    const { fixture, result } = await runBuilder([...installerArgs(alias), ...extra], 0, false, {
      platform,
      arch,
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(
      platform === 'linux' ? 'matching Linux host' : 'both x64 and arm64 native-config',
    );
    expect(existsSync(join(fixture, 'prepare-sqlite.json'))).toBe(false);
    expect(existsSync(join(fixture, 'pnpm.json'))).toBe(false);
  });
  test.each([
    [['--', '--dir'], '--dir'],
    [['--', '--publish', 'always'], '--publish'],
  ])('names the unsupported argument in %j before building', async (extra, rejected) => {
    const { fixture, result } = await runBuilder([...installerArgs(alias), ...extra], 0, false, {
      platform,
      arch: 'x64',
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(`does not accept ${rejected}`);
    expect(result.stderr).not.toContain('CPU');
    expect(existsSync(join(fixture, 'prepare-sqlite.json'))).toBe(false);
    expect(existsSync(join(fixture, 'pnpm.json'))).toBe(false);
  });
  test('only the official installer forwards -c. and --config. overrides to the builder', async () => {
    const { fixture, result } = await runBuilder(
      [
        '--local',
        platform === 'linux' ? '--linux' : '--win',
        '--',
        '-c.compression=store',
        '--config.npmRebuild=false',
      ],
      0,
      false,
      { platform, arch: 'arm64' },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(fixture, 'pnpm.json'), 'utf8'))).toEqual([
      'run',
      'build:desktop:official',
    ]);
    const { args } = JSON.parse(readFileSync(join(fixture, 'invocation.json'), 'utf8'));
    expect(args).toEqual([
      platform === 'linux' ? '--linux' : '--win',
      ...names.map((target) => `${target}:arm64`),
      '--publish',
      'never',
      '-c.compression=store',
      '--config.npmRebuild=false',
      '--config',
      '.variant-build/electron-builder.yml',
    ]);
  });
  test.each([
    '-c.compression=store',
    '--config.npmRebuild=false',
    '-c.mac.identity=Signer',
    '--config.publish=always',
  ])('refuses the local package override %s before staging', async (override) => {
    const { fixture, result } = await runBuilder(
      [...installerArgs(alias), '--', override],
      0,
      false,
      {
        platform,
        arch: 'arm64',
      },
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('may not sign or override the package');
    expect(existsSync(join(fixture, 'pnpm.json'))).toBe(false);
    expect(existsSync(join(fixture, 'prepare-sqlite.json'))).toBe(false);
    expect(existsSync(join(fixture, 'invocation.json'))).toBe(false);
  });
  test('refuses a 32-bit Node.js before building', async () => {
    const { fixture, result } = await runBuilder(installerArgs(alias), 0, false, {
      platform,
      arch: 'ia32',
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('require x64 or arm64 Node.js. Found ia32');
    expect(existsSync(join(fixture, 'prepare-sqlite.json'))).toBe(false);
    expect(existsSync(join(fixture, 'pnpm.json'))).toBe(false);
  });
  test('refuses to build on another operating system before building', async () => {
    const { fixture, result } = await runBuilder(installerArgs(alias), 0, false, {
      platform: platform === 'linux' ? 'win32' : 'darwin',
      arch: 'arm64',
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('installer build on a matching operating system');
    expect(existsSync(join(fixture, 'prepare-sqlite.json'))).toBe(false);
    expect(existsSync(join(fixture, 'pnpm.json'))).toBe(false);
  });
  test('starts build:desktop through a native package manager executable', async () => {
    const host = { platform, arch: 'x64' };
    const { fixture, result } = await runBuilder(
      installerArgs(alias),
      0,
      false,
      host,
      undefined,
      {},
      true,
      [],
      'native',
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(fixture, 'pnpm.json'), 'utf8'))).toEqual([
      'run',
      'build:desktop',
    ]);
  });
  test('names npm_execpath when started outside a package script, before building', async () => {
    const host = { platform, arch: 'x64' };
    const { fixture, result } = await runBuilder(
      installerArgs(alias),
      0,
      false,
      host,
      undefined,
      {},
      true,
      [],
      'unset',
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('--local needs npm_execpath');
    expect(existsSync(join(fixture, 'pnpm.json'))).toBe(false);
    expect(existsSync(join(fixture, 'prepare-sqlite.json'))).toBe(false);
  });
});

test.each([
  ['linux', 'linux'],
  ['win', 'win32'],
  ['mac', 'darwin'],
])('default %s bindings cover the configured installer matrix', (target, platform) => {
  const config = parse(
    readFileSync(new URL('../../electron-builder.yml', import.meta.url), 'utf8'),
  );
  const arches = [...new Set(config[target].target.flatMap((entry) => entry.arch))].sort();
  expect(sqliteBuildArches([`--${target}`], { platform, arch: 'x64' }).sort()).toEqual(arches);
  expect(config.extraResources).toContainEqual({
    from: 'build/sqlite-staging/native',
    to: 'cli/dist/sqlite-native',
    filter: ['**/*'],
  });
});

test.each(['linux', 'win32'])(
  'prepares both configured installer architectures on %s',
  (platform) => {
    const flag = platform === 'linux' ? '--linux' : '--win';
    expect(sqliteBuildArches([flag], { platform, arch: 'x64' })).toEqual(['x64', 'arm64']);
  },
);

test('uses the configured Apple Silicon target even on an Intel build host', () => {
  expect(sqliteBuildArches(['--mac'], { platform: 'darwin', arch: 'x64' })).toEqual(['arm64']);
});

test('development uses the host architecture and explicit packaging targets override defaults', () => {
  expect(sqliteBuildArches([], { platform: 'darwin', arch: 'x64' })).toEqual(['x64']);
  expect(
    sqliteBuildArches(['--linux', 'deb:arm64', 'rpm:arm64'], { platform: 'linux', arch: 'x64' }),
  ).toEqual(['arm64']);
  expect(
    sqliteBuildArches(['--mac', '--universal'], { platform: 'darwin', arch: 'arm64' }),
  ).toEqual(['arm64', 'x64']);
});

test.each([
  [['--local'], 'no platform flag'],
  [['--local', '--mac'], '--mac'],
])('%j names what it received and the accepted platform flags', (args, received) => {
  const resolve = () => resolveBuilderArgs(args, { platform: 'darwin', arch: 'arm64' });
  expect(resolve).toThrow(`--local needs --win or --linux next. Found ${received}.`);
});

test('refuses to silently package a binding for the wrong operating system', () => {
  expect(() => sqliteBuildArches(['--win'], { platform: 'darwin', arch: 'arm64' })).toThrow(
    'win32 host',
  );
});
