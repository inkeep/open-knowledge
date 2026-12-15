import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPosixCliLaunch,
  quoteDroppedTerminalPath,
  type TerminalLaunchCommand,
} from '@inkeep/openknowledge-core/handoff';
import { afterEach, describe, expect, test } from 'vitest';
import { interactiveShellArgs } from '../../src/shared/terminal-shell.ts';
import { buildShellArgs } from '../../src/utility/pty-host.ts';
import { capturedTails, spawnSyncBounded } from '../support/bounded-sync-spawn.test-helper.ts';
import { removeTempDirBestEffort } from '../support/temp-dir-cleanup.test-helper.ts';

const PRINTF = '/usr/bin/printf';
const ARGV_START = 'ok-launch-argv-start';

const HOSTILE_PROMPT = [
  "fish: x\\'(touch pwned-fish)\\'",
  'posix: $(touch pwned-posix) `touch pwned-tick`',
  "quote: '; touch pwned-quote #",
  'backslashes: \\\\ \\n \\',
  'control: a\u0003b',
].join('\n');

const SHELL_CANDIDATES = [
  '/bin/sh',
  '/bin/bash',
  '/bin/zsh',
  '/usr/bin/fish',
  '/usr/local/bin/fish',
  '/opt/homebrew/bin/fish',
];

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeTempDirBestEffort(dir);
});

function writeProbeAliases(home: string): void {
  const posixAlias = `alias okprobe=${PRINTF}\n`;
  for (const rc of ['.bashrc', '.bash_profile', '.profile', '.shrc', '.zshrc']) {
    writeFileSync(join(home, rc), posixAlias);
  }
  mkdirSync(join(home, 'fish'), { recursive: true });
  writeFileSync(join(home, 'fish', 'config.fish'), `alias okprobe ${PRINTF}\n`);
}

function runLaunch(shell: string, launch: TerminalLaunchCommand) {
  const cwd = tempDir('ok-posix-launch-cwd-');
  const home = tempDir('ok-posix-launch-home-');
  writeProbeAliases(home);
  const run = spawnSyncBounded(shell, buildShellArgs(process.platform, shell, launch, []), {
    cwd,
    input: '',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: home,
      ENV: join(home, '.shrc'),
      XDG_CONFIG_HOME: home,
      XDG_DATA_HOME: home,
      ZDOTDIR: home,
    },
    timeoutMs: 20_000,
  });
  return { cwd, run };
}

function receivedArgv(stdout: string, count: number): string[] | null {
  const start = stdout.indexOf(`${ARGV_START}\0`);
  if (start < 0) return null;
  return stdout
    .slice(start + ARGV_START.length + 1)
    .split('\0')
    .slice(0, count);
}

describe.skipIf(process.platform === 'win32' || !existsSync(PRINTF))(
  'a POSIX agent CLI launch run through the real login shell',
  () => {
    test.for(SHELL_CANDIDATES)(
      '%s hands the CLI the prompt as one argument and runs nothing in it',
      (shell, ctx) => {
        ctx.skip(!existsSync(shell), `${shell} is not installed`);
        const launch = buildPosixCliLaunch('claude', HOSTILE_PROMPT, {
          mcpPreApprove: true,
          mcpServerName: 'open-knowledge',
        });
        const { cwd, run } = runLaunch(shell, {
          executable: PRINTF,
          args: ['%s\\0', ARGV_START, ...launch.args],
        });

        const received = receivedArgv(run.stdout, launch.args.length);
        expect(received, capturedTails(run)).toEqual(launch.args);
        expect(received?.at(-1)).toContain("x\\'(touch pwned-fish)\\'");
        expect(readdirSync(cwd).filter((name) => name.startsWith('pwned-'))).toEqual([]);
      },
    );

    test.for(SHELL_CANDIDATES)(
      '%s still resolves an alias for the CLI command name',
      (shell, ctx) => {
        ctx.skip(!existsSync(shell), `${shell} is not installed`);
        const { run } = runLaunch(shell, {
          executable: 'okprobe',
          args: ['%s\\0', ARGV_START, 'hello world'],
        });

        expect(receivedArgv(run.stdout, 1), capturedTails(run)).toEqual(['hello world']);
      },
    );
  },
);

