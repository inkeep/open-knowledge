import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPosixCliLaunch,
  type TerminalLaunchCommand,
} from '@inkeep/openknowledge-core/handoff';
import { afterEach, describe, expect, test } from 'vitest';
import { cliProbeArgs, interpretClaudeProbe } from '../../src/main/claude-readiness.ts';
import { probeSpawnArgs } from '../../src/main/probe-spawn.ts';
import type { DesktopVariantName } from '../../src/shared/desktop-variant.ts';
import { shellCommandArgs } from '../../src/shared/terminal-shell.ts';
import { buildShellEnv, buildShellLaunch } from '../../src/utility/pty-host.ts';
import { capturedTails, spawnSyncBounded } from '../support/bounded-sync-spawn.test-helper.ts';
import { removeTempDirBestEffort } from '../support/temp-dir-cleanup.test-helper.ts';

const CSH_FAMILY = ['/bin/tcsh', '/bin/csh'];
const SHELLS = [...CSH_FAMILY, '/bin/zsh'];
const PLATFORM_ARGVS = ['darwin', 'linux'] as const;
const VARIANTS = ['stable', 'cloud'] as const satisfies readonly DesktopVariantName[];
const MANAGED_DIRS = ['one managed bin dir', 'no managed bin dir'] as const;

const STUB_CLI = 'ok-csh-test-agent';
const ARGV_START = 'ok-cli-argv-start';
const SHELL_ALIVE = 'ok-shell-alive';

const DONE_WHEN_PROMPT = [
  'Fix all:',
  "it's broken: !foo and !! cost $HOME and $PATH",
  'touch pwned-next-line',
  'run `touch pwned-tick` and $(touch pwned-subst)',
  'end',
].join('\n');

const SINGLE_CHARACTER_PROMPTS = [
  "it's fine",
  'see !foo and !! here',
  '!foo starts the line',
  'cost $HOME and `touch pwned-tick` and $(touch pwned-subst)',
  'ends in a backslash \\\ntouch pwned-after-backslash',
];

const LOGIN_ONLY_CLI = 'ok-csh-login-only-agent';
const SYSTEM_LOGIN_FOLDER_CLI = 'cksum';
const SYSTEM_LOGIN_FOLDER_CLI_PATH = `/usr/bin/${SYSTEM_LOGIN_FOLDER_CLI}`;

type PlatformArgv = (typeof PLATFORM_ARGVS)[number];
type ManagedDirs = (typeof MANAGED_DIRS)[number];

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeTempDirBestEffort(dir);
});

function writeArgvStub(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true });
  const stub = join(dir, name);
  writeFileSync(stub, `#!/bin/sh\n/usr/bin/printf '%s\\0' ${ARGV_START} "$@"\n`);
  chmodSync(stub, 0o755);
}

type CshStartupFile = '.tcshrc' | '.cshrc' | '.login';
type PathPrependScope =
  | 'always'
  | 'inside if ($?prompt)'
  | 'inside if ($?prompt), after reading $TERM'
  | 'inside if ($?loginsh)'
  | 'inside if ($?promptchars)';

const SCOPED_PATH_PREPEND: Record<PathPrependScope, (prepend: string) => string> = {
  always: (prepend) => `${prepend}\n`,
  'inside if ($?prompt)': (prepend) => `if ( $?prompt ) then\n${prepend}\nendif\n`,
  'inside if ($?prompt), after reading $TERM': (prepend) =>
    `if ( $?prompt ) then\nset ok_term = $TERM\n${prepend}\nendif\n`,
  'inside if ($?loginsh)': (prepend) => `if ( $?loginsh ) then\n${prepend}\nendif\n`,
  'inside if ($?promptchars)': (prepend) => `if ( $?promptchars ) then\n${prepend}\nendif\n`,
};

function startupFileBin(home: string, file: CshStartupFile): string {
  return join(home, `${file.slice(1)}-bin`);
}

function writeCshStartupFileAddingCli(
  home: string,
  file: CshStartupFile,
  cli: string,
  scope: PathPrependScope = 'always',
): void {
  const bin = startupFileBin(home, file);
  writeArgvStub(bin, cli);
  writeFileSync(join(home, file), SCOPED_PATH_PREPEND[scope](`set path = ( ${bin} $path )`));
}

