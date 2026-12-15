import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeWindowsShellLaunchArgs } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { spawnInteractiveShellSync } from '../../tests/support/detached-interactive-spawn.test-helper.ts';
import { buildShellEnv, buildShellLaunch } from '../utility/pty-host.ts';

function hostSystemProfile(home: string, platform: NodeJS.Platform): string | undefined {
  if (platform === process.platform) return undefined;
  const path = join(home, 'system-profile');
  writeFileSync(path, '');
  return path;
}

for (const [shell, platform] of [
  ['/bin/zsh', 'darwin'],
  ['/bin/bash', 'linux'],
  ['/bin/bash', 'darwin'],
] as const) {
  describe.skipIf(!existsSync(shell))(`${shell} ${platform} terminal startup`, () => {
    test.each([
      ['stable', '.openknowledge', 'open-knowledge', false],
      ['stable', '.openknowledge', 'open-knowledge', true],
      ['beta', '.openknowledge-beta', 'open-knowledge-beta', false],
      ['beta', '.openknowledge-beta', 'open-knowledge-beta', true],
      ['cloud', '.openknowledge-cloud', 'open-knowledge-cloud', false],
      ['cloud', '.openknowledge-cloud', 'open-knowledge-cloud', true],
    ] as const)(
      'retains %s precedence and startup state (%s, %s, launch=%s)',
      (variant, prefix, command, launch) => {
        const home = mkdtempSync(join(tmpdir(), 'ok-terminal-startup-'));
        try {
          const managed = join(home, prefix, 'bin');
          const foreign = join(home, 'foreign');
          for (const [dir, value] of [
            [managed, variant],
            [foreign, 'foreign'],
          ]) {
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, command), `#!/bin/sh\nprintf '%s\\n' '${value}'\n`, {
              mode: 0o755,
            });
          }
          const profile = `export PATH='${foreign}':"$PATH"\nterminal_function() { printf 'startup-function\\n'; }\nalias terminal_alias="printf 'startup-alias\\n'"\nexport TERMINAL_STARTUPS=$((\${TERMINAL_STARTUPS:-0} + 1))\n`;
          writeFileSync(join(home, '.zshrc'), profile);
          writeFileSync(join(home, '.bashrc'), profile);
          writeFileSync(join(home, '.bash_profile'), '. "$HOME/.bashrc"\n');
          const systemProfile = hostSystemProfile(home, platform);
          const { env, managedBinDirs } = buildShellEnv(
            {
              HOME: home,
              ZDOTDIR: home,
              SHELL: shell,
              PATH: `${managed}:/usr/bin:/bin`,
              LANG: 'en_US.UTF-8',
              LC_ALL: 'en_US.UTF-8',
              LC_CTYPE: 'en_US.UTF-8',
              TERM: 'dumb',
            },
            { platform, variant },
          );
          const startup = buildShellLaunch(
            platform,
            shell,
            launch ? `printf '__LAUNCH__='; ${command}` : undefined,
            managedBinDirs,
            env,
            { systemProfile },
          );
          const args = startup.args;
          expect(Array.isArray(args)).toBe(true);
          if (!Array.isArray(args)) throw new Error('Expected POSIX argv');
          const result = spawnInteractiveShellSync(
            shell,
            args,
            startup.env,
            20_000,
            `printf '__PROMPT__='; ${command}\nterminal_function\nterminal_alias\nprintf '__INTERACTIVE__=%s\n' "$-"\nprintf '__STARTUPS__=%s\n' "$TERMINAL_STARTUPS"\nexit\n`,
          );
          startup.dispose();
          expect(result.error).toBeUndefined();
          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toContain(`__PROMPT__=${variant}`);
          expect(result.stdout).toContain('startup-function');
          expect(result.stdout).toContain('startup-alias');
          expect(result.stdout).toContain('__STARTUPS__=1');
          expect(result.stdout).toMatch(/__INTERACTIVE__=.*i/);
          if (launch) expect(result.stdout).toContain(`__LAUNCH__=${variant}`);
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
      },
    );
  });
}

