import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { commandWrapperPathInBundle } from './bundle-paths.ts';
import { probeCliReachability } from './cli-reachability.ts';
import { ensureCliOnPath, isTerminalCommandOn, PATH_INSTALL_COMMAND_NAME } from './path-install.ts';
import { harvestShellAuthSock } from './shell-env.ts';

vi.mock('../shared/desktop-variant.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/desktop-variant.ts')>();
  return { ...actual, DESKTOP_VARIANT: actual.DESKTOP_VARIANTS.cloud };
});

vi.mock('./desktop-logger.ts', () => ({ getLogger: () => ({ info() {}, warn() {} }) }));

const tempDir = createTempDirFactory(afterEach);

function session(shell: string) {
  const home = tempDir('ok-csh-startup-');
  const env = {
    HOME: home,
    SHELL: shell,
    PATH: '/usr/bin:/bin',
    TERM: 'dumb',
    SSH_AUTH_SOCK: 'inherited',
  };
  writeFileSync(join(home, '.cshrc'), 'setenv SSH_AUTH_SOCK rc\n');
  writeFileSync(join(home, '.login'), 'setenv SSH_AUTH_SOCK "$SSH_AUTH_SOCK-login"\n');
  return { env, home, shell, platform: process.platform };
}

function installOptions(s: ReturnType<typeof session>) {
  const executablePath = join(s.home, 'Cloud.app/Contents/MacOS/Cloud');
  const wrapper = commandWrapperPathInBundle(executablePath, 'cloud', s.platform);
  mkdirSync(dirname(wrapper), { recursive: true });
  symlinkSync('/usr/bin/true', wrapper);
  writeFileSync(join(s.home, '.bash_profile'), '');
  return {
    ...s,
    executablePath,
    isPackaged: true,
    bundleVersion: '1.0.0',
    consentDecision: { status: 'granted', at: '2026-01-01T00:00:00Z' } as const,
    logger: { event() {} },
  };
}