interface CliAndHomeSetup {
  readonly cli?: string;
  readonly prepareHome?: (home: string) => void;
}

interface Session {
  readonly home: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly managedBinDirs: readonly string[];
}

function session(
  shell: string,
  platform: PlatformArgv,
  variant: DesktopVariantName,
  dirs: ManagedDirs,
): Session {
  const home = tempDir('ok-csh-home-');
  const cwd = tempDir('ok-csh-cwd-');
  const userBin = join(home, 'user-bin');
  const parentEnv = {
    PATH: dirs === 'no managed bin dir' ? `${userBin}:/usr/bin:/bin` : '/usr/bin:/bin',
    HOME: home,
    SHELL: shell,
    TERM: 'dumb',
    ENV: join(home, '.shrc'),
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    ZDOTDIR: home,
  };
  const built = buildShellEnv(parentEnv, { platform, variant });
  const managedBinDirs = dirs === 'one managed bin dir' ? built.managedBinDirs : [];
  writeArgvStub(managedBinDirs[0] ?? userBin, STUB_CLI);
  return { home, cwd, env: built.env, managedBinDirs };
}

function runTerminal(
  shell: string,
  platform: PlatformArgv,
  variant: DesktopVariantName,
  dirs: ManagedDirs,
  prompt: string | undefined,
  typed: string,
  setup: CliAndHomeSetup = {},
) {
  const s = session(shell, platform, variant, dirs);
  setup.prepareHome?.(s.home);
  const launch =
    prompt === undefined
      ? undefined
      : {
          ...buildPosixCliLaunch('claude', prompt, {
            mcpPreApprove: true,
            mcpServerName: 'open-knowledge',
          }),
          executable: setup.cli ?? STUB_CLI,
        };
  const startup = buildShellLaunch(platform, shell, launch, s.managedBinDirs, s.env);
  try {
    const args = typeof startup.args === 'string' ? [startup.args] : startup.args;
    const run = spawnSyncBounded(shell, args, {
      cwd: s.cwd,
      input: typed,
      detached: true,
      env: startup.env,
      timeoutMs: 20_000,
    });
    const created = readdirSync(s.cwd).filter((name) => name.startsWith('pwned-'));
    return { run, launch, created };
  } finally {
    startup.dispose();
  }
}

function wordsAfter(stdout: string, marker: string, count: number): string[] | null {
  const start = stdout.indexOf(`${marker}\0`);
  if (start < 0) return null;
  return stdout
    .slice(start + marker.length + 1)
    .split('\0')
    .slice(0, count);
}

const ALIVE_LINE = `/usr/bin/printf '%s\\0' ${SHELL_ALIVE} still-here\nexit\n`;

describe.skipIf(process.platform === 'win32')(
  'an agent CLI launch in a docked terminal whose login shell is in the csh family',
  () => {
    describe.for(SHELLS)('with %s as the login shell', (shell) => {
      describe.for(PLATFORM_ARGVS)('on the %s argv', (platform) => {
        describe.for(VARIANTS)('in the %s desktop', (variant) => {
          test.for(MANAGED_DIRS)(
            'hands the CLI a multi-line prompt with quote, bang and dollar as one argument with %s',
            (dirs, ctx) => {
              ctx.skip(!existsSync(shell), `${shell} is not installed`);
              const { run, launch, created } = runTerminal(
                shell,
                platform,
                variant,
                dirs,
                DONE_WHEN_PROMPT,
                '',
              );
              expect(
                wordsAfter(run.stdout, ARGV_START, launch?.args.length ?? 0),
                capturedTails(run),
              ).toEqual(launch?.args);
              expect(launch?.args.at(-1)).toBe(DONE_WHEN_PROMPT);
              expect(created).toEqual([]);
            },
          );
        });

        test.for(SINGLE_CHARACTER_PROMPTS)(
          'hands the CLI the prompt %j as one argument',
          (prompt, ctx) => {
            ctx.skip(!existsSync(shell), `${shell} is not installed`);
            const { run, launch, created } = runTerminal(
              shell,
              platform,
              'stable',
              'one managed bin dir',
              prompt,
              '',
            );
            expect(
              wordsAfter(run.stdout, ARGV_START, launch?.args.length ?? 0),
              capturedTails(run),
            ).toEqual(launch?.args);
            expect(created).toEqual([]);
          },
        );

        test('leaves the person in their interactive shell after the CLI exits', (ctx) => {
          ctx.skip(!existsSync(shell), `${shell} is not installed`);
          const { run } = runTerminal(
            shell,
            platform,
            'stable',
            'one managed bin dir',
            'one line',
            ALIVE_LINE,
          );
          expect(wordsAfter(run.stdout, ARGV_START, 1), capturedTails(run)).not.toBeNull();
          expect(wordsAfter(run.stdout, SHELL_ALIVE, 1), capturedTails(run)).toEqual([
            'still-here',
          ]);
        });

        test.for(VARIANTS)(
          'opens a plain terminal that runs what is typed in the %s desktop',
          (variant, ctx) => {
            ctx.skip(!existsSync(shell), `${shell} is not installed`);
            const { run } = runTerminal(
              shell,
              platform,
              variant,
              'one managed bin dir',
              undefined,
              ALIVE_LINE,
            );
            expect(wordsAfter(run.stdout, SHELL_ALIVE, 1), capturedTails(run)).toEqual([
              'still-here',
            ]);
          },
        );
      });
    });
  },
);

