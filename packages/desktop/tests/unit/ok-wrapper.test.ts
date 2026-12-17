import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { watchLauncher } from '../support/launcher-stderr.test-helper.ts';

import {
  nodeRuntimeFixture,
  posixFixtureCommand,
  posixFixtureEnv,
  posixFixturePath,
} from '../support/posix-wrapper.test-helper.ts';

const WINDOWS_HAS_NO_EXEC_PROCESS_REPLACEMENT = process.platform === 'win32';
const WINDOWS_HAS_NO_PROCESS_GROUP_SIGNALS = process.platform === 'win32';

const makeTempDir = createTempDirFactory(afterAll);
const launcherScratch = makeTempDir('ok-wrapper-launcher-');

const WRAPPER = join(import.meta.dir, '..', '..', 'resources', 'cli', 'bin', 'ok.sh');

describe('ok.sh wrapper', () => {
  test('missing bundle emits two-line stderr and exits 69', () => {
    const result = spawnSync(...posixFixtureCommand(WRAPPER, []), {
      env: posixFixtureEnv(
        { ...process.env, APP_BUNDLE_DIR: '/nonexistent/fake.app', OPENKNOWLEDGE_CHANNEL: '' },
        launcherScratch,
      ),
      encoding: 'utf8',
    });
    expect(result.status).toBe(69);
    const lines = result.stderr.trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('OpenKnowledge has been removed. Reinstall from the OpenKnowledge DMG.');
    const parsed = JSON.parse(lines[1] ?? '');
    expect(parsed).toEqual({
      error: 'ok-bundle-missing',
      hint: 'OpenKnowledge app appears to have been removed. Reinstall from the DMG, or remove OpenKnowledge entries from your MCP config.',
    });
  });

  test('missing Electron binary but present CLI also diagnoses missing-bundle', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const fixture = makeTempDir('ok-wrapper-');
    const appRoot = join(fixture, 'OpenKnowledge.app');
    mkdirSync(join(appRoot, 'Contents', 'Resources', 'cli', 'dist'), { recursive: true });
    writeFileSync(join(appRoot, 'Contents', 'Resources', 'cli', 'dist', 'cli.mjs'), '// stub');

    const result = spawnSync(...posixFixtureCommand(WRAPPER, []), {
      env: posixFixtureEnv({ ...process.env, APP_BUNDLE_DIR: appRoot }, launcherScratch),
      encoding: 'utf8',
    });
    expect(result.status).toBe(69);
    expect(result.stderr).toContain('ok-bundle-missing');
  });

  test('Pass 0 Major #10: empty APP_PATH branch emits structured stderr + exit 69', async () => {
    const { copyFileSync, chmodSync } = await import('node:fs');
    const dir = makeTempDir('ok-wrapper-empty-');
    const wrapperCopy = join(dir, 'ok.sh');
    copyFileSync(WRAPPER, wrapperCopy);
    chmodSync(wrapperCopy, 0o755);

    const result = spawnSync(...posixFixtureCommand(wrapperCopy, []), {
      env: posixFixtureEnv({ ...process.env, APP_BUNDLE_DIR: '' }, launcherScratch),
      encoding: 'utf8',
    });
    expect(result.status).toBe(69);
    const lines = result.stderr.trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      'OpenKnowledge CLI cannot find its app bundle. Reinstall from the OpenKnowledge DMG.',
    );
    const parsed = JSON.parse(lines[1] ?? '');
    expect(parsed.error).toBe('ok-wrapper-resolution-failed');
    expect(parsed.hint).toContain('could not resolve its enclosing .app bundle');
    expect(parsed.source).toBe(posixFixturePath(wrapperCopy));
  });

  const TRUST_LINE = 'ERROR: failed to copy trust settings of system certificate-25291';
  const CODESIGN_LINE =
    '[1105/103025.283929:ERROR:electron/shell/common/mac/codesign_util.cc:149] SecCodeCheckValidity: Error Domain=NSOSStatusErrorDomain Code=-2147409622 "(null)" (-2147409622)';

  function bundle(runtimeBody: string) {
    const home = makeTempDir('ok-wrapper-filter-');
    const app = join(home, 'OpenKnowledge.app');
    const runtime = join(app, 'Contents', 'MacOS', 'OpenKnowledge');
    const cli = join(app, 'Contents', 'Resources', 'cli', 'dist', 'cli.mjs');
    for (const file of [runtime, cli]) mkdirSync(dirname(file), { recursive: true });
    writeFileSync(cli, 'fixture');
    writeFileSync(
      runtime,
      `#!/bin/sh\nprintf '%s\\n' '${TRUST_LINE}' '${TRUST_LINE}' '${CODESIGN_LINE}' >&2\n${runtimeBody}\n`,
      { mode: 0o755 },
    );
    return { app, runtime, cli, env: { HOME: home, PATH: '/usr/bin:/bin', APP_BUNDLE_DIR: app } };
  }

  test("the runtime's trust and codesign log lines are dropped from a captured stderr and everything else passes through", () => {
    const fixture = bundle(
      [
        "printf '%s\\n' 'warning: kept' 'ERROR: failed to copy trust settings of system certificate store' '[y/N] kept' 'error: codesign_util.cc:149 named by a message' '[1105/103025.283929:ERROR:electron/shell/browser/api/electron_api_app.cc:1] kept' >&2",
        `printf '%s\\n' '${TRUST_LINE}'`,
        '/bin/cat',
        "printf 'ERROR: failed' >&2",
        'exit 3',
      ].join('\n'),
    );
    const result = spawnSync(...posixFixtureCommand(WRAPPER, ['search', 'notes']), {
      encoding: 'utf8',
      input: 'piped stdin\n',
      env: posixFixtureEnv(fixture.env, launcherScratch),
    });
    expect(result.status).toBe(3);
    expect(result.stdout).toBe(`${TRUST_LINE}\npiped stdin\n`);
    expect(result.stderr).toBe(
      'warning: kept\nERROR: failed to copy trust settings of system certificate store\n[y/N] kept\nerror: codesign_util.cc:149 named by a message\n[1105/103025.283929:ERROR:electron/shell/browser/api/electron_api_app.cc:1] kept\nERROR: failed',
    );
  });

  test("the caller's Perl settings do not reach the filter", () => {
    const fixture = bundle("printf 'error: unknown option\\n' >&2\nexit 1");
    const result = spawnSync(...posixFixtureCommand(WRAPPER, ['--bogus']), {
      encoding: 'utf8',
      env: posixFixtureEnv(
        { ...fixture.env, PERL5OPT: '-CS', PERL_UNICODE: 'SDA', PERLIO: ':utf8' },
        launcherScratch,
      ),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('error: unknown option\n');
  });

  test.skipIf(WINDOWS_HAS_NO_EXEC_PROCESS_REPLACEMENT)(
    'the runtime replaces the wrapper process and receives its arguments',
    () => {
      const fixture = bundle('printf \'%s\\n\' "$$" "$ELECTRON_RUN_AS_NODE" "$@"');
      const result = spawnSync(...posixFixtureCommand(WRAPPER, ['exec', 'ls -la']), {
        encoding: 'utf8',
        env: posixFixtureEnv(fixture.env, launcherScratch),
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(`${result.pid}\n1\n${fixture.cli}\nexec\nls -la\n`);
      expect(result.stderr).toBe('');
    },
  );

  test.each([
    ['stdin', '<&-'],
    ['stderr', '2>&-'],
  ])('a closed %s still reaches the runtime', (_label, redirect) => {
    const fixture = bundle("printf 'ran\\n'\nexit 5");
    const result = spawnSync(
      ...posixFixtureCommand('/bin/sh', ['-c', `"$0" list ${redirect}`, posixFixturePath(WRAPPER)]),
      {
        encoding: 'utf8',
        env: posixFixtureEnv(fixture.env, launcherScratch),
      },
    );
    expect(result.status).toBe(5);
    expect(result.stdout).toBe('ran\n');
    expect(result.stderr).toBe('');
  });

  test.each(['Enter a name: ', '[y/N] '])(
    'an unterminated prompt %j reaches a captured stderr before the answer',
    async (prompt) => {
      const fixture = bundle(
        `printf '%s' '${prompt}' >&2\nread -r answer\nprintf 'answered %s; no newline' "$answer" >&2`,
      );
      const child = spawn(...posixFixtureCommand(WRAPPER, ['init']), {
        env: posixFixtureEnv(fixture.env, launcherScratch),
      });
      const launcher = watchLauncher(child);
      await launcher.until((stderr) => stderr.endsWith(prompt));
      child.stdin.end('y\n');
      const [code] = await once(child, 'close');
      expect(code).toBe(0);
      expect(launcher.stderr()).toBe(`${prompt}answered y; no newline`);
    },
  );

  test.skipIf(WINDOWS_HAS_NO_PROCESS_GROUP_SIGNALS).each(['SIGTERM', 'SIGHUP'] as const)(
    "a %s to the caller's process group reaches the runtime once and its cleanup output still arrives",
    async (signal) => {
      const fixture = bundle('');
      writeFileSync(
        fixture.cli,
        [
          `process.stderr.write(${JSON.stringify(`${TRUST_LINE}\n${CODESIGN_LINE}\n`)});`,
          'let received = 0;',
          `process.on(${JSON.stringify(signal)}, () => {`,
          '  received += 1;',
          "  process.stderr.write('stopped ' + received + '\\n');",
          "  setTimeout(() => { process.stderr.write('cleaned up\\n'); process.exit(3); }, 200);",
          '});',
          'setTimeout(() => process.exit(9), 10_000);',
          "process.stderr.write('listening\\n');",
        ].join('\n'),
      );
      writeFileSync(fixture.runtime, nodeRuntimeFixture(), {
        mode: 0o755,
      });
      const child = spawn(...posixFixtureCommand(WRAPPER, ['mcp']), {
        detached: true,
        env: posixFixtureEnv(fixture.env, launcherScratch),
      });
      const launcher = watchLauncher(child, { group: true });
      await launcher.until((stderr) => stderr.includes('listening\n'));
      process.kill(-(child.pid as number), signal);
      const [code] = await once(child, 'close');
      expect(code).toBe(3);
      expect(launcher.stderr()).toBe('listening\nstopped 1\ncleaned up\n');
    },
  );
});

describe('ok-linux.sh wrapper', () => {
  const LINUX_WRAPPER = join(import.meta.dir, '..', '..', 'resources', 'cli', 'bin', 'ok-linux.sh');

  test('missing install emits two-line stderr and exits 69', () => {
    const result = spawnSync(...posixFixtureCommand(LINUX_WRAPPER, []), {
      env: posixFixtureEnv({ ...process.env, OPENKNOWLEDGE_CHANNEL: '' }, launcherScratch),
      encoding: 'utf8',
    });
    expect(result.status).toBe(69);
    const lines = result.stderr.trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('OpenKnowledge has been removed. Reinstall the OpenKnowledge package.');
    expect(JSON.parse(lines[1] ?? '')).toEqual({
      error: 'ok-bundle-missing',
      hint: 'OpenKnowledge app appears to have been removed. Reinstall it, or remove OpenKnowledge entries from your MCP config.',
    });
  });

  const CLI_ENTRIES = ['dist/cli.mjs', 'project/openknowledge.mjs'];

  function runInstalled(executable: string, entries: readonly string[], args: readonly string[]) {
    const root = makeTempDir('ok-linux-wrapper-');
    const wrapper = join(root, 'resources', 'cli', 'bin', 'ok.sh');
    for (const entry of entries) {
      const path = join(root, 'resources', 'cli', entry);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '');
    }
    mkdirSync(dirname(wrapper), { recursive: true });
    copyFileSync(LINUX_WRAPPER, wrapper);
    writeFileSync(join(root, executable), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    return spawnSync(...posixFixtureCommand(wrapper, args), {
      env: posixFixtureEnv(process.env, launcherScratch),
      encoding: 'utf8',
    });
  }

  describe.each(['openknowledge', 'openknowledge-beta', 'openknowledge-cloud'])(
    '%s',
    (executable) => {
      test('forwards arguments to the main CLI', () => {
        const result = runInstalled(executable, CLI_ENTRIES, ['start', 'two words']);

        expect(result.status, result.stderr).toBe(0);
        const [entry = '', ...args] = result.stdout.trimEnd().split('\n');
        expect(entry.split('/').slice(-2).join('/')).toBe('dist/cli.mjs');
        expect(args).toEqual(['start', 'two words']);
      });

      test('runs the main CLI without arguments or a project entry', () => {
        const result = runInstalled(executable, ['dist/cli.mjs'], []);

        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.split('\n')).toEqual([expect.stringMatching(/\/dist\/cli\.mjs$/), '']);
      });

      test('a project entry alone cannot replace the missing main CLI', () => {
        const result = runInstalled(executable, ['project/openknowledge.mjs'], []);

        expect(result.status).toBe(69);
        expect(result.stderr).toContain('ok-bundle-missing');
        expect(result.stdout).toBe('');
      });
    },
  );
});

describe.each(['oss-mac.sh', 'oss-linux.sh'])('%s wrapper', (name) => {
  const incomplete = 'The OpenKnowledge-OSS installation is incomplete. Rebuild it from source.';

  test('missing install emits two-line stderr and exits 69', () => {
    const root = makeTempDir('oss-wrapper-');
    const wrapper = join(root, 'Contents', 'Resources', 'cli', 'bin', name);
    mkdirSync(dirname(wrapper), { recursive: true });
    copyFileSync(join(import.meta.dir, '..', '..', 'resources', 'cli', 'bin', name), wrapper);

    const result = spawnSync(...posixFixtureCommand(wrapper, []), {
      env: posixFixtureEnv(process.env, launcherScratch),
      encoding: 'utf8',
    });

    expect(result.status).toBe(69);
    const lines = result.stderr.trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(incomplete);
    expect(JSON.parse(lines[1] ?? '')).toEqual({ error: 'ok-bundle-missing', hint: incomplete });
  });
});
