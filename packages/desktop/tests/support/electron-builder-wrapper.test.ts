import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { cleanupBuilderFixtures, runBuilder } from './electron-builder-wrapper.test-helper.ts';
import { removeTempDirBestEffort } from './temp-dir-cleanup.test-helper.ts';

const RECORD_CHILD_ENV = `
import { writeFileSync } from 'node:fs';
writeFileSync('child-env.json', JSON.stringify(Object.entries(process.env)));
`;

function setHostileEnvKey(
  name: string,
  value: string,
  onTestFinished: (fn: () => void) => void,
): void {
  const lower = name.toLowerCase();
  const previous = Object.entries(process.env).filter(([key]) => key.toLowerCase() === lower);
  if (lower !== 'path' || process.platform === 'win32') {
    for (const [key] of previous) delete process.env[key];
  }
  process.env[name] = value;
  onTestFinished(() => {
    delete process.env[name];
    for (const [key, original] of previous) {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  });
}

function createHostileAmbientPackageManager(onTestFinished: (fn: () => void) => void): string {
  const dir = mkdtempSync(join(tmpdir(), 'ok-builder-hostile-pm-'));
  onTestFinished(() => removeTempDirBestEffort(dir));
  const script = join(dir, 'ambient-pnpm.cjs');
  writeFileSync(script, "process.stderr.write('ambient-pnpm-leaked'); process.exit(99);\n");
  return script;
}

function matchingEnvEntries(
  entries: readonly [string, string][],
  name: string,
): [string, string][] {
  const lower = name.toLowerCase();
  return entries.filter(([key]) => key.toLowerCase() === lower);
}

describe('electron-builder wrapper fixture environment isolation', () => {
  afterEach(cleanupBuilderFixtures);

  test.for(['script', 'native'] as const)(
    'replaces case-variant ambient overrides in %s package-manager mode without leaking duplicates',
    async (mode, { onTestFinished }) => {
      const hostilePm = createHostileAmbientPackageManager(onTestFinished);
      const hostilePath =
        process.platform === 'win32'
          ? (process.env.Path ?? process.env.PATH ?? '')
          : '/hostile/path';
      expect(hostilePath).not.toBe('');
      setHostileEnvKey('NPM_EXECPATH', hostilePm, onTestFinished);
      setHostileEnvKey('Path', hostilePath, onTestFinished);
      setHostileEnvKey('Csc_Link', 'hostile-signing-cert', onTestFinished);
      setHostileEnvKey('OK_BUILDER_TEST_PASSTHROUGH', 'kept', onTestFinished);
      expect(
        Object.keys(process.env).filter((key) => key.toLowerCase() === 'npm_execpath'),
      ).toEqual(['NPM_EXECPATH']);
      expect(Object.keys(process.env)).toContain('Path');
      expect(Object.keys(process.env)).toContain('Csc_Link');

      const { fixture, result } = await runBuilder(
        ['--local', '--linux'],
        0,
        false,
        { platform: 'linux', arch: 'x64' },
        'stable',
        { 'prepare-platform-natives.mjs': RECORD_CHILD_ENV },
        true,
        [],
        mode,
      );

      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(readFileSync(join(fixture, 'pnpm.json'), 'utf8'))).toEqual([
        'run',
        'build:desktop:official',
      ]);
      const childEnv = JSON.parse(readFileSync(join(fixture, 'child-env.json'), 'utf8')) as [
        string,
        string,
      ][];
      const execEntries = matchingEnvEntries(childEnv, 'npm_execpath');
      expect(execEntries).toHaveLength(1);
      expect(execEntries[0]?.[0]).toBe('npm_execpath');
      const expectedExec =
        mode === 'script' ? join(fixture, 'pnpm.cjs') : realpathSync(process.execPath);
      expect(realpathSync(execEntries[0]?.[1] ?? '')).toBe(expectedExec);
      expect(matchingEnvEntries(childEnv, 'path')).toEqual([['PATH', '']]);
      expect(matchingEnvEntries(childEnv, 'csc_link')).toEqual([['CSC_LINK', '']]);
      expect(matchingEnvEntries(childEnv, 'ok_builder_test_passthrough')).toEqual([
        ['OK_BUILDER_TEST_PASSTHROUGH', 'kept'],
      ]);
    },
  );

  test('strips case-variant ambient NPM_EXECPATH in unset package-manager mode', async ({
    onTestFinished,
  }) => {
    const hostilePm = createHostileAmbientPackageManager(onTestFinished);
    setHostileEnvKey('NPM_EXECPATH', hostilePm, onTestFinished);
    expect(Object.keys(process.env).filter((key) => key.toLowerCase() === 'npm_execpath')).toEqual([
      'NPM_EXECPATH',
    ]);

    const localRun = await runBuilder(
      ['--local', '--linux'],
      0,
      false,
      { platform: 'linux', arch: 'x64' },
      'stable',
      {},
      true,
      [],
      'unset',
    );
    expect(localRun.result.status, localRun.result.stderr).toBe(1);
    expect(localRun.result.stderr).toContain('--local needs npm_execpath');
    expect(existsSync(join(localRun.fixture, 'pnpm.json'))).toBe(false);

    const directRun = await runBuilder(
      ['--linux'],
      0,
      false,
      { platform: 'linux', arch: 'x64' },
      'stable',
      { 'prepare-sqlite.mjs': RECORD_CHILD_ENV },
      true,
      [],
      'unset',
    );
    expect(directRun.result.status, directRun.result.stderr).toBe(0);
    const childEnv = JSON.parse(
      readFileSync(join(directRun.fixture, 'child-env.json'), 'utf8'),
    ) as [string, string][];
    expect(matchingEnvEntries(childEnv, 'npm_execpath')).toEqual([]);
  });
});
