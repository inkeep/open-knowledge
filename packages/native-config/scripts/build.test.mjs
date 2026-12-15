import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { resolveBuildArgs } from './build.mjs';

describe('resolveBuildArgs', () => {
  test('uses the napi cross toolchain for Linux x64 release builds', () => {
    assert.deepEqual(resolveBuildArgs({ platform: 'linux', arch: 'x64', release: true }), [
      'build',
      '--platform',
      '--release',
      '--target',
      'x86_64-unknown-linux-gnu',
      '--use-napi-cross',
    ]);
  });

  test('uses the napi cross toolchain for Linux arm64 debug builds', () => {
    assert.deepEqual(resolveBuildArgs({ platform: 'linux', arch: 'arm64', release: false }), [
      'build',
      '--platform',
      '--target',
      'aarch64-unknown-linux-gnu',
      '--use-napi-cross',
    ]);
  });

  test('keeps the existing native build on macOS and Windows', () => {
    assert.deepEqual(resolveBuildArgs({ platform: 'darwin', arch: 'arm64', release: true }), [
      'build',
      '--platform',
      '--release',
    ]);
    assert.deepEqual(resolveBuildArgs({ platform: 'win32', arch: 'x64', release: false }), [
      'build',
      '--platform',
    ]);
  });

  test('fails explicitly for an unsupported Linux architecture', () => {
    assert.throws(
      () => resolveBuildArgs({ platform: 'linux', arch: 'riscv64', release: true }),
      /Unsupported Linux architecture: riscv64/,
    );
  });
});

function buildFixture(context, committed, generated, args = []) {
  const root = mkdtempSync(join(tmpdir(), 'native-config-declarations-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  const cli = join(root, 'node_modules', '@napi-rs', 'cli');
  mkdirSync(join(cli, 'dist'), { recursive: true });
  writeFileSync(
    join(root, 'scripts', 'build.mjs'),
    readFileSync(new URL('./build.mjs', import.meta.url)),
  );
  writeFileSync(join(root, 'index.d.ts'), committed);
  writeFileSync(
    join(cli, 'package.json'),
    JSON.stringify({ name: '@napi-rs/cli', type: 'module' }),
  );
  writeFileSync(
    join(cli, 'dist', 'cli.js'),
    [
      "import { writeFileSync } from 'node:fs';",
      "const at = process.argv.indexOf('--dts');",
      "const destination = at === -1 ? 'index.d.ts' : process.argv[at + 1];",
      ...(generated === null ? [] : [`writeFileSync(destination, ${JSON.stringify(generated)});`]),
      "writeFileSync('producer-invoked', 'yes');",
    ].join('\n'),
  );
  const result = spawnSync(process.execPath, ['scripts/build.mjs', '--release', ...args], {
    cwd: root,
    env: { PATH: '', NODE_OPTIONS: '', NODE_PATH: '', SystemRoot: process.env.SystemRoot },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(readFileSync(join(root, 'producer-invoked'), 'utf8'), 'yes');
  return { root, result };
}

test('a build refuses declaration drift without overwriting the committed declarations', (context) => {
  const committed = 'export declare function sample(): string\n';
  const generated = 'export declare function sample(): number\n';
  const { root, result } = buildFixture(context, committed, generated);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /index\.d\.ts.*differs/);
  assert.match(result.stderr, /sample\(\): number/);
  assert.match(result.stderr, /sample\(\): string/);
  assert.equal(readFileSync(join(root, 'index.d.ts'), 'utf8'), committed);
});

test('a build accepts identical declarations and reports the non-empty comparison', (context) => {
  const committed = 'export declare function sample(): string\n';
  const { root, result } = buildFixture(context, committed, committed);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(
    result.stdout,
    new RegExp(`index\\.d\\.ts matches.*${Buffer.byteLength(committed)} bytes`),
  );
  assert.equal(readFileSync(join(root, 'index.d.ts'), 'utf8'), committed);
});

test('empty output cannot certify the declaration comparison', (context) => {
  const { result } = buildFixture(context, '', '');
  assert.equal(result.status, 77, result.stdout + result.stderr);
  assert.match(result.stderr, /NOT-RUN:.*empty/);
});

test('write-types replaces declarations with the producer output only when explicitly requested', (context) => {
  const committed = 'export declare function sample(): string\n';
  const generated = 'export declare function sample(): number\n';
  const { root, result } = buildFixture(context, committed, generated, ['--write-types']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(join(root, 'index.d.ts'), 'utf8'), generated);
});

test('a successful producer that writes no declarations is not a comparison', (context) => {
  const committed = 'export declare function sample(): string\n';
  const { root, result } = buildFixture(context, committed, null);
  assert.equal(result.status, 77, result.stdout + result.stderr);
  assert.match(result.stderr, /NOT-RUN:.*index\.d\.ts/);
  assert.equal(readFileSync(join(root, 'index.d.ts'), 'utf8'), committed);
});

test('a line-ending difference is declaration drift', (context) => {
  const committed = 'export declare function sample(): string\n';
  const { result } = buildFixture(context, committed, committed.replace('\n', '\r\n'));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /index\.d\.ts.*differs/);
});