type ForwardEnv = (env: Readonly<Record<string, string>>) => Record<string, string>;

function runPreflight(
  shell: string,
  platform: PlatformArgv,
  installed: boolean,
  setup: CliAndHomeSetup & { readonly homeName?: string; readonly forwardEnv?: ForwardEnv } = {},
) {
  const home =
    setup.homeName === undefined
      ? tempDir('ok-csh-preflight-home-')
      : join(tempDir('ok-csh-preflight-home-'), setup.homeName);
  mkdirSync(home, { recursive: true });
  setup.prepareHome?.(home);
  const options = { platform, home };
  const { args, env } = probeSpawnArgs(
    shell,
    cliProbeArgs(setup.cli ?? STUB_CLI, platform),
    options,
  );
  if (installed) {
    const [managed] = buildShellEnv({ HOME: home }, { platform }).managedBinDirs;
    if (managed === undefined) throw new Error('no managed bin dir for a resolvable home');
    writeArgvStub(managed, STUB_CLI);
  }
  const run = spawnSyncBounded(shell, [...args], {
    cwd: home,
    input: '',
    detached: true,
    env: (setup.forwardEnv ?? ((all) => ({ ...all })))({
      PATH: '/usr/bin:/bin',
      HOME: home,
      ZDOTDIR: home,
      ...env,
    }),
    timeoutMs: 20_000,
  });
  return { run, readiness: interpretClaudeProbe(run.status) };
}

describe.skipIf(process.platform === 'win32')(
  'the agent CLI preflight through a csh-family login shell',
  () => {
    describe.for(SHELLS)('with %s as the login shell', (shell) => {
      test.for(PLATFORM_ARGVS)(
        'reports the CLI present when it is in the managed bin dir, on the %s argv',
        (platform, ctx) => {
          ctx.skip(!existsSync(shell), `${shell} is not installed`);
          const { run, readiness } = runPreflight(shell, platform, true);
          expect(readiness, capturedTails(run)).toBe('present');
        },
      );

      test.for(PLATFORM_ARGVS)(
        'reports the CLI not found when it is absent, on the %s argv',
        (platform, ctx) => {
          ctx.skip(!existsSync(shell), `${shell} is not installed`);
          const { run, readiness } = runPreflight(shell, platform, false);
          expect(readiness, capturedTails(run)).toBe('not-found');
        },
      );

      describe.for(PLATFORM_ARGVS)('on the %s argv, with a bang in the home path', (platform) => {
        test('reports the CLI present when it is in the managed bin dir', (ctx) => {
          ctx.skip(!existsSync(shell), `${shell} is not installed`);
          const { run, readiness } = runPreflight(shell, platform, true, { homeName: 'a!b' });
          expect(readiness, capturedTails(run)).toBe('present');
        });

        test('reports the CLI not found when it is absent', (ctx) => {
          ctx.skip(!existsSync(shell), `${shell} is not installed`);
          const { run, readiness } = runPreflight(shell, platform, false, { homeName: 'a!b' });
          expect(readiness, capturedTails(run)).toBe('not-found');
        });
      });
    });
  },
);

