import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'vitest';

const CLI_PACKAGE_ROOT = dirname(import.meta.dirname);
const REPORT_SHARE_OF_CASE_BUDGET = 10;
const OUTPUT_TAIL_CHARACTERS = 2_000;

let caseBudget: { timeoutMs: number; endsAt: number } | undefined;

beforeEach(({ task }) => {
  caseBudget = { timeoutMs: task.timeout, endsAt: performance.now() + task.timeout };
});

function traceLabel(wait: string) {
  const caseName = expect.getState().currentTestName;
  return `[cli.test.ts] worker=${process.pid} case=${JSON.stringify(caseName)} wait=${JSON.stringify(wait)}`;
}

function traceWait<T>(wait: string, run: () => T) {
  const label = traceLabel(wait);
  writeSync(2, `${label} start\n`);
  const result = run();
  writeSync(2, `${label} end returned\n`);
  return result;
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function outputTail(chunks: readonly Buffer[]) {
  const text = Buffer.concat(chunks).toString();
  return text.length > OUTPUT_TAIL_CHARACTERS ? `...${text.slice(-OUTPUT_TAIL_CHARACTERS)}` : text;
}

function linuxThreads(pid: number | undefined) {
  if (process.platform !== 'linux') return `not read: no /proc on ${process.platform}`;
  const tasks = `/proc/${pid}/task`;
  let threadIds: string[];
  try {
    threadIds = readdirSync(tasks);
  } catch (error) {
    return `unreadable: ${messageOf(error)}`;
  }
  return threadIds
    .map((threadId) => {
      try {
        const stat = readFileSync(`${tasks}/${threadId}/stat`, 'utf8');
        const nameEnd = stat.lastIndexOf(')');
        const name = stat.slice(stat.indexOf('(') + 1, nameEnd);
        const state = stat.slice(nameEnd + 2, nameEnd + 3);
        const waitChannel = readFileSync(`${tasks}/${threadId}/wchan`, 'utf8');
        const children = readFileSync(`${tasks}/${threadId}/children`, 'utf8').trim();
        return `${threadId} ${name} ${state} wchan=${waitChannel}${children ? ` children=${children}` : ''}`;
      } catch (error) {
        return `${threadId} unreadable: ${messageOf(error)}`;
      }
    })
    .join('; ');
}

async function traceCliSpawn(
  site: string,
  command: string,
  options: {
    cmd: readonly [string, ...string[]];
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeout?: number;
  },
) {
  const label = traceLabel(`${site}: spawn (${command})`);
  if (caseBudget === undefined) throw new Error(`${label}: no case budget is recorded`);
  const { timeoutMs, endsAt } = caseBudget;
  const reserveMs = timeoutMs / REPORT_SHARE_OF_CASE_BUDGET;
  const boundMs = Math.floor(
    Math.min(options.timeout ?? Number.POSITIVE_INFINITY, endsAt - reserveMs - performance.now()),
  );
  if (!(boundMs > 0)) {
    throw new Error(`${label} was not started: the case's ${timeoutMs} ms budget has no time left`);
  }
  writeSync(2, `${label} start bound=${boundMs}ms\n`);
  const startedAt = performance.now();
  const [file, ...args] = options.cmd;
  const child = spawn(file, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  writeSync(2, `${label} spawned pid=${child.pid}\n`);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
  const closed = new Promise<'closed'>((resolve, reject) => {
    child.on('error', reject);
    child.once('close', () => resolve('closed'));
  });
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => resolve('expired'), boundMs);
  });
  try {
    if ((await Promise.race([closed, expired])) === 'closed') {
      writeSync(2, `${label} end exitCode=${child.exitCode} signal=${child.signalCode}\n`);
      return {
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
        exitCode: child.exitCode,
        signalCode: child.signalCode,
      };
    }
  } finally {
    clearTimeout(timer);
  }

  const elapsedMs = Math.round(performance.now() - startedAt);
  const exited = child.exitCode !== null || child.signalCode !== null;
  const exit =
    child.signalCode === null
      ? `exited with code ${child.exitCode}`
      : `was ended by signal ${child.signalCode}`;
  const openStreams = [
    child.stdout.readableEnded ? undefined : 'stdout',
    child.stderr.readableEnded ? undefined : 'stderr',
  ].filter((stream) => stream !== undefined);
  const state = !exited
    ? 'was still running'
    : openStreams.length > 0
      ? `${exit}, but its ${openStreams.join(' and ')} stayed open, so another process still held ${openStreams.length > 1 ? 'them' : 'it'}`
      : `${exit} and its stdout and stderr closed, but the wait did not complete`;
  const threads = linuxThreads(child.pid);
  let ending = '';
  if (!exited) {
    child.kill('SIGKILL');
    const drainMs = reserveMs / 2;
    const ended = await Promise.race([
      once(child, 'exit').then(() => true),
      delay(drainMs).then(() => false),
    ]);
    ending = ended
      ? ` It was then sent SIGKILL and was ended by signal ${child.signalCode}.`
      : ` It was then sent SIGKILL and had not exited ${drainMs} ms later.`;
  }
  child.stdout.destroy();
  child.stderr.destroy();
  writeSync(2, `${label} failed: the child (pid ${child.pid}) ${state}\n`);
  throw new Error(
    [
      `${label} did not complete within ${elapsedMs} ms (its bound was ${boundMs} ms of the case's ${timeoutMs} ms budget): the child (pid ${child.pid}) ${state}.${ending}`,
      `threads: ${threads}`,
      `stdout so far:\n${outputTail(stdout)}`,
      `stderr so far:\n${outputTail(stderr)}`,
    ].join('\n'),
  );
}

