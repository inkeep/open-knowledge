import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OK_CHANNEL_ENV } from '@inkeep/openknowledge-core/constants/product';
import { cloudApiToolDefinitions } from '@inkeep/openknowledge-server/brain-cloud-api-tools';
import { brainToolDefinitions } from '@inkeep/openknowledge-server/brain-tool-definitions';
import { afterAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createBrainCommand } from '../brain/generator/index.ts';
import { runBrainCli } from '../brain-cli.ts';
import {
  brainCliCommands,
  cloudCliCommands,
  delegateToBrainCli,
  delegateToMainCli,
} from './brain-delegate.ts';
import { bugReportCommand } from './bug-report.ts';
import { deinitCommand } from './deinit.ts';
import { diagnoseCommand } from './diagnose.ts';
import { buildManagedServerEntry } from './editors.ts';
import { mcpCommand } from './mcp.ts';
import { migrateCommand } from './migrate.ts';
import { previewCommand } from './preview.ts';
import { startCommand } from './start.ts';
import { uninstallCommand } from './uninstall.ts';

const scratch = mkdtempSync(join(tmpdir(), 'ok-brain-delegate-'));
const marker = join(scratch, 'argv.json');
const fakeBrainCli = join(scratch, 'openknowledge.mjs');
writeFileSync(
  fakeBrainCli,
  `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)));\nprocess.exit(7);\n`,
);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function stubHandOff(platform: NodeJS.Platform = 'linux') {
  const parent = Object.assign(new EventEmitter(), {
    execPath: process.execPath,
    platform,
    stderr: { write: () => true },
  });
  const forwarded: string[] = [];
  const child = Object.assign(new EventEmitter(), {
    kill: (signal: string) => forwarded.push(signal) > 0,
  });
  const { promise: spawned, resolve } = Promise.withResolvers<void>();
  const spawnedArgs: string[] = [];
  const handOff = {
    spawn: (_file: string, args: readonly string[]) => {
      spawnedArgs.push(...args);
      resolve();
      return child;
    },
    parent,
  };
  return { handOff: handOff as never, parent, child, forwarded, spawned, spawnedArgs };
}

type Delegate = (...args: Parameters<typeof delegateToBrainCli>) => Promise<number | null>;

const asCloud: Delegate = (argv, cli, handOff) => delegateToMainCli(argv, cli, handOff, 'cloud');

async function handedArgv(delegate: Delegate, argv: readonly string[]) {
  const { handOff, child, spawned, spawnedArgs } = stubHandOff();
  const exit = delegate(argv, fakeBrainCli, handOff);
  if ((await Promise.race([exit, spawned.then(() => 'spawned' as const)])) === null) return null;
  child.emit('exit', 0, null);
  await exit;
  return spawnedArgs;
}