const LAUNCH_VARIABLE = 'OK_CSH_LAUNCH_VARIABLE';
const LAUNCH_VARIABLE_VALUE = "it's $HOME and !foo";
const LAUNCH_TRANSPORT_PREFIX = 'OK_TERMINAL_LAUNCH_';
const SHELL_ENV_START = 'ok-shell-env-start';

function writeEnvStub(dir: string, name: string): void {
  const stub = join(dir, name);
  writeFileSync(
    stub,
    `#!/bin/sh\n/usr/bin/printf '%s\\0' ${ARGV_START} "\${${LAUNCH_VARIABLE}-unset}"\n`,
  );
  chmodSync(stub, 0o755);
}

function entriesAfter(stdout: string, marker: string): string[] | null {
  const start = stdout.indexOf(`${marker}\0`);
  if (start < 0) return null;
  return stdout.slice(start + marker.length + 1).split('\0');
}

describe.skipIf(process.platform === 'win32')(
  'an agent CLI launch that carries its own environment through a csh-family login shell',
  () => {
    describe.for(SHELLS)('with %s as the login shell', (shell) => {
      test.for(PLATFORM_ARGVS)(
        'hands the variable to the CLI and leaves no launch slot in the shell that follows, on the %s argv',
        (platform, ctx) => {
          ctx.skip(!existsSync(shell), `${shell} is not installed`);
          const s = session(shell, platform, 'stable', 'one managed bin dir');
          const [managed] = s.managedBinDirs;
          if (managed === undefined) throw new Error('no managed bin dir for a resolvable home');
          writeEnvStub(managed, STUB_CLI);
          const launch: TerminalLaunchCommand = {
            executable: STUB_CLI,
            args: ['login'],
            env: { [LAUNCH_VARIABLE]: LAUNCH_VARIABLE_VALUE },
          };
          const startup = buildShellLaunch(platform, shell, launch, s.managedBinDirs, s.env);
          try {
            const args = typeof startup.args === 'string' ? [startup.args] : startup.args;
            const run = spawnSyncBounded(shell, args, {
              cwd: s.cwd,
              input: `/usr/bin/printf '%s\\0' ${SHELL_ENV_START}\n/usr/bin/env -0\nexit\n`,
              detached: true,
              env: startup.env,
              timeoutMs: 20_000,
            });
            expect(wordsAfter(run.stdout, ARGV_START, 1), capturedTails(run)).toEqual([
              LAUNCH_VARIABLE_VALUE,
            ]);
            const shellEnv = entriesAfter(run.stdout, SHELL_ENV_START);
            expect(
              shellEnv?.some((entry) => entry.startsWith('HOME=')),
              capturedTails(run),
            ).toBe(true);
            expect(shellEnv?.filter((entry) => entry.startsWith(LAUNCH_TRANSPORT_PREFIX))).toEqual(
              [],
            );
          } finally {
            startup.dispose();
          }
        },
      );
    });
  },
);

const LOST_LAUNCH_SCRIPTS: Record<string, ForwardEnv> = {
  'drops the launch script from the environment': ({
    OK_TERMINAL_LAUNCH_SCRIPT: _dropped,
    ...rest
  }) => rest,
  'empties the launch script': (env) => ({ ...env, OK_TERMINAL_LAUNCH_SCRIPT: '' }),
};

describe.skipIf(process.platform === 'win32')(
  'the agent CLI preflight through a csh-family login shell whose wrapper loses the launch script',
  () => {
    describe.for(CSH_FAMILY)('with %s as the login shell', (shell) => {
      describe.for(PLATFORM_ARGVS)('on the %s argv', (platform) => {
        test.for(Object.keys(LOST_LAUNCH_SCRIPTS))(
          'reports an installed CLI not found when the wrapper %s',
          (loss, ctx) => {
            ctx.skip(!existsSync(shell), `${shell} is not installed`);
            const { run, readiness } = runPreflight(shell, platform, true, {
              forwardEnv: LOST_LAUNCH_SCRIPTS[loss],
            });
            expect(readiness, capturedTails(run)).toBe('not-found');
          },
        );
      });
    });
  },
);

