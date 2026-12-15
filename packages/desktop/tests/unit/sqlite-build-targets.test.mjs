import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { parse } from 'yaml';
import { sqliteBuildArches } from '../../scripts/sqlite-build-targets.mjs';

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

test('refuses to silently package a binding for the wrong operating system', () => {
  expect(() => sqliteBuildArches(['--win'], { platform: 'darwin', arch: 'arm64' })).toThrow(
    'win32 host',
  );
});