describe.skipIf(!existsSync('/bin/bash'))('Bash login profile lifecycle', () => {
  test.each([false, true])(
    'preserves nounset, logout and EXIT trap behavior, trap=%s',
    (withTrap) => {
      const home = mkdtempSync(join(tmpdir(), 'ok-terminal-login-'));
      try {
        writeFileSync(
          join(home, '.bash_profile'),
          `set -u\n${withTrap ? 'trap \'printf "__TRAP__=%s\\n" "$?"\' EXIT\n' : ''}`,
        );
        writeFileSync(join(home, '.bash_logout'), 'printf "__LOGOUT__=%s\\n" "$?"\n');
        const { env, managedBinDirs } = buildShellEnv(
          { HOME: home, PATH: '/usr/bin:/bin', LC_ALL: 'en_US.UTF-8', TERM: 'dumb' },
          { platform: 'darwin', variant: 'cloud' },
        );
        const startup = buildShellLaunch('darwin', '/bin/bash', undefined, managedBinDirs, env, {
          systemProfile: hostSystemProfile(home, 'darwin'),
        });
        try {
          if (!Array.isArray(startup.args)) throw new Error('Expected POSIX argv');
          const actual = spawnInteractiveShellSync(
            '/bin/bash',
            startup.args,
            startup.env,
            20_000,
            'exit 7\n',
          );
          expect(actual.error).toBeUndefined();
          expect(actual.stderr).not.toContain('unbound variable');
          expect(actual.status).toBe(7);
          expect(actual.stdout).toMatch(
            new RegExp(`(^|\\n)__LOGOUT__=0\\n${withTrap ? '__TRAP__=7\\n' : ''}$`),
          );
        } finally {
          startup.dispose();
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
});

describe.skipIf(!existsSync('/bin/bash'))('Bash login startup order', () => {
  test.each(['.bash_profile', '.bash_login', '.profile'] as const)(
    'sources the system profile then the first readable %s once',
    (first) => {
      const home = mkdtempSync(join(tmpdir(), 'ok-terminal-profiles-'));
      try {
        const systemProfile = join(home, 'system-profile');
        writeFileSync(systemProfile, 'export PROFILE_ORDER=system\n');
        const names = ['.bash_profile', '.bash_login', '.profile'];
        for (const name of names.slice(names.indexOf(first)))
          writeFileSync(
            join(home, name),
            `export PROFILE_ORDER="$PROFILE_ORDER:${name}"\nprofile_fn() { printf 'function-preserved\\n'; }\n`,
          );
        const { env, managedBinDirs } = buildShellEnv(
          { HOME: home, PATH: '/usr/bin:/bin', KEEP_ENV: 'kept', TERM: 'dumb' },
          { platform: 'darwin', variant: 'cloud' },
        );
        const startup = buildShellLaunch(
          'darwin',
          '/bin/bash',
          'printf \'__LAUNCH_ORDER__=%s\\n\' "$PROFILE_ORDER"',
          managedBinDirs,
          env,
          { systemProfile },
        );
        try {
          if (!Array.isArray(startup.args)) throw new Error('Expected POSIX argv');
          const actual = spawnInteractiveShellSync(
            '/bin/bash',
            startup.args,
            startup.env,
            20_000,
            'printf \'__ORDER__=%s\\n\' "$PROFILE_ORDER"\nprofile_fn\nprintf \'__HOME__=%s\\n\' "$HOME"\nprintf \'__ENV__=%s\\n\' "$KEEP_ENV"\npwd\nexit\n',
          );
          expect(actual.error).toBeUndefined();
          expect(actual.status, actual.stderr).toBe(0);
          expect(actual.stdout).toContain(`__LAUNCH_ORDER__=system:${first}`);
          expect(actual.stdout).toContain(`__ORDER__=system:${first}`);
          expect(actual.stdout).toContain('function-preserved');
          expect(actual.stdout).toContain(`__HOME__=${home}`);
          expect(actual.stdout).toContain('__ENV__=kept');
          expect(actual.stdout).toContain(process.cwd());
        } finally {
          startup.dispose();
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
});

for (const [shell, platform] of [
  ['/bin/sh', 'linux'],
  ['/bin/dash', 'linux'],
  ['/bin/ksh', 'linux'],
  ['/bin/sh', 'darwin'],
  ['/bin/dash', 'darwin'],
  ['/bin/ksh', 'darwin'],
] as const) {
  describe.skipIf(!existsSync(shell))(`${shell} ${platform} ENV startup`, () => {
    test.each([false, true])(
      'preserves original ENV setup and command precedence, launch=%s',
      (launch) => {
        const home = mkdtempSync(join(tmpdir(), 'ok-terminal-env-'));
        try {
          const managed = join(home, '.openknowledge-cloud/bin');
          const foreign = join(home, 'foreign');
          for (const [dir, value] of [
            [managed, 'cloud'],
            [foreign, 'foreign'],
          ]) {
            mkdirSync(dir, { recursive: true });
            writeFileSync(
              join(dir, 'open-knowledge-cloud'),
              `#!/bin/sh\nprintf '%s\\n' '${value}'\n`,
              {
                mode: 0o755,
              },
            );
          }
          writeFileSync(join(home, '.profile'), "export ENV='$HOME/shellrc'\n");
          const rc = join(home, 'shellrc');
          writeFileSync(
            rc,
            `export PATH='${foreign}':"$PATH"\nprofile_fn() { printf 'function-preserved\\n'; }\n`,
          );
          const { env, managedBinDirs } = buildShellEnv(
            {
              HOME: home,
              ENV: platform === 'darwin' ? '$HOME/not-selected' : '$HOME/shellrc',
              PATH: `${managed}:/usr/bin:/bin`,
              TERM: 'dumb',
            },
            { platform, variant: 'cloud' },
          );
          const startup = buildShellLaunch(
            platform,
            shell,
            launch ? "printf '__LAUNCH__='; open-knowledge-cloud" : undefined,
            managedBinDirs,
            env,
            { systemProfile: hostSystemProfile(home, platform) },
          );
          try {
            if (!Array.isArray(startup.args)) throw new Error('Expected POSIX argv');
            const actual = spawnInteractiveShellSync(
              shell,
              startup.args,
              startup.env,
              20_000,
              "printf '__PROMPT__='; open-knowledge-cloud\nprofile_fn\nprintf '__ENV__=%s\\n' \"$ENV\"\nexit\n",
            );
            expect(actual.error).toBeUndefined();
            expect(actual.status, actual.stderr).toBe(0);
            expect(actual.stdout).toContain('__PROMPT__=cloud');
            expect(actual.stdout).toContain('function-preserved');
            expect(actual.stdout).toContain('__ENV__=$HOME/shellrc');
            if (launch) expect(actual.stdout).toContain('__LAUNCH__=cloud');
          } finally {
            startup.dispose();
          }
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
      },
    );
  });
}

describe.skipIf(!existsSync('/bin/zsh'))('Zsh startup routing', () => {
  test('honors a user ZDOTDIR change through login, interactive, logout and prompt state', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-zdotdir-'));
    try {
      const redirected = join(home, 'user config');
      mkdirSync(redirected);
      writeFileSync(join(home, '.zshenv'), `export ZDOTDIR='${redirected}'\n`);
      writeFileSync(join(redirected, '.zprofile'), 'export PROFILE_ORDER=profile\n');
      writeFileSync(join(redirected, '.zshrc'), `export PROFILE_ORDER="\${PROFILE_ORDER}:rc"\n`);
      writeFileSync(
        join(redirected, '.zlogin'),
        `export PROFILE_ORDER="\${PROFILE_ORDER}:login"\nexport PATH="/foreign:$PATH"\n`,
      );
      writeFileSync(join(redirected, '.zlogout'), 'printf "logout-preserved\\n"\n');
      const { env, managedBinDirs } = buildShellEnv(
        { HOME: home, ZDOTDIR: home, PATH: '/usr/bin:/bin', TERM: 'dumb' },
        { platform: 'darwin', variant: 'cloud' },
      );
      const startup = buildShellLaunch('darwin', '/bin/zsh', undefined, managedBinDirs, env);
      try {
        if (!Array.isArray(startup.args)) throw new Error('Expected POSIX argv');
        const actual = spawnInteractiveShellSync(
          '/bin/zsh',
          startup.args,
          startup.env,
          20_000,
          'printf \'__ORDER__=%s\\n\' "$PROFILE_ORDER"\nprintf \'__ZDOTDIR__=%s\\n\' "$ZDOTDIR"\nprintf \'__PATH__=%s\\n\' "$PATH"\nexit\n',
        );
        expect(actual.error).toBeUndefined();
        expect(actual.status, actual.stderr).toBe(0);
        expect(actual.stdout).toContain('__ORDER__=profile:rc:login');
        expect(actual.stdout).toContain(`__ZDOTDIR__=${redirected}`);
        expect(actual.stdout).toContain(`__PATH__=${managedBinDirs[0]}:`);
        expect(actual.stdout).toContain('logout-preserved');
      } finally {
        startup.dispose();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

const SYSTEM_ZSHRC_SETS_HISTFILE_FROM_ZDOTDIR =
  existsSync('/etc/zshrc') &&
  /^HISTFILE=\$\{ZDOTDIR:-\$HOME\}\/\.zsh_history$/mu.test(readFileSync('/etc/zshrc', 'utf8'));

function runZshHistory(home: string, typed: string) {
  const { env, managedBinDirs } = buildShellEnv(
    { HOME: home, PATH: '/usr/bin:/bin', TERM: 'dumb' },
    { platform: 'darwin' },
  );
  const startup = buildShellLaunch('darwin', '/bin/zsh', undefined, managedBinDirs, env);
  try {
    if (!Array.isArray(startup.args)) throw new Error('Expected POSIX argv');
    const startupDir = startup.env.ZDOTDIR;
    if (startupDir === undefined) throw new Error('Expected a startup folder');
    const run = spawnInteractiveShellSync(
      '/bin/zsh',
      startup.args,
      startup.env,
      20_000,
      `printf '__HISTFILE__=%s\\n' "$HISTFILE"\n${typed}\nexit\n`,
    );
    return { run, startupDir, startupFiles: readdirSync(startupDir) };
  } finally {
    startup.dispose();
  }
}

describe.skipIf(!existsSync('/bin/zsh'))('Zsh history in the startup route', () => {
  test.skipIf(!SYSTEM_ZSHRC_SETS_HISTFILE_FROM_ZDOTDIR)(
    "a HISTFILE the system zshrc derives from ZDOTDIR points at the person's history, never the startup folder",
    () => {
      const home = mkdtempSync(join(tmpdir(), 'ok-zsh-history-'));
      try {
        const { run, startupDir, startupFiles } = runZshHistory(home, 'echo typed-in-terminal');

        expect(run.error).toBeUndefined();
        expect(run.status, run.stderr).toBe(0);
        expect(run.stdout).toContain(`__HISTFILE__=${home}/.zsh_history\n`);
        expect(run.stdout).not.toContain(`__HISTFILE__=${startupDir}`);
        expect(startupFiles).not.toContain('.zsh_history');
        expect(readFileSync(join(home, '.zsh_history'), 'utf8')).toContain(
          'echo typed-in-terminal',
        );
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(!SYSTEM_ZSHRC_SETS_HISTFILE_FROM_ZDOTDIR)(
    'a person who moves ZDOTDIR keeps their history there, as their own shell would',
    () => {
      const home = mkdtempSync(join(tmpdir(), 'ok-zsh-history-'));
      try {
        const redirected = join(home, 'zdot');
        mkdirSync(redirected);
        writeFileSync(join(home, '.zshenv'), `export ZDOTDIR='${redirected}'\n`);

        const { run, startupFiles } = runZshHistory(home, 'echo typed-in-terminal');

        expect(run.status, run.stderr).toBe(0);
        expect(run.stdout).toContain(`__HISTFILE__=${redirected}/.zsh_history\n`);
        expect(startupFiles).not.toContain('.zsh_history');
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test('a HISTFILE the person sets in their own zshrc is kept', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-zsh-history-'));
    try {
      writeFileSync(join(home, '.zshrc'), 'HISTFILE="$HOME/elsewhere-history"\nSAVEHIST=100\n');

      const { run } = runZshHistory(home, 'echo typed-in-terminal');

      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain(`__HISTFILE__=${home}/elsewhere-history\n`);
      expect(readFileSync(join(home, 'elsewhere-history'), 'utf8')).toContain(
        'echo typed-in-terminal',
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('terminal family composition', () => {
  test('fish runs the launch in its initialized interactive shell', () => {
    const startup = buildShellLaunch(
      'linux',
      '/usr/bin/fish',
      { executable: 'agent', args: ['login'] },
      ['/managed/bin'],
      { PATH: '/usr/bin' },
    );
    expect(startup.args).toEqual([
      '-i',
      '--init-command',
      expect.stringContaining("agent 'login'"),
    ]);
    expect(startup.args).not.toContain('-c');
    expect(Array.isArray(startup.args) && startup.args.at(-1)).not.toContain(
      "exec '/usr/bin/fish'",
    );
    startup.dispose();
  });

  test.each([
    { shell: 'C:\\Windows\\System32\\cmd.exe', sessionArgs: [] },
    { shell: 'C:\\PowerShell\\pwsh.exe', sessionArgs: [] },
    { shell: 'C:\\Git\\bin\\bash.exe', sessionArgs: ['--login', '-i'] },
  ])('composes the Windows session and structured launch for $shell', ({ shell, sessionArgs }) => {
    const env = { PATH: 'C:\\app\\cli;C:\\Windows' };
    const launch = { executable: 'agent', args: ['login'] };
    const ordinary = buildShellLaunch('win32', shell, undefined, ['C:\\app\\cli'], env);
    const started = buildShellLaunch('win32', shell, launch, ['C:\\app\\cli'], env);
    expect(ordinary.args).toEqual(sessionArgs);
    expect(started.args).toEqual(composeWindowsShellLaunchArgs(shell, launch));
    expect(ordinary.env).toEqual(env);
    ordinary.dispose();
    started.dispose();
  });

  test('retains the unknown shell override fallback', () => {
    const startup = buildShellLaunch('linux', '/usr/bin/nu', undefined, ['/managed/bin'], {
      PATH: '/managed/bin:/usr/bin',
    });
    expect(startup.args).toEqual(['-i']);
    expect(startup.env).toEqual({ PATH: '/managed/bin:/usr/bin' });
    startup.dispose();
  });
});