describe.skipIf(process.platform === 'win32')(
  'csh-family startup files read on the way to an agent CLI',
  () => {
    describe.for(CSH_FAMILY)('with %s as the login shell', (shell) => {
      test('the preflight reports a CLI present when only ~/.login puts its folder on PATH, on the darwin argv', (ctx) => {
        ctx.skip(!existsSync(shell), `${shell} is not installed`);
        const { run, readiness } = runPreflight(shell, 'darwin', false, {
          cli: LOGIN_ONLY_CLI,
          prepareHome: (home) => writeCshStartupFileAddingCli(home, '.login', LOGIN_ONLY_CLI),
        });
        expect(readiness, capturedTails(run)).toBe('present');
      });

      test('the preflight reports a CLI not found when only ~/.login puts its folder on PATH, on the linux argv, which is not a login shell', (ctx) => {
        ctx.skip(!existsSync(shell), `${shell} is not installed`);
        const { run, readiness } = runPreflight(shell, 'linux', false, {
          cli: LOGIN_ONLY_CLI,
          prepareHome: (home) => writeCshStartupFileAddingCli(home, '.login', LOGIN_ONLY_CLI),
        });
        expect(readiness, capturedTails(run)).toBe('not-found');
      });

      test('the preflight reports a CLI present when ~/.tcshrc puts its folder on PATH inside if ($?prompt), on the darwin argv', (ctx) => {
        ctx.skip(!existsSync(shell), `${shell} is not installed`);
        const { run, readiness } = runPreflight(shell, 'darwin', false, {
          cli: LOGIN_ONLY_CLI,
          prepareHome: (home) =>
            writeCshStartupFileAddingCli(home, '.tcshrc', LOGIN_ONLY_CLI, 'inside if ($?prompt)'),
        });
        expect(readiness, capturedTails(run)).toBe('present');
      });

      test('the preflight reports a CLI present when ~/.tcshrc puts its folder on PATH inside if ($?loginsh), on the darwin argv', (ctx) => {
        ctx.skip(!existsSync(shell), `${shell} is not installed`);
        const { run, readiness } = runPreflight(shell, 'darwin', false, {
          cli: LOGIN_ONLY_CLI,
          prepareHome: (home) =>
            writeCshStartupFileAddingCli(home, '.tcshrc', LOGIN_ONLY_CLI, 'inside if ($?loginsh)'),
        });
        expect(readiness, capturedTails(run)).toBe('present');
      });

      test('the preflight reports a CLI present when ~/.tcshrc reads $TERM inside if ($?prompt) before putting its folder on PATH, with no TERM in the environment, on the darwin argv', (ctx) => {
        ctx.skip(!existsSync(shell), `${shell} is not installed`);
        const { run, readiness } = runPreflight(shell, 'darwin', false, {
          cli: LOGIN_ONLY_CLI,
          prepareHome: (home) =>
            writeCshStartupFileAddingCli(
              home,
              '.tcshrc',
              LOGIN_ONLY_CLI,
              'inside if ($?prompt), after reading $TERM',
            ),
        });
        expect(readiness, capturedTails(run)).toBe('present');
      });

      test('the launch hands the prompt to a CLI that only ~/.login puts on PATH, on the darwin argv', (ctx) => {
        ctx.skip(!existsSync(shell), `${shell} is not installed`);
        const { run, launch, created } = runTerminal(
          shell,
          'darwin',
          'stable',
          'one managed bin dir',
          DONE_WHEN_PROMPT,
          '',
          {
            cli: LOGIN_ONLY_CLI,
            prepareHome: (home) => writeCshStartupFileAddingCli(home, '.login', LOGIN_ONLY_CLI),
          },
        );
        expect(
          wordsAfter(run.stdout, ARGV_START, launch?.args.length ?? 0),
          capturedTails(run),
        ).toEqual(launch?.args);
        expect(created).toEqual([]);
      });

      test.for(PLATFORM_ARGVS)(
        'the launch runs the CLI from the folder ~/.tcshrc prepends over a same-named one in a system login folder, on the %s argv',
        (platform, ctx) => {
          ctx.skip(!existsSync(shell), `${shell} is not installed`);
          ctx.skip(
            !existsSync(SYSTEM_LOGIN_FOLDER_CLI_PATH),
            `${SYSTEM_LOGIN_FOLDER_CLI_PATH} is not installed`,
          );
          const { run, launch } = runTerminal(
            shell,
            platform,
            'stable',
            'one managed bin dir',
            'one line',
            '',
            {
              cli: SYSTEM_LOGIN_FOLDER_CLI,
              prepareHome: (home) =>
                writeCshStartupFileAddingCli(home, '.tcshrc', SYSTEM_LOGIN_FOLDER_CLI),
            },
          );
          expect(
            wordsAfter(run.stdout, ARGV_START, launch?.args.length ?? 0),
            capturedTails(run),
          ).toEqual(launch?.args);
        },
      );
    });
  },
);

