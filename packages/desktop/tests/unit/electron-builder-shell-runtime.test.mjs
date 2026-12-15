import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { afterEach, expect, test, vi } from 'vitest';
import { parse } from 'yaml';
import { capturedTails, spawnSyncBounded } from '../support/bounded-sync-spawn.test-helper.ts';
import { removeTempDirBestEffort } from '../support/temp-dir-cleanup.test-helper.ts';

const desktopRoot = fileURLToPath(new URL('../..', import.meta.url));
const requireModule = createRequire(import.meta.url);
const builderRequire = createRequire(requireModule.resolve('electron-builder'));
const stackTraceHook = Error.prepareStackTrace;
const { getElectronVersion } = builderRequire('app-builder-lib/out/electron/electronVersion.js');
const { getNodeModuleFileMatcher } = builderRequire('app-builder-lib/out/fileMatcher.js');
Error.prepareStackTrace = stackTraceHook;
const config = parse(readFileSync(join(desktopRoot, 'electron-builder.yml'), 'utf8'));
const fixtures = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const fixture of fixtures.splice(0)) removeTempDirBestEffort(fixture);
});

test('packaging selects Electron 45.7.0 or newer', async () => {
  const version = await getElectronVersion(desktopRoot, config);
  expect(semver.gte(version, '45.7.0'), `packaging selected Electron ${version}`).toBe(true);
});

test.each(['mac', 'win', 'linux'])(
  '%s packaging excludes disabled JavaScript runtimes and retains shell commands',
  (platform) => {
    const fixture = mkdtempSync(join(tmpdir(), 'ok-shell-payload-'));
    fixtures.push(fixture);
    const names = [
      'node_modules/just-bash/dist/bundle/index.js',
      'node_modules/just-bash/dist/bundle/chunks/grep.js',
      'node_modules/run/dist/index.js',
      'node_modules/typescript/lib/typescript.js',
      'node_modules/nested/node_modules/run/dist/index.js',
      'node_modules/nested/node_modules/typescript/lib/typescript.js',
    ];
    const files = names.map((name) => join(fixture, name));
    for (const file of files) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, 'fixture');
    }
    const matcher = getNodeModuleFileMatcher(
      fixture,
      join(fixture, 'output'),
      (value) => value,
      config[platform],
      { config, debugLogger: { isEnabled: false } },
    );
    const filter = matcher.createFilter();
    expect(files.filter((file) => filter(file, statSync(file)))).toEqual(files.slice(0, 2));
  },
);

test('the installed ESM shell runs without JavaScript dependencies or ambient Node options', {
  timeout: 20_000,
}, () => {
  vi.stubEnv('NODE_OPTIONS', '--require=/missing/ambient-preload.cjs');
  vi.stubEnv('NODE_PATH', '/missing/ambient-modules');
  const env = { LANG: 'C', LC_ALL: 'C', NODE_ENV: 'test' };
  for (const key of ['SystemRoot', 'WINDIR', 'TMPDIR', 'TMP', 'TEMP']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const result = spawnSyncBounded(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      String.raw`
        import assert from 'node:assert/strict';
        import { registerHooks } from 'node:module';
        const denied = [];
        const loaded = [];
        registerHooks({
          resolve(specifier, context, nextResolve) {
            if (['run', 'typescript'].some((name) => specifier === name || specifier.startsWith(name + '/'))) {
              denied.push(specifier);
              throw Object.assign(new Error('Excluded dependency: ' + specifier), { code: 'ERR_TEST_EXCLUDED_DEPENDENCY' });
            }
            return nextResolve(specifier, context);
          },
          load(url, context, nextLoad) {
            const result = nextLoad(url, context);
            if (url === entry) loaded.push({ url, format: result.format });
            return result;
          },
        });
        for (const name of ['run', 'typescript']) {
          await assert.rejects(import(name), { code: 'ERR_TEST_EXCLUDED_DEPENDENCY' });
        }
        const entry = import.meta.resolve('just-bash');
        assert.match(entry, /\/dist\/bundle\/index\.js$/);
        const { Bash } = await import('just-bash');
        assert.deepEqual(loaded, [{ url: entry, format: 'module' }]);
        for (const options of [{}, { python: false, javascript: false }]) {
          const bash = new Bash(options);
          const result = await bash.exec("printf 'alpha\nbeta\n' | grep alpha");
          assert.equal(result.exitCode, 0, JSON.stringify(result));
          assert.equal(result.stdout, 'alpha\n');
          const disabled = await bash.exec('js-exec -e 1');
          assert.equal(disabled.exitCode, 127, JSON.stringify(disabled));
        }
        assert.deepEqual(denied, ['run', 'typescript']);
        process.stdout.write(JSON.stringify({ entry, loaded, denied }));
      `,
    ],
    { cwd: join(desktopRoot, '../server'), env, timeoutMs: 10_000 },
  );
  expect(result.status, capturedTails(result)).toBe(0);
  expect(result.stderr, capturedTails(result)).toBe('');
  expect(JSON.parse(result.stdout).denied).toEqual(['run', 'typescript']);
});