const ISOLATED_HOME = mkdtempSync(join(tmpdir(), 'ok-cli-test-home-'));
const ISOLATED_HOME_ENV = { HOME: ISOLATED_HOME, USERPROFILE: ISOLATED_HOME };

afterAll(() => {
  rmSync(ISOLATED_HOME, { recursive: true, force: true });
});

describe('CLI argv parsing', () => {
  test('uses node argv slicing when launched by Electron as Node', async () => {
    const result = await traceCliSpawn('Electron argv parsing', 'diagnose', {
      cmd: [
        'node',
        '--import',
        'tsx',
        '--conditions=development',
        '-e',
        `
        Object.defineProperty(process.versions, 'electron', {
          value: '35.0.0',
          configurable: true,
        });
        process.argv = [
          process.execPath,
          process.cwd() + '/src/cli.ts',
          'diagnose',
          'health',
          '--check',
          'config-yaml',
          '--json',
        ];
        await import('./src/cli.ts');
        `,
      ],
      cwd: CLI_PACKAGE_ROOT,
      env: { ...process.env, ...ISOLATED_HOME_ENV, NO_COLOR: '1' },
    });

    const stderr = result.stderr.toString();
    const stdout = result.stdout.toString().trim();

    expect(result.exitCode).toBe(0);
    expect(stderr).not.toContain('unknown option');
    expect(JSON.parse(stdout)).toMatchObject({ name: 'config-yaml' });
  }, 30_000);
});