const PATH_START = 'ok-path-start';
const PRINT_PATH = `/usr/bin/printf '%s\\0' ${PATH_START} "$PATH"`;
const STARTING_PATH = '/usr/bin:/bin';

interface LoginPathFixture {
  readonly files: readonly (readonly [CshStartupFile, PathPrependScope])[];
  readonly readByLogin: readonly CshStartupFile[];
  readonly hostPremise?: string;
}

const LOGIN_PATH_FIXTURES: Record<string, LoginPathFixture> = {
  'no startup file of its own': {
    files: [],
    readByLogin: [],
    hostPremise: 'the system login files on this host leave PATH as it was',
  },
  '~/.tcshrc and ~/.login': {
    files: [
      ['.tcshrc', 'always'],
      ['.login', 'always'],
    ],
    readByLogin: ['.tcshrc', '.login'],
  },
  'only ~/.cshrc': { files: [['.cshrc', 'always']], readByLogin: ['.cshrc'] },
  'both ~/.tcshrc and ~/.cshrc': {
    files: [
      ['.tcshrc', 'always'],
      ['.cshrc', 'always'],
    ],
    readByLogin: ['.tcshrc'],
  },
  '~/.tcshrc reading a variable /etc/csh.cshrc sets': {
    files: [['.tcshrc', 'inside if ($?promptchars)']],
    readByLogin: ['.tcshrc'],
    hostPremise: "this host's /etc/csh.cshrc sets no promptchars",
  },
};

function pathPrintedBy(shell: string, args: readonly string[], input: string, home: string) {
  const run = spawnSyncBounded(shell, [...args], {
    cwd: home,
    input,
    detached: true,
    env: { PATH: STARTING_PATH, HOME: home, TERM: 'dumb' },
    timeoutMs: 20_000,
  });
  return { run, path: wordsAfter(run.stdout, PATH_START, 1)?.[0] };
}

describe.skipIf(process.platform === 'win32')(
  'the csh-family startup text on the darwin argv, against the PATH a login shell builds in the same home',
  () => {
    describe.for(CSH_FAMILY)('with %s as the login shell', (shell) => {
      test.for(Object.keys(LOGIN_PATH_FIXTURES))('builds the same PATH with %s', (name, ctx) => {
        ctx.skip(!existsSync(shell), `${shell} is not installed`);
        const fixture = LOGIN_PATH_FIXTURES[name];
        if (fixture === undefined) throw new Error(`no fixture named ${name}`);
        const home = tempDir('ok-csh-login-path-home-');
        for (const [file, scope] of fixture.files) {
          writeCshStartupFileAddingCli(home, file, STUB_CLI, scope);
        }
        const login = pathPrintedBy(shell, ['-l'], `${PRINT_PATH}\nexit\n`, home);
        if (login.path === undefined) throw new Error(capturedTails(login.run));
        const loginEntries = login.path.split(':');
        const premiseHolds =
          login.path !== STARTING_PATH &&
          fixture.files.every(
            ([file]) =>
              loginEntries.includes(startupFileBin(home, file)) ===
              fixture.readByLogin.includes(file),
          );
        if (fixture.hostPremise !== undefined) ctx.skip(!premiseHolds, fixture.hostPremise);
        expect(premiseHolds, `${login.path}\n${capturedTails(login.run)}`).toBe(true);
        const startup = pathPrintedBy(
          shell,
          shellCommandArgs('darwin', shell, PRINT_PATH),
          '',
          home,
        );
        expect(startup.path, capturedTails(startup.run)).toBe(login.path);
      });
    });
  },
);

const DROP_BACK_START = 'ok-drop-back-shell-start';