for (const shell of ['/bin/csh', '/bin/tcsh']) {
  describe.skipIf(process.platform === 'win32' || !existsSync(shell))(
    `Shell startup with ${shell}`,
    () => {
      test('ordinary login and interactive sessions read distinct profile values', () => {
        const { env, home } = session(shell);
        const options = { env, cwd: home, encoding: 'utf8', timeout: 5000 } as const;
        const readValue = '/usr/bin/printenv SSH_AUTH_SOCK';
        const login = execFileSync(shell, ['-l'], { ...options, input: `${readValue}\nexit\n` });
        const interactive = execFileSync(shell, ['-i', '-c', readValue], options);
        expect(login.split(/\r?\n/)).toContain('rc-login');
        expect(interactive.trim()).toBe('rc');
      });

      test('desktop harvests the socket exported after login startup', async () => {
        const s = session(shell);
        expect(await harvestShellAuthSock(s)).toBe('rc-login');
      });

      test('desktop reports no socket, and no harvest failure, when neither the environment nor the profiles set one', async () => {
        const s = session(shell);
        const env = Object.fromEntries(
          Object.entries(s.env).filter(([key]) => key !== 'SSH_AUTH_SOCK'),
        );
        writeFileSync(join(s.home, '.cshrc'), '');
        writeFileSync(join(s.home, '.login'), '');
        const events: Array<Record<string, unknown> & { event: string }> = [];
        const socket = await harvestShellAuthSock({
          env,
          platform: s.platform,
          logger: { event: (payload) => events.push(payload) },
        });
        expect({ socket, events }).toEqual({ socket: null, events: [] });
      });

      test('socket discovery uses the native rc file and preserves saved shell state', async () => {
        const s = session(shell);
        const tcsh = execFileSync(shell, ['-f', '-c', 'echo $?tcsh'], {
          env: s.env,
          cwd: s.home,
          encoding: 'utf8',
          timeout: 5000,
        }).trim();
        expect(['0', '1']).toContain(tcsh);
        writeFileSync(join(s.home, '.tcshrc'), 'setenv SSH_AUTH_SOCK tcshrc\n');
        writeFileSync(
          join(s.home, '.login'),
          [
            'set savehist = 100',
            'set savedirs = 10',
            'set answer = "$<"',
            'setenv SSH_AUTH_SOCK "$SSH_AUTH_SOCK-login"',
            '',
          ].join('\n'),
        );
        const history = 'echo previous\n';
        const directories = 'cd ~\n';
        writeFileSync(join(s.home, '.history'), history);
        writeFileSync(join(s.home, '.cshdirs'), directories);

        const socket = await harvestShellAuthSock(s);
        expect({
          socket,
          history: readFileSync(join(s.home, '.history'), 'utf8'),
          directories: readFileSync(join(s.home, '.cshdirs'), 'utf8'),
        }).toEqual({ socket: tcsh === '1' ? 'tcshrc-login' : 'rc-login', history, directories });
      });

      test('consented installation discovers the managed directory on the login PATH', async () => {
        const opts = installOptions(session(shell));
        writeFileSync(
          join(opts.home, '.login'),
          'set path = ( "$HOME/.openknowledge-cloud/bin" $path )\n',
        );
        const result = await ensureCliOnPath(opts);
        expect(result).toMatchObject({
          status: 'installed',
          marker: { rcFiles: [join(opts.home, '.bash_profile')] },
        });
        expect(result).toMatchObject({ marker: { pathDiscovery: { okBinAlreadyOnPath: true } } });
      });

      test.each(['.cshrc', '.login'])(
        'matches executable visibility when the managed directory is added in %s',
        async (profile) => {
          const opts = installOptions(session(shell));
          await ensureCliOnPath(opts);
          expect(isTerminalCommandOn(opts)).toBe(true);
          writeFileSync(join(opts.home, '.cshrc'), 'set path = ( "$home" )\n');
          writeFileSync(join(opts.home, '.login'), '');
          writeFileSync(
            join(opts.home, profile),
            'set path = ( "$home/.openknowledge-cloud/bin" )\n',
          );
          const command = `exec ${PATH_INSTALL_COMMAND_NAME}`;
          const options = { cwd: opts.home, env: opts.env, timeout: 5000 };
          const login = spawnSync(shell, ['-l'], { ...options, input: `${command}\n` });
          const interactive = spawnSync(shell, ['-i', '-c', command], options);
          expect(login.error).toBeUndefined();
          expect(interactive.error).toBeUndefined();
          expect(login.status).toBe(0);
          expect(interactive.status).toBe(profile === '.cshrc' ? 0 : 1);
          expect(await probeCliReachability(opts)).toBe(
            profile === '.cshrc' ? 'reachable' : 'not-reachable',
          );
        },
      );

      test('a command alias and a non-executable namesake do not hide a later executable', async () => {
        const opts = installOptions(session(shell));
        await ensureCliOnPath(opts);
        expect(isTerminalCommandOn(opts)).toBe(true);
        const first = join(opts.home, 'first bin');
        const second = join(opts.home, 'second bin');
        mkdirSync(first);
        mkdirSync(second);
        writeFileSync(join(first, PATH_INSTALL_COMMAND_NAME), 'ordinary file\n', { mode: 0o644 });
        writeFileSync(
          join(opts.home, '.cshrc'),
          `set path = ( "$home/first bin" "$home/second bin" )\nalias ${PATH_INSTALL_COMMAND_NAME} /usr/bin/true\n`,
        );
        expect(await probeCliReachability(opts)).toBe('not-reachable');

        symlinkSync('/usr/bin/false', join(second, PATH_INSTALL_COMMAND_NAME));
        expect(await probeCliReachability(opts)).toBe('reachable');
      });

      test('CLI reachability starts both a login and an interactive-only session', async () => {
        const opts = installOptions(session(shell));
        await ensureCliOnPath(opts);
        expect(isTerminalCommandOn(opts)).toBe(true);
        const observations = join(opts.home, 'sessions');
        mkdirSync(observations);
        writeFileSync(join(opts.home, '.cshrc'), 'echo rc > "$HOME/sessions/$$"\n');
        writeFileSync(join(opts.home, '.login'), 'echo login >> "$HOME/sessions/$$"\n');
        await probeCliReachability(opts);
        const profiles = readdirSync(observations).map((file) =>
          readFileSync(join(observations, file), 'utf8').trim(),
        );
        expect(profiles).toContain('rc');
        expect(profiles).toContain('rc\nlogin');
      });
    },
  );
}