describe('a CLI child that does not complete', () => {
  const CASE_BUDGET_MS = 5_000;
  const HOLD_MS = CASE_BUDGET_MS * 4;

  function failureOf(run: () => unknown) {
    return Promise.resolve()
      .then(run)
      .then(
        () => 'the wait completed without failing',
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
  }

  test(
    'a child still running at the case budget fails the case with its pid, state and last output',
    async () => {
      const message = await failureOf(() =>
        traceCliSpawn('blocked child', 'hold', {
          cmd: [
            process.execPath,
            '-e',
            `
          const fs = require('node:fs');
          process.on('SIGTERM', () => {});
          fs.writeSync(1, 'holding the main thread\\n');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${HOLD_MS});
          `,
          ],
          cwd: CLI_PACKAGE_ROOT,
          env: { ...process.env, ...ISOLATED_HOME_ENV },
        }),
      );

      expect(message).toContain('was still running');
      expect(message).toMatch(/pid \d+/);
      expect(message).toContain('holding the main thread');
    },
    CASE_BUDGET_MS,
  );

  test(
    'a child that exits while another process holds its output fails the case naming its exit and the held streams',
    async () => {
      const holder = `
      const fs = require('node:fs');
      const stop = setTimeout(() => process.exit(0), ${HOLD_MS});
      setInterval(() => {
        try {
          fs.writeSync(2, '.');
        } catch {
          clearTimeout(stop);
          process.exit(0);
        }
      }, 100);
    `;
      const message = await failureOf(() =>
        traceCliSpawn('exited child', 'exit', {
          cmd: [
            process.execPath,
            '-e',
            `
          const fs = require('node:fs');
          const { spawn } = require('node:child_process');
          spawn(process.execPath, ['-e', ${JSON.stringify(holder)}], { stdio: ['ignore', 'inherit', 'inherit'] });
          fs.writeSync(1, 'exiting while a descendant holds stdout and stderr\\n');
          process.exit(0);
          `,
          ],
          cwd: CLI_PACKAGE_ROOT,
          env: { ...process.env, ...ISOLATED_HOME_ENV },
        }),
      );

      expect(message).toContain('exited with code 0');
      expect(message).toContain('stdout and stderr stayed open');
      expect(message).toMatch(/pid \d+/);
      expect(message).toContain('exiting while a descendant holds stdout and stderr');
    },
    CASE_BUDGET_MS,
  );
});

describe('openknowledge ui tombstone', () => {
  test('`openknowledge ui` prints the removal pointer and exits non-zero (not the default-command arity error)', async () => {
    const result = await traceCliSpawn('UI tombstone', 'ui', {
      cmd: [
        'node',
        '--import',
        'tsx',
        '--conditions=development',
        '-e',
        `
        process.argv = [process.execPath, process.cwd() + '/src/cli.ts', 'ui', '--port', '39847'];
        await import('./src/cli.ts');
        `,
      ],
      cwd: CLI_PACKAGE_ROOT,
      env: { ...process.env, ...ISOLATED_HOME_ENV, NO_COLOR: '1', OPENKNOWLEDGE_CHANNEL: 'stable' },
    });

    const stderr = result.stderr.toString();
    expect(result.exitCode).toBe(1);
    expect(stderr).toContain('`openknowledge ui` was removed');
    expect(stderr).toContain('openknowledge start');
    expect(stderr).not.toContain('too many arguments');
  }, 30_000);
});

function runCliSource(args: readonly string[], channel: 'stable' | 'beta' | 'cloud' | 'oss') {
  return traceCliSpawn('runCliSource', args[0], {
    cmd: [
      'node',
      '--import',
      'tsx',
      '--conditions=development',
      '-e',
      `
      process.argv = [process.execPath, process.cwd() + '/src/cli.ts', ...${JSON.stringify(args)}];
      await import('./src/cli.ts');
      `,
    ],
    cwd: CLI_PACKAGE_ROOT,
    env: {
      ...process.env,
      ...ISOLATED_HOME_ENV,
      NO_COLOR: '1',
      OPENKNOWLEDGE_CHANNEL: channel,
      ...(channel === 'oss' ? { OK_CLOUD_ORIGIN: '' } : {}),
    },
    timeout: 25_000,
  });
}

describe('opening a file beside an option the file launcher does not know', () => {
  test.each([
    [['notes.md', '--project', '/work/wiki'], '--project'],
    [['notes.md', '--project=/work/wiki'], '--project=/work/wiki'],
    [['--project', 'draft.md', 'notes.md'], '--project'],
    [['--project', 'notes.md', 'exec', 'pwd'], '--project'],
  ])(
    '%j opens nothing and reports the unknown option',
    async (args, flag) => {
      const result = await runCliSource(args, 'stable');
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(`error: unknown option '${flag}'`);
    },
    30_000,
  );
});

describe('CLI names the running channel command', () => {
  test('the OSS device command refuses the legacy port proxy before opening it', async () => {
    const result = await runCliSource(['mcp', '--port', 'not-a-port'], 'oss');
    expect(result.exitCode).toBe(69);
    expect(result.stderr.toString()).toContain('OK_CLOUD_ORIGIN');
    expect(result.stdout.toString()).toBe('');
  }, 30000);
  test('Stable --help keeps its program name and examples', async () => {
    const result = await runCliSource(['--help'], 'stable');
    const stdout = result.stdout.toString();
    expect(result.exitCode).toBe(0);
    expect(stdout).toContain('Usage: openknowledge [options] [file | command]');
    expect(stdout).toContain(
      '  openknowledge notes.md                Open a single markdown file in the editor',
    );
  }, 30_000);

  test('Beta --help names openknowledge-beta', async () => {
    const result = await runCliSource(['--help'], 'beta');
    const stdout = result.stdout.toString();
    expect(result.exitCode).toBe(0);
    expect(stdout).toContain('Usage: openknowledge-beta [options] [file | command]');
    expect(stdout).toContain(
      '  openknowledge-beta notes.md                Open a single markdown file in the editor',
    );
    expect(stdout).not.toMatch(/^ {2}openknowledge /m);
  }, 30_000);

  test('Beta `ui` tombstone points at openknowledge-beta start', async () => {
    const result = await runCliSource(['ui'], 'beta');
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(
      '`openknowledge-beta ui` was removed — the editor UI is served by the brain server. Run `openknowledge-beta start` instead.',
    );
  }, 30_000);

  test.each([
    ['stable', 'openknowledge'],
    ['beta', 'openknowledge-beta'],
    ['cloud', 'openknowledge-cloud'],
  ] as const)(
    '%s --help lists no background process command',
    async (channel, command) => {
      const result = await runCliSource(['--help'], channel);
      const stdout = result.stdout.toString();
      expect(result.exitCode).toBe(0);
      expect(stdout).toContain(`Usage: ${command} [options] [file | command]`);
      expect(stdout).toContain('  start [options]');
      expect(stdout).not.toMatch(/^ {2}(host|cloud)\b/m);
    },
    30_000,
  );

  test.each([
    ['stable', 'openknowledge'],
    ['beta', 'openknowledge-beta'],
    ['cloud', 'openknowledge-cloud'],
  ] as const)(
    '%s registers the hidden `host` command for its background process',
    async (channel, command) => {
      const result = await runCliSource(['host', '--help'], channel);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain(`Usage: ${command} host [options] [command]`);
      expect(result.stdout.toString()).toContain('--host-kind <kind>');
    },
    30_000,
  );

  test('Cloud `ui` tombstone points at openknowledge-cloud start', async () => {
    const result = await runCliSource(['ui'], 'cloud');
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(
      '`openknowledge-cloud ui` was removed — the editor UI is served by the brain server. Run `openknowledge-cloud start` instead.',
    );
  }, 30_000);
});

describe('CLI --version notice', () => {
  test('--version emits the version plus the GPL copyright / free-software / no-warranty trio', async () => {
    const result = await traceCliSpawn('version notice', '--version', {
      cmd: [
        'node',
        '--import',
        'tsx',
        '--conditions=development',
        '-e',
        `
        process.argv = [process.execPath, process.cwd() + '/src/cli.ts', '--version'];
        await import('./src/cli.ts');
        `,
      ],
      cwd: CLI_PACKAGE_ROOT,
      env: { ...process.env, ...ISOLATED_HOME_ENV, NO_COLOR: '1' },
    });

    const stdout = result.stdout.toString();

    expect(result.exitCode).toBe(0);
    expect(stdout).toMatch(/Copyright \(C\) \d{4} Inkeep, Inc\./);
    expect(stdout).toContain('GPL-3.0-or-later');
    expect(stdout).toMatch(/free software/i);
    expect(stdout).toMatch(/NO WARRANTY/);
  }, 30_000);
});

describe('the Windows process-start reader', () => {
  test('the CLI entry registers it for every command', async () => {
    const result = await traceCliSpawn('process-start reader registration', '--version', {
      cmd: [
        'node',
        '--import',
        'tsx',
        '--conditions=development',
        '-e',
        `
        process.on('exit', () => {
          const reader = globalThis[Symbol.for('@inkeep/openknowledge/native-process-start-reader')];
          process.stdout.write('process-start-reader=' + typeof reader + '\\n');
        });
        process.argv = [process.execPath, process.cwd() + '/src/cli.ts', '--version'];
        await import('./src/cli.ts');
        `,
      ],
      cwd: CLI_PACKAGE_ROOT,
      env: { ...process.env, NO_COLOR: '1' },
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain('process-start-reader=function\n');
  }, 30_000);
});

describe('a --cwd folder the CLI cannot enter', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ok-cli-cwd-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function runCli(args: string[]) {
    return traceCliSpawn('runCli', 'mcp', {
      cmd: [
        'node',
        '--import',
        'tsx',
        '--conditions=development',
        '-e',
        `
        process.argv = [process.execPath, process.cwd() + '/src/cli.ts', ...${JSON.stringify(args)}];
        await import('./src/cli.ts');
        `,
      ],
      cwd: CLI_PACKAGE_ROOT,
      env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1' },
    });
  }

  test('a --cwd folder it cannot enter names the folder and the error, with no stack', async () => {
    const missing = join(home, 'gone');
    const result = await traceCliSpawn('CLI binary with missing cwd', 'preview', {
      cmd: [
        'node',
        '--import',
        'tsx',
        '--conditions=development',
        'src/bin.ts',
        '--cwd',
        missing,
        'preview',
      ],
      cwd: CLI_PACKAGE_ROOT,
      env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1' },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(`error: cannot chdir to --cwd ${missing}: ENOENT\n`);
    expect(result.stderr.toString()).not.toMatch(/\n\s+at /);
  });

  test('mcp with a --cwd it cannot enter and no early handshake prints one line, not a stack', async () => {
    const missing = join(home, 'gone');
    const result = await runCli(['--cwd', missing, 'mcp']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(`error: cannot chdir to --cwd ${missing}: ENOENT\n`);
    expect(result.stderr.toString()).not.toMatch(/\n\s+at /);
  });
});

describe('a relative --cwd', () => {
  let parent: string;

  beforeEach(() => {
    parent = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cli-relative-cwd-')));
  });

  afterEach(() => {
    rmSync(parent, { recursive: true, force: true });
  });

  function writeBrainSettings(folder: string, yaml: string) {
    mkdirSync(join(folder, '.openknowledge'), { recursive: true });
    writeFileSync(join(folder, '.openknowledge', 'config.yml'), yaml);
  }

  function runFromParent(cwdArg: string, cwdKind: 'relative' | 'absolute') {
    return traceCliSpawn(`runFromParent (${cwdKind} cwd)`, 'diagnose health', {
      cmd: [
        'node',
        '--import',
        'tsx',
        '--conditions=development',
        '-e',
        `
        const entry = process.cwd() + '/src/cli.ts';
        process.chdir(${JSON.stringify(parent)});
        process.argv = [process.execPath, entry, '--cwd', ${JSON.stringify(cwdArg)}, 'diagnose', 'health', '--check', 'config-yaml', '--json'];
        await import((await import('node:url')).pathToFileURL(entry).href);
        `,
      ],
      cwd: CLI_PACKAGE_ROOT,
      env: { ...process.env, ...ISOLATED_HOME_ENV, NO_COLOR: '1', OPENKNOWLEDGE_CHANNEL: 'stable' },
    });
  }

  test('loads the settings of the folder it names, not those of a same-named folder inside it', async () => {
    const root = join(parent, 'relative-root');
    writeBrainSettings(root, 'enabled: true\n');
    writeBrainSettings(join(root, 'relative-root'), 'broken: [\n');

    const relative = await runFromParent('relative-root', 'relative');
    const absolute = await runFromParent(root, 'absolute');

    expect(absolute.exitCode).toBe(0);
    expect(JSON.parse(relative.stdout.toString())).toMatchObject({
      name: 'config-yaml',
      status: 'pass',
    });
    expect(relative.exitCode).toBe(0);
    expect(relative.stdout.toString()).toBe(absolute.stdout.toString());
  }, 60_000);
});

describe('Cloud CLI keeps its brain files out of the folder', () => {
  function stoppedHostInventory() {
    if (process.platform !== 'darwin' && process.platform !== 'linux') return {};
    const bin = mkdtempSync(join(ISOLATED_HOME, 'stopped-host-'));
    writeFileSync(join(bin, 'ps'), "#!/bin/sh\necho 'PID COMMAND'\n", { mode: 0o755 });
    writeFileSync(join(bin, 'lsof'), "#!/bin/sh\necho 'COMMAND PID USER FD TYPE'\n", {
      mode: 0o755,
    });
    return { PATH: [bin, process.env.PATH].join(delimiter) };
  }

  function runIn(
    dir: string,
    args: readonly ['init' | 'uninstall' | 'start', ...string[]],
    channel: 'stable' | 'cloud',
    site = 'runIn',
  ) {
    return traceCliSpawn(site, args[0], {
      cmd: [process.execPath, join(CLI_PACKAGE_ROOT, 'dist', 'cli.mjs'), ...args],
      cwd: dir,
      env: {
        ...process.env,
        ...ISOLATED_HOME_ENV,
        ...(args[0] === 'uninstall' ? stoppedHostInventory() : {}),
        NO_COLOR: '1',
        OPENKNOWLEDGE_CHANNEL: channel,
      },
      timeout: 25_000,
    });
  }

  test.each([
    ['stable', 'openknowledge'],
    ['cloud', 'openknowledge-cloud'],
  ] as const)('%s has no init command and leaves the folder empty', async (channel, command) => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-cli-init-removed-'));
    const result = await runIn(dir, ['init', '--no-mcp'], channel);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain('init was removed in v1.');
    expect(result.stderr.toString()).toContain(
      `${command} brains create_local --op.source existing --op.folder .`,
    );
    expect(readdirSync(dir)).toEqual([]);
  });

  test.each([
    ['a new folder', {}],
    [
      "a folder holding an earlier release's settings",
      {
        '.ok/config.yml': 'content:\n  dir: .\n',
        '.ok/local/server.lock': '{"pid":42}\n',
      },
    ],
  ])(
    'only the background host can set up %s, leaving its contents untouched',
    async (_folder, extra: Record<string, string>) => {
      const dir = traceWait('create Cloud start fixture', () => {
        const dir = mkdtempSync(join(tmpdir(), 'ok-cloud-cli-folder-'));
        writeFileSync(join(dir, 'note.md'), '# Note\n');
        for (const [path, content] of Object.entries(extra)) {
          mkdirSync(dirname(join(dir, path)), { recursive: true });
          writeFileSync(join(dir, path), content);
        }
        return dir;
      });
      const before = traceWait('list project files before start', () =>
        readdirSync(dir, { recursive: true }).sort(),
      );
      const direct = await runIn(
        dir,
        ['start', '--only', 'server', '--port', '0', '--idle-shutdown', '1s'],
        'cloud',
        'standalone start',
      );
      expect(direct.exitCode, direct.stderr.toString()).toBe(1);
      expect(direct.stderr.toString()).toContain(
        'openknowledge-cloud brains create_local --op.source existing --op.folder .',
      );
      const beforePlan = await runIn(
        dir,
        ['uninstall', '--brain-path', '.', '--dry-run', '--json'],
        'cloud',
        'before start',
      );
      expect(beforePlan.exitCode, beforePlan.stderr.toString()).toBe(64);

      const result = await runIn(
        dir,
        [
          'start',
          `--ok-cloud-host-child=${process.pid}`,
          '--only',
          'server',
          '--no-open-browser',
          '--port',
          '0',
          '--idle-shutdown',
          '1s',
        ],
        'cloud',
        'start server and wait for idle shutdown',
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(
        traceWait('list project files after start', () =>
          readdirSync(dir, { recursive: true }).sort(),
        ),
      ).toEqual(before);
      for (const [path, content] of Object.entries(extra)) {
        expect(
          traceWait('read prior release fixture', () => readFileSync(join(dir, path), 'utf8')),
        ).toBe(content);
      }

      const folders = join(ISOLATED_HOME, '.openknowledge', 'folders');
      const state = traceWait('list Cloud folder state', () =>
        readdirSync(folders).map((entry) => join(folders, entry)),
      );
      expect(
        traceWait('scan Cloud folder state', () =>
          state.flatMap((entry) => readdirSync(entry, { recursive: true })),
        ),
      ).not.toContain(join('.openknowledge', 'config.yml'));
      const afterPlan = await runIn(
        dir,
        ['uninstall', '--brain-path', '.', '--dry-run', '--json'],
        'cloud',
        'after start',
      );
      expect(afterPlan.exitCode, afterPlan.stderr.toString()).toBe(0);
      expect(JSON.parse(afterPlan.stdout.toString())).toMatchObject({
        scope: 'uninstall',
        mode: 'dry-run',
        planned: expect.arrayContaining([expect.objectContaining({ kind: 'git-exclude' })]),
        attachedClients: [],
      });
      expect(readdirSync(dir, { recursive: true }).sort()).toEqual(before);
    },
    90_000,
  );

  test('start refuses to set up the home directory and names brains create_local as the next step', async () => {
    const result = await runIn(
      ISOLATED_HOME,
      ['start', '--only', 'server', '--no-open-browser'],
      'cloud',
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain('Refusing to set up an OpenKnowledge brain');
    expect(result.stderr.toString()).toContain(
      "openknowledge-cloud brains create_local --op.source existing --op.folder .' inside it",
    );
  });
});