function writeDropBackShellStub(path: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n/usr/bin/printf '%s\\0' ${DROP_BACK_START} "$@"\n`);
  chmodSync(path, 0o755);
}

describe.skipIf(process.platform === 'win32')(
  'a csh-family agent CLI launch, with its fixed command text run by /bin/sh in place of csh',
  () => {
    test.for(PLATFORM_ARGVS)(
      'gives csh only flags it accepts, hands the CLI the prompt, and drops back into a csh at a path with a space and a quote, on the %s argv',
      (platform) => {
        const root = tempDir('ok-csh-portable-');
        const shell = join(root, 'odd path', "o'k", 'tcsh');
        writeDropBackShellStub(shell);
        const managed = join(root, 'managed-bin');
        writeArgvStub(managed, STUB_CLI);
        const launch: TerminalLaunchCommand = {
          ...buildPosixCliLaunch('claude', DONE_WHEN_PROMPT),
          executable: STUB_CLI,
        };
        const startup = buildShellLaunch(platform, shell, launch, [managed], {
          PATH: '/usr/bin:/bin',
          HOME: root,
        });
        try {
          const args = typeof startup.args === 'string' ? [startup.args] : startup.args;
          expect(args.slice(0, -1)).toEqual(
            platform === 'linux' ? ['-i', '-c'] : ['-f', '-i', '-c'],
          );
          const command = args.at(-1)?.split('\n').at(-1);
          if (command === undefined) throw new Error('a launch with no command text');
          const run = spawnSyncBounded('/bin/sh', ['-c', command], {
            cwd: root,
            input: '',
            detached: true,
            env: startup.env,
            timeoutMs: 20_000,
          });
          expect(
            wordsAfter(run.stdout, ARGV_START, launch.args.length),
            capturedTails(run),
          ).toEqual(launch.args);
          expect(wordsAfter(run.stdout, DROP_BACK_START, 2), capturedTails(run)).toEqual([
            platform === 'linux' ? '-i' : '-l',
            '',
          ]);
        } finally {
          startup.dispose();
        }
      },
    );
  },
);

function fixedCommandText(args: string | readonly string[]): string {
  const command = (typeof args === 'string' ? args : args.at(-1))?.split('\n').at(-1);
  if (command === undefined) throw new Error('a launch with no command text');
  return command;
}

describe.skipIf(process.platform === 'win32')(
  'a csh-family agent CLI probe and launch, run by /bin/sh after startup left only the agent folder on PATH',
  () => {
    test.for(PLATFORM_ARGVS)(
      'the preflight reports the CLI present, on the %s argv',
      (platform) => {
        const home = tempDir('ok-csh-agent-only-path-home-');
        const [managed] = buildShellEnv({ HOME: home }, { platform }).managedBinDirs;
        if (managed === undefined) throw new Error('no managed bin dir for a resolvable home');
        writeArgvStub(managed, STUB_CLI);
        const { args, env } = probeSpawnArgs('/bin/tcsh', cliProbeArgs(STUB_CLI, platform), {
          platform,
          home,
        });
        const run = spawnSyncBounded('/bin/sh', ['-c', fixedCommandText(args)], {
          cwd: home,
          input: '',
          detached: true,
          env: { HOME: home, ...env, PATH: managed },
          timeoutMs: 20_000,
        });
        expect(interpretClaudeProbe(run.status), capturedTails(run)).toBe('present');
      },
    );

    test.for(PLATFORM_ARGVS)(
      'the launch hands the CLI the prompt and drops back into the shell, on the %s argv',
      (platform) => {
        const root = tempDir('ok-csh-agent-only-path-');
        const shell = join(root, 'shell', 'tcsh');
        writeDropBackShellStub(shell);
        const managed = join(root, 'managed-bin');
        writeArgvStub(managed, STUB_CLI);
        const launch: TerminalLaunchCommand = {
          ...buildPosixCliLaunch('claude', DONE_WHEN_PROMPT),
          executable: STUB_CLI,
        };
        const startup = buildShellLaunch(platform, shell, launch, [managed], {
          PATH: '/usr/bin:/bin',
          HOME: root,
        });
        try {
          const run = spawnSyncBounded('/bin/sh', ['-c', fixedCommandText(startup.args)], {
            cwd: root,
            input: '',
            detached: true,
            env: { ...startup.env, PATH: managed },
            timeoutMs: 20_000,
          });
          expect(
            wordsAfter(run.stdout, ARGV_START, launch.args.length),
            capturedTails(run),
          ).toEqual(launch.args);
          expect(wordsAfter(run.stdout, DROP_BACK_START, 2), capturedTails(run)).toEqual([
            platform === 'linux' ? '-i' : '-l',
            '',
          ]);
        } finally {
          startup.dispose();
        }
      },
    );
  },
);