describe('the Cloud main CLI hands brain commands to the brain CLI', () => {
  test('brain tools and the Cloud app commands are brain commands', async () => {
    const commands = await brainCliCommands();
    for (const name of [
      'exec',
      'skills',
      'search',
      'comments',
      'members',
      'invitations',
      'version',
      'login',
      'upload',
      'rotate-token',
    ])
      expect(commands).toContain(name);
    for (const name of [
      'mcp',
      'cloud',
      'start',
      'init',
      'projects',
      'suspend_project',
      'resume_project',
    ])
      expect(commands).not.toContain(name);
  });

  test('every brain command that reaches the Cloud API is named after the agent tool that serves it', async () => {
    const tools = new Set(
      [...brainToolDefinitions(), ...cloudApiToolDefinitions()].map(({ name }) => name),
    );
    const appCommands = new Set([
      'folder-sync',
      'login',
      'logout',
      'open',
      'ps',
      'rotate-token',
      'start-at-login',
      'status',
      'stop',
      'update',
      'version',
    ]);
    expect(tools.has('brains')).toBe(true);
    expect(
      [...(await brainCliCommands())].filter((name) => !tools.has(name) && !appCommands.has(name)),
    ).toEqual([]);
  });

  test('the brain commands are exactly the commands the brain CLI registers, the hidden version alias included', async () => {
    const out: string[] = [];
    const code = await runBrainCli(['--help'], {
      cwd: scratch,
      home: scratch,
      env: {},
      io: { out: (text) => out.push(text), err: () => {} },
    });
    expect(code).toBe(0);
    const listing = out.join('').split('\nCommands:\n')[1]?.split('\n\n')[0] ?? '';
    const registered = listing
      .split('\n')
      .flatMap((line) => /^ {2}(\S+)/.exec(line)?.[1] ?? [])
      .filter((name) => name !== 'help');
    expect(registered).toContain('exec');
    expect(registered).not.toContain('version');
    expect([...(await brainCliCommands())].sort()).toEqual([...registered, 'version'].sort());
  });

  test('uninstall is handed to the main CLI, which removes what the running product wrote', async () => {
    expect(await delegateToBrainCli(['uninstall'], fakeBrainCli)).toBeNull();
    expect(await delegateToMainCli(['uninstall', '--yes'], fakeBrainCli)).toBe(7);
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual(['uninstall', '--yes']);
  });

  test('a Stable brain CLI registers exactly its brain commands, under its own name', async () => {
    const out: string[] = [];
    const code = await runBrainCli(['--help'], {
      cwd: scratch,
      home: scratch,
      env: {},
      product: 'stable',
      io: { out: (text) => out.push(text), err: () => {} },
    });
    expect(code).toBe(0);
    const help = out.join('');
    expect(help).toMatch(/^Usage: openknowledge /m);
    const listing = help.split('\nCommands:\n')[1]?.split('\n\n')[0] ?? '';
    const registered = listing
      .split('\n')
      .flatMap((line) => /^ {2}(\S+)/.exec(line)?.[1] ?? [])
      .filter((name) => name !== 'help');
    expect(help).toMatch(/^ {2}uninstall {2}/m);
    expect([...(await brainCliCommands())].sort()).toEqual([...registered, 'version'].sort());
  });

  test('the brain CLI lists the main CLI commands in the words the main CLI registers and no longer points at a cloud group', async () => {
    const out: string[] = [];
    await runBrainCli(['--help'], {
      cwd: scratch,
      home: scratch,
      env: {},
      io: { out: (text) => out.push(text), err: () => {} },
    });
    const help = out.join('');
    expect(help).not.toMatch(/^ {2}cloud /m);
    const listed = new Map(
      (help.split('\nAlso available:\n')[1] ?? '')
        .split('\n')
        .filter((line) => line.startsWith('  '))
        .map((line) => {
          const [name = '', summary = ''] = line.trim().split(/ {2,}/);
          return [name, summary] as const;
        }),
    );
    const registered = new Map(
      [
        startCommand(),
        mcpCommand(),
        diagnoseCommand(),
        bugReportCommand(),
        migrateCommand(),
        previewCommand(),
        deinitCommand(),
        uninstallCommand(),
      ].map((command) => [command.name(), command.description()]),
    );
    expect([...listed.keys()]).toEqual([...registered.keys()]);
    for (const [name, summary] of listed)
      expect(registered.get(name)?.startsWith(summary), `${name}: ${summary}`).toBe(true);
  });

  test('a brain command runs in the brain CLI with its arguments and exit code', async () => {
    expect(await delegateToBrainCli(['exec', 'ls', '--json'], fakeBrainCli)).toBe(7);
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual(['exec', 'ls', '--json']);
  });

  test('the brain CLI hands main CLI commands such as host mcp-proxy to the main CLI', async () => {
    expect(await delegateToMainCli(['host', 'mcp-proxy'], fakeBrainCli)).toBe(7);
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual(['host', 'mcp-proxy']);
    expect(await delegateToMainCli(['exec', 'ls'], fakeBrainCli)).toBeNull();
    expect(await delegateToMainCli(['help'], fakeBrainCli)).toBeNull();
    expect(await delegateToMainCli(['host', 'mcp-proxy'], null)).toBeNull();
  });

  test('the brain CLI hands a root version request to the main CLI, which prints the licence notice', async () => {
    for (const argv of [['--version'], ['-V'], ['--no-color', '--version']]) {
      expect(await delegateToMainCli(argv, fakeBrainCli), argv.join(' ')).toBe(7);
      expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual(argv);
    }
  });

  test('help and the brain root options go to the brain CLI, routed by the command after them', async () => {
    for (const argv of [
      ['--help'],
      ['-h'],
      ['help'],
      ['help', 'exec'],
      ['--brain', 'p', '--help'],
      ['--brain', 'p', 'exec', 'ls'],
      ['--brain=p', 'exec', 'ls'],
      ['--cwd', 'notes', 'search'],
      ['--cwd=notes', '--brain', 'cloud', 'skills'],
    ]) {
      expect(await delegateToBrainCli(argv, fakeBrainCli)).toBe(7);
      expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual(argv);
      expect(await delegateToMainCli(argv, fakeBrainCli)).toBeNull();
    }
  });

  test('a main CLI command after the brain root options goes to the main CLI', async () => {
    for (const argv of [
      ['--cwd', 'notes', 'cloud', 'login'],
      ['--cwd=notes', 'mcp'],
      ['--brain', 'exec', 'cloud', 'login'],
      ['help', 'cloud'],
      ['help', 'mcp'],
      ['--cwd', 'notes', 'help', 'cloud'],
      ['help', '--no-color', 'cloud'],
      ['help', '--log-level', 'debug', 'cloud'],
    ]) {
      expect(await delegateToMainCli(argv, fakeBrainCli)).toBe(7);
      expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual(argv);
      expect(await delegateToBrainCli(argv, fakeBrainCli)).toBeNull();
    }
  });

  test('the main CLI root options before a main CLI command leave it with the main CLI, argv unchanged', async () => {
    for (const argv of [
      ['--log-level', 'debug', 'start'],
      ['--log-level=debug', 'start'],
      ['--log-level', 'debug', 'start', '--help'],
      ['--no-color', '--cwd', 'notes', 'help', 'cloud'],
    ]) {
      expect(await handedArgv(delegateToMainCli, argv)).toEqual([fakeBrainCli, ...argv]);
      expect(await handedArgv(delegateToBrainCli, argv)).toBeNull();
    }
  });

  test('the main CLI root options before a brain command leave it with the brain CLI, argv unchanged', async () => {
    for (const argv of [
      ['--no-color', 'stop'],
      ['--color', 'ps'],
      ['--no-color', 'stop', '--help'],
      ['--log-level', 'debug', 'version'],
      ['--log-level=trace', '--brain', 'p', 'exec', 'ls'],
    ]) {
      expect(await handedArgv(delegateToBrainCli, argv)).toEqual([fakeBrainCli, ...argv]);
      expect(await handedArgv(delegateToMainCli, argv)).toBeNull();
    }
  });

  test('the brain CLI accepts the main CLI root options it is handed', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runBrainCli(
      ['--no-color', '--log-level', 'debug', '--log-level=trace', '--color', 'version'],
      {
        cwd: scratch,
        home: scratch,
        env: {},
        io: { out: (text) => out.push(text), err: (text) => err.push(text) },
      },
    );
    expect(err.join('')).toBe('');
    expect(code).toBe(0);
    expect(out.join('')).toMatch(/\d+\.\d+\.\d+/);
  });

  test('every root option of the brain CLI that takes a value is skipped when routing', async () => {
    const { command } = createBrainCommand({
      name: 'openknowledge-cloud',
      version: '0.0.0',
      cwd: scratch,
      io: { out: () => {}, err: () => {} },
      dispatch: async () => {
        throw new Error('routing never dispatches');
      },
    });
    const flags = command.options.filter((option) => option.required).map((option) => option.long);
    expect(flags).toContain('--brain');
    for (const flag of flags) {
      expect(await delegateToBrainCli([`${flag}=v`, 'exec'], fakeBrainCli)).toBe(7);
      expect(await delegateToMainCli([String(flag), 'exec', 'cloud'], fakeBrainCli)).toBe(7);
    }
  });

  test('main CLI commands, options and bare invocation stay in the main CLI', async () => {
    expect(await delegateToBrainCli(['mcp'], fakeBrainCli)).toBeNull();
    expect(await delegateToBrainCli(['--version'], fakeBrainCli)).toBeNull();
    expect(await delegateToBrainCli([], fakeBrainCli)).toBeNull();
  });

  test('the Cloud CLI lists mcp, host, migrate and uninstall beside its brain commands and hands those four to the main CLI', async () => {
    const projectCommands = await brainCliCommands();
    const listed = await cloudCliCommands();
    expect([...listed].filter((name) => !projectCommands.has(name)).sort()).toEqual([
      'host',
      'mcp',
      'migrate',
      'uninstall',
    ]);
    for (const argv of [
      ['mcp'],
      ['mcp', '--brain-id', 'b'],
      ['host', 'mcp-proxy', '--resource', 'https://cloud.example/mcp'],
      ['--cwd', 'notes', 'mcp'],
      ['mcp', '--help'],
      ['help', 'mcp'],
      ['host', '--help'],
      ['migrate', 'notion', 'export', '--remove-csv', '--apply'],
      ['help', 'migrate'],
      ['--cwd', 'notes', 'uninstall', '--yes'],
      ['help', 'uninstall'],
    ]) {
      expect(await handedArgv(asCloud, argv), argv.join(' ')).toEqual([fakeBrainCli, ...argv]);
    }
  });

  test('the MCP launcher the app writes into AI tools runs a command the Cloud CLI lists', async () => {
    vi.stubEnv(OK_CHANNEL_ENV, 'cloud');
    onTestFinished(() => vi.unstubAllEnvs());
    const launchers = (['darwin', 'linux', 'win32'] as const)
      .map((platformName) => buildManagedServerEntry({ platformName }).args)
      .map((args) => String((args as unknown[]).at(-1)));
    const passed = launchers.flatMap((script) =>
      [...script.matchAll(/(?:exec "\$1"|& \$\S+) (\S+?);/g)].map((match) => match[1]),
    );
    expect(passed.length).toBeGreaterThanOrEqual(launchers.length);
    const listed = await cloudCliCommands();
    for (const command of passed) expect(listed, command).toContain(command);
  });

  test('the Cloud CLI keeps a root version request with the main CLI, which prints the licence notice', async () => {
    for (const argv of [['--version'], ['-V'], ['--no-color', '--version']])
      expect(await handedArgv(asCloud, argv), argv.join(' ')).toEqual([fakeBrainCli, ...argv]);
  });

  test('the Cloud CLI never starts the main CLI for a command or root option it does not list', async () => {
    const mainCommands = [
      startCommand(),
      diagnoseCommand(),
      bugReportCommand(),
      previewCommand(),
      deinitCommand(),
    ].map((command) => command.name());
    for (const argv of [
      ...mainCommands.flatMap((name) => [[name], [name, '--help'], ['help', name]]),
      ['nonsense'],
      ['notes.md'],
      ['--log-level', 'debug', 'start'],
      ['--cwd', 'notes', 'deinit', '--yes'],
      ['--bogus'],
    ])
      expect(await handedArgv(asCloud, argv), argv.join(' ')).toBeNull();
  });

  test('the Cloud CLI answers every command it does not list as an unknown command, with one exit code', async () => {
    const answers = [];
    for (const name of ['start', 'diagnose', 'deinit', 'nonsense']) {
      const err: string[] = [];
      const code = await runBrainCli([name], {
        cwd: scratch,
        home: scratch,
        env: {},
        product: 'cloud',
        io: { out: () => {}, err: (text) => err.push(text) },
      });
      expect(err.join('')).toContain(`error: unknown command '${name}'`);
      answers.push(code);
    }
    expect(answers).toEqual([64, 64, 64, 64]);
  });

  test('the Cloud CLI root help lists mcp and migrate in the words the main CLI registers, uninstall in a short form, and neither host nor a command it does not run', async () => {
    const out: string[] = [];
    const code = await runBrainCli(['--help'], {
      cwd: scratch,
      home: scratch,
      env: {},
      product: 'cloud',
      io: { out: (text) => out.push(text), err: () => {} },
    });
    expect(code).toBe(0);
    const help = out.join('');
    const also = (help.split('\nAlso available:\n')[1] ?? '')
      .split('\n')
      .filter((line) => line.startsWith('  '))
      .map((line) => line.trim().split(/ {2,}/));
    expect(also).toEqual([
      ['mcp', mcpCommand().description()],
      ['migrate', migrateCommand().description()],
      ['uninstall', 'Remove OpenKnowledge from your machine'],
    ]);
    const registered = (help.split('\nCommands:\n')[1]?.split('\n\n')[0] ?? '')
      .split('\n')
      .flatMap((line) => /^ {2}(\S+)/.exec(line)?.[1] ?? [])
      .filter((name) => name !== 'help');
    expect(registered).toContain('exec');
    expect(registered).not.toContain('host');
    const listed = await cloudCliCommands();
    for (const name of registered) expect(listed, name).toContain(name);
  });

  test('outside Cloud, the project CLI still hands every command it does not own to the main CLI', async () => {
    for (const product of ['stable', 'beta', 'dev'] as const)
      for (const argv of [['start'], ['uninstall', '--yes'], ['notes.md'], ['help', 'diagnose']])
        expect(
          await handedArgv(
            (args, cli, handOff) => delegateToMainCli(args, cli, handOff, product),
            argv,
          ),
          `${product} ${argv.join(' ')}`,
        ).toEqual([fakeBrainCli, ...argv]);
  });

  test('a hand-off that cannot start names the CLI and the error on stderr and exits 69', async () => {
    const stderr: string[] = [];
    const parent = Object.assign(new EventEmitter(), {
      execPath: join(scratch, 'missing-node'),
      platform: process.platform,
      stderr: { write: (text: string) => stderr.push(text) > 0 },
    });
    const handOff = { spawn, parent } as never;
    expect(await delegateToBrainCli(['exec', 'ls'], fakeBrainCli, handOff)).toBe(69);
    expect(stderr.join('')).toContain(fakeBrainCli);
    expect(stderr.join('')).toContain(`spawn ${join(scratch, 'missing-node')} ENOENT`);
  });

  test('a hand-off ended by a signal exits 128 plus the signal number', async () => {
    for (const [signal, code] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
      ['SIGKILL', 137],
    ] as const) {
      const { handOff, child, spawned } = stubHandOff();
      const exit = delegateToBrainCli(['exec', 'ls'], fakeBrainCli, handOff);
      await spawned;
      child.emit('exit', null, signal);
      expect(await exit).toBe(code);
    }
  });

  test('a signal to the parent reaches the hand-off until it exits', async () => {
    const signals = ['SIGINT', 'SIGINT', 'SIGTERM', 'SIGHUP'];
    const { handOff, parent, child, forwarded, spawned } = stubHandOff();
    const exit = delegateToMainCli(['cloud', 'login'], fakeBrainCli, handOff);
    await spawned;
    for (const signal of signals) parent.emit(signal, signal);
    expect(forwarded).toEqual(signals);
    child.emit('exit', null, 'SIGHUP');
    expect(await exit).toBe(129);
    for (const signal of signals) {
      expect(parent.listenerCount(signal)).toBe(0);
      parent.emit(signal, signal);
    }
    expect(forwarded).toEqual(signals);
  });

  test('an interrupt before the upload is ready reaches it as a signal on each request', async () => {
    const { handOff, parent, child, forwarded, spawned } = stubHandOff();
    const exit = delegateToBrainCli(
      ['--brain', 'sample', 'upload', 'sample.png'],
      fakeBrainCli,
      handOff,
    );
    await spawned;
    parent.emit('SIGINT', 'SIGINT');
    parent.emit('SIGINT', 'SIGINT');
    expect(forwarded).toEqual(['SIGINT', 'SIGINT']);
    child.emit('exit', null, 'SIGINT');
    expect(await exit).toBe(130);
  });

  test('an interrupt the running upload cannot be sent reaches it as a signal', async () => {
    const { handOff, parent, child, forwarded, spawned } = stubHandOff();
    const sent: string[] = [];
    Object.assign(child, {
      connected: true,
      send: (message: string, done: (error: Error | null) => void) => {
        sent.push(message);
        done(message === 'upload-interrupt' ? new Error('write EPIPE') : null);
        return true;
      },
      disconnect: () => Object.assign(child, { connected: false }),
    });
    const exit = delegateToBrainCli(
      ['--brain', 'sample', 'upload', 'sample.png'],
      fakeBrainCli,
      handOff,
    );
    await spawned;
    child.emit('message', 'upload-ready');
    parent.emit('SIGINT', 'SIGINT');
    expect(sent).toEqual(['upload-start', 'upload-interrupt']);
    expect(forwarded).toEqual(['SIGINT']);
    child.emit('exit', null, 'SIGINT');
    expect(await exit).toBe(130);
  });

  test('a successful upload exits quietly when the release acknowledgment hits a closed pipe', async () => {
    const { handOff, parent, child, spawned } = stubHandOff();
    const stderr: string[] = [];
    const sent: string[] = [];
    const releaseError = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    Object.assign(parent.stderr, { write: (text: string) => stderr.push(text) > 0 });
    Object.assign(child, {
      connected: true,
      send: (message: string, done: (error: Error | null) => void) => {
        sent.push(message);
        const error = message === 'upload-release' ? releaseError : null;
        done(error);
        return error === null;
      },
      disconnect: () => Object.assign(child, { connected: false }),
    });
    const exit = delegateToBrainCli(['upload', 'sample.png'], fakeBrainCli, handOff);
    await spawned;
    child.emit('message', 'upload-ready');
    child.emit('message', 'upload-release');
    child.emit('exit', 0, null);
    expect(await exit).toBe(0);
    expect(sent).toEqual(['upload-start', 'upload-release']);
    expect(stderr.join('')).toBe('');
  });

  test('on Windows the console, not a relay, carries signals to the hand-off', async () => {
    const { handOff, parent, child, forwarded, spawned } = stubHandOff('win32');
    const exit = delegateToBrainCli(['exec', 'ls'], fakeBrainCli, handOff);
    await spawned;
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) parent.emit(signal, signal);
    expect(forwarded).toEqual([]);
    child.emit('exit', 0, null);
    expect(await exit).toBe(0);
  });
});