const DROP_FAMILIES = ['posix', 'fish'] as const;

const DROPPED_PATHS = [
  "/Users/me/Downloads/x\\'(touch pwned-fish)\\'.md",
  "/Users/me/Downloads/x\\'$(touch pwned-posix)\\'.md",
  '/Users/me/Downloads/$(touch pwned-subst).md',
  '/Users/me/Downloads/`touch pwned-tick`.md',
  "/Users/me/Downloads/'; touch pwned-quote #.md",
  "/Users/me/Down loads/it's a \\ back\\\\slash\\n file\\",
  "/Users/me/Downloads/'\\''\\\\''.md",
  '/Users/me/Downloads/$HOME ~ *.md {a,b} [c] ? %s.md',
  "/Users/me/Downloads/again !! last !$ quoted '!!' \\!!.md",
];

const SEED_COMMAND = 'true seed-word';

function typeAtInteractivePrompt(shell: string, typed: string) {
  const cwd = tempDir('ok-path-drop-cwd-');
  const home = tempDir('ok-path-drop-home-');
  const typedLines = join(home, 'typed-lines');
  writeFileSync(typedLines, `${SEED_COMMAND}\n${PRINTF} '%s\\0' ${ARGV_START} ${typed}\nexit\n`);
  const stdin = openSync(typedLines, 'r');
  try {
    const run = spawnSyncBounded(shell, [...interactiveShellArgs(process.platform)], {
      cwd,
      stdio: [stdin, 'pipe', 'pipe'],
      detached: true,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: home,
        ENV: join(home, '.shrc'),
        XDG_CONFIG_HOME: home,
        XDG_DATA_HOME: home,
        ZDOTDIR: home,
      },
      timeoutMs: 20_000,
    });
    const start = run.stdout.indexOf(`${ARGV_START}\0`);
    const received =
      start < 0
        ? null
        : run.stdout
            .slice(start + ARGV_START.length + 1)
            .split('\0')
            .slice(0, -1);
    const created = readdirSync(cwd).filter((name) => name.startsWith('pwned-'));
    return { run, received, created };
  } finally {
    closeSync(stdin);
  }
}

function typedDrop(family: (typeof DROP_FAMILIES)[number], paths: readonly string[]): string {
  return `${paths
    .map((path) => {
      const quoted = quoteDroppedTerminalPath(family, path);
      if (quoted === null) throw new Error(`the ${family} family refused ${path}`);
      return quoted;
    })
    .join(' ')} `;
}

describe.skipIf(process.platform === 'win32' || !existsSync(PRINTF))(
  'a dropped file path typed at a real interactive shell prompt',
  () => {
    describe.for(SHELL_CANDIDATES)('read by %s', (shell) => {
      describe.for(DROP_FAMILIES)('quoted for a %s login shell', (family) => {
        test.for(DROPPED_PATHS)('arrives as the one literal word %s', (path, ctx) => {
          ctx.skip(!existsSync(shell), `${shell} is not installed`);
          const { run, received, created } = typeAtInteractivePrompt(
            shell,
            typedDrop(family, [path]),
          );
          expect(received, capturedTails(run)).toEqual([path]);
          expect(created).toEqual([]);
        });

        test('arrives as one word per path in a multi-file drop', (ctx) => {
          ctx.skip(!existsSync(shell), `${shell} is not installed`);
          const { run, received, created } = typeAtInteractivePrompt(
            shell,
            typedDrop(family, DROPPED_PATHS),
          );
          expect(received, capturedTails(run)).toEqual(DROPPED_PATHS);
          expect(created).toEqual([]);
        });
      });
    });

    test.for(['/bin/bash', '/bin/zsh'])(
      '%s expands history in the typed line, so the !! rows above can fail',
      (shell, ctx) => {
        ctx.skip(!existsSync(shell), `${shell} is not installed`);
        const { run, received } = typeAtInteractivePrompt(shell, 'X!!Y');
        expect(received, capturedTails(run)).toEqual(['Xtrue', 'seed-wordY']);
      },
    );
  },
);
