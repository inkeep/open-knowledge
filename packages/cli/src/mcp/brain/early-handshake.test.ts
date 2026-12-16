import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type FederatedBrains,
  type FederatedRelay,
  type FederatedRelayCall,
  type FederatedServeOptions,
  loadFederatedMcpFetch,
  loadFederatedTools,
} from '@inkeep/openknowledge-server/brain-mcp';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  CLI_ENTRY,
  createHostHome,
  freePort,
  startHostProcess,
  stopHostAndServers,
} from '../../background-host/testing/host-process.test-helper.ts';
import {
  createLocalFolderBrain,
  startFolderBrainHost,
} from '../../background-host/testing/local-folder-brain.test-helper.ts';
import { mcpCommand } from '../../commands/mcp.ts';
import { detectEarlierVersionSignal } from './earlier-version-guidance.ts';
import {
  EARLY_MCP_FLAGS,
  EARLY_MCP_VALUES,
  type EarlyStdio,
  type EarlyStdioIo,
  openEarlyStdio,
  servesCloudPipe,
} from './early-handshake.ts';
import { createCloudPipe } from './pipe.ts';
import { createSqliteBrains } from './sqlite-bridge/brains.ts';

const { toolError } = await loadFederatedTools();
const cloud = { OPENKNOWLEDGE_CHANNEL: 'cloud' };

afterEach(() => {
  vi.useRealTimers();
});

test.each([
  [['mcp'], cloud, true],
  [['mcp', '--project-id=abc', '--no-bundle-proxy'], cloud, false],
  [['mcp', '--brain', 'projects/notes'], cloud, true],
  [['mcp', '--brain-id=abc', '--no-bundle-proxy'], cloud, true],
  [['mcp', '--brain'], cloud, false],
  [['--no-color', '--cwd', '/work', '--log-level=debug', 'mcp'], cloud, true],
  [['mcp', '--cwd', '/work', '--no-color', '--brain', 'notes'], cloud, true],
  [['mcp'], {}, true],
  [['mcp'], { OPENKNOWLEDGE_CHANNEL: 'beta' }, true],
  [['mcp', '--brain', 'projects/notes'], { OPENKNOWLEDGE_CHANNEL: 'stable' }, true],
  [['mcp'], { OPENKNOWLEDGE_CHANNEL: 'nonsense' }, false],
  [['mcp', '--port', '4100'], cloud, false],
  [['mcp', '-p', '4100'], cloud, false],
  [['mcp', '--ready-check'], cloud, false],
  [['mcp', '--help'], cloud, false],
  [['mcp', '--cwd'], cloud, false],
  [['mcp', 'extra'], cloud, false],
  [['start'], cloud, false],
  [['--cwd', 'mcp'], cloud, false],
  [[], cloud, false],
])('the brain pipe answers %j early with env %j: %s', (argv, env, expected) => {
  expect(servesCloudPipe(argv, env)).toBe(expected);
});

test('every mcp option is either answered early or deliberately left to the full CLI', () => {
  const declared = mcpCommand().options;
  const fullCliOnly = ['--port', '--ready-check', '--project-id'];
  expect(declared.map((option) => option.long).sort()).toEqual(
    [...EARLY_MCP_FLAGS, ...EARLY_MCP_VALUES, ...fullCliOnly].sort(),
  );
  for (const option of declared) {
    if (option.long === undefined) continue;
    if (EARLY_MCP_VALUES.includes(option.long)) expect(option.required).toBe(true);
    if (EARLY_MCP_FLAGS.has(option.long)) expect(option.required || option.optional).toBe(false);
  }
});

const call = {
  tool: 'exec',
  arguments: { command: 'ls' },
  client: undefined,
  readOnly: true,
  signal: new AbortController().signal,
};

function early(
  serve: FederatedServeOptions = {},
  io: EarlyStdioIo = {},
  close: () => Promise<void> = async () => undefined,
) {
  const served: { projects?: FederatedBrains; options?: FederatedServeOptions; closed: number } = {
    closed: 0,
  };
  const input = new EventEmitter();
  const exits: (number | string)[] = [];
  const session = openEarlyStdio(
    (brains, options) => {
      served.projects = brains;
      served.options = options;
      return {
        close: async () => {
          served.closed++;
          await close();
        },
      };
    },
    serve,
    toolError,
    {
      input,
      output: { writableLength: 0 },
      exit: (code) => exits.push(code),
      handshakeMs: 60_000,
      ...io,
    },
  );
  const relay = served.options?.relay as FederatedRelay;
  return { session, served, relay, input, exits };
}

function backend(calls: FederatedRelayCall[] = []) {
  const listeners: ((client: { readonly name: string } | undefined) => void)[] = [];
  const brains = {
    list: async () => [{ id: 'p1', scope: 'local', name: 'notes' }],
    call: async () => ({ content: [{ type: 'text' as const, text: 'in-process' }] }),
    notices: () => ['bound notice'],
    close: async () => undefined,
  };
  const relay: FederatedRelay = {
    call: async (relayed) => {
      calls.push(relayed);
      return { content: [{ type: 'text' as const, text: 'relayed' }] };
    },
    listTools: async () => ({ tools: [{ name: 'from-gateway' }] }),
    attach: (server) => {
      server.onInitialized?.((client) => {
        for (const listener of listeners) listener(client);
      });
    },
  };
  return { projects: brains, relay, listeners };
}

async function settled(promise: Promise<unknown>): Promise<boolean> {
  return Promise.race([
    promise.then(() => true),
    new Promise<boolean>((done) => setTimeout(() => done(false), 20)),
  ]);
}

test('the tool list is answered from the bundled catalog, and loading waits until that reply is written', async () => {
  const output = { writableLength: 64 };
  const { session, relay } = early({}, { output });
  expect(await relay.listTools?.()).toBeUndefined();
  expect(await settled(session.handshake)).toBe(false);
  output.writableLength = 0;
  expect(await settled(session.handshake)).toBe(true);
});

test('waiting for the tool list to be written runs one check at a time and stops once loading is released', async () => {
  vi.useFakeTimers();
  let reads = 0;
  const output = {
    get writableLength() {
      reads++;
      return 64;
    },
  };
  const { relay } = early({}, { output });
  for (let index = 0; index < 5; index++) await relay.listTools?.();
  await vi.advanceTimersByTimeAsync(10);
  expect(reads).toBeGreaterThan(0);
  expect(reads).toBeLessThanOrEqual(11);
  void relay.call(call);
  await vi.advanceTimersByTimeAsync(2);
  const afterRelease = reads;
  await vi.advanceTimersByTimeAsync(50);
  expect(reads).toBe(afterRelease);
});

test('the early server is built with the launch serve options and keeps them once the backend binds', async () => {
  const brainIndex = async () => [{ name: 'wine' }];
  const launch = {
    skillsHints: false,
    route: 'local-mcp',
    instructions: 'Synced folders',
    projectIndex: brainIndex,
  } as const;
  const { session, served, relay } = early(launch);
  expect(served.options).toMatchObject({ ...launch, listChanged: true });
  const pending = relay.call(call);
  expect(await settled(session.handshake)).toBe(true);
  expect(await settled(pending)).toBe(false);
  const bound = backend();
  const handle = await session.start(bound.projects, { relay: bound.relay });
  expect(JSON.stringify(await pending)).toContain('relayed');
  expect(served.options).toMatchObject({ ...launch, listChanged: true });
  expect(served.options?.relay).toBe(relay);
  expect(served.projects?.notices?.()).toEqual(['bound notice']);
  expect(await relay.listTools?.()).toEqual({ tools: [{ name: 'from-gateway' }] });
  await handle.close();
  expect(served.closed).toBe(1);
});

test('a hosted agent tool call made before the backend loads omits skills hints, as one made after does', async () => {
  const { session, served } = early({ skillsHints: false });
  const fetchMcp = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://early.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return fetchMcp(
        request,
        await request.clone().json(),
        served.projects as FederatedBrains,
        served.options,
      );
    },
    { era: 'modern' },
  );
  try {
    const calls: FederatedRelayCall[] = [];
    const before = client.callTool({ name: 'exec', arguments: { command: 'ls' } });
    expect(await settled(session.handshake)).toBe(true);
    const bound = backend(calls);
    await session.start(bound.projects, { relay: bound.relay });
    await before;
    await client.callTool({ name: 'exec', arguments: { command: 'ls' } });
    expect(calls.map((relayed) => relayed.skillsHint)).toEqual([
      { kind: 'omit', reason: 'in-app' },
      { kind: 'omit', reason: 'in-app' },
    ]);
  } finally {
    await client.close();
  }
});

test('early Cloud requests keep one fallback from resolution through an append during handover', async () => {
  const home = createHostHome();
  vi.stubEnv('HOME', home.home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  onTestFinished(() => vi.unstubAllEnvs());
  const notes = await createLocalFolderBrain('notes', { stateRoot: home.paths.stateRoot });
  const resolving = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const retired = Promise.withResolvers<void>();
  const fallbackHosts: { close(): Promise<void> }[] = [];
  const createFallback = vi.fn(() => {
    const brains = createSqliteBrains({
      startupCwd: home.home,
      brainsRoot: join(home.paths.stateRoot, 'brains'),
      startFolder: async (entry) => {
        const started = await startFolderBrainHost(entry, { stateRoot: home.paths.stateRoot });
        fallbackHosts.push(started);
        return started.url;
      },
    });
    const resolve = brains.resolve;
    if (!resolve) throw new Error('Missing project resolution');
    brains.resolve = async (selector) => {
      const brain = await resolve(selector);
      resolving.resolve();
      await resume.promise;
      return brain;
    };
    return brains;
  });
  const pipe = createCloudPipe({
    startupCwd: home.home,
    paths: home.paths,
    cliEntry: CLI_ENTRY,
    launch: () => undefined,
    waitMs: 300,
    pollMs: 100,
    createFallback,
    log: (message) => {
      if (message === 'in-process handover ended') retired.resolve();
    },
  });
  const { session, served } = early();
  const fetchMcp = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://early.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return fetchMcp(
        request,
        await request.clone().json(),
        served.projects as FederatedBrains,
        served.options,
      );
    },
    { era: 'modern' },
  );
  const pending = client.callTool({
    name: 'exec',
    arguments: {
      brain: 'projects/notes',
      command: 'cat >> early.md',
      stdin: '# One early append\n',
    },
  });
  let host: ReturnType<typeof startHostProcess> | undefined;
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupPromise ??= (async () => {
      const failures: unknown[] = [];
      const run = async (step: () => unknown) => {
        try {
          await step();
        } catch (error) {
          failures.push(error);
        }
      };
      resume.resolve();
      await run(() => pending);
      await run(() => client.close());
      await run(() => pipe.brains.close());
      for (const fallbackHost of fallbackHosts.splice(0).reverse()) {
        await run(() => fallbackHost.close());
      }
      if (host) {
        host.sigkill();
        await run(() => host.exited);
      }
      const failuresBeforeStop = failures.length;
      await run(() => stopHostAndServers(home.paths, [notes.lockDir]));
      if (failures.length === failuresBeforeStop) {
        await run(() => home.remove());
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'Early handover cleanup failed');
    })());
  onTestFinished(cleanup);
  await session.handshake;
  await session.start(pipe.brains, { relay: pipe.relay });
  await resolving.promise;
  host = startHostProcess(home, ['--port', String(await freePort())]);
  await host.confirmed();
  await expect.poll(() => pipe.mode()).toBe('gateway');
  resume.resolve();
  expect(JSON.stringify(await pending)).not.toContain('"isError":true');
  expect(createFallback).toHaveBeenCalledTimes(1);
  await retired.promise;
  expect(
    await client.callTool({
      name: 'exec',
      arguments: { brain: 'projects/notes', command: 'cat early.md' },
    }),
  ).toMatchObject({ structuredContent: { stdout: '# One early append\n' } });
  await cleanup();
}, 120_000);

test('the agent initializing before or after the backend loads is reported to it, and tool-list changes reach the agent', async () => {
  const { session, relay } = early();
  let initialized: ((client: { readonly name: string } | undefined) => void) | undefined;
  let changes = 0;
  relay.attach?.({
    toolListChanged: () => {
      changes++;
    },
    onInitialized: (listener) => {
      initialized = listener;
    },
  });
  initialized?.({ name: 'codex' });
  const seen: (string | undefined)[] = [];
  let changed: (() => void) | undefined;
  await session.start(
    { list: async () => [], call: async () => ({ content: [] }), close: async () => undefined },
    {
      relay: {
        call: async () => undefined,
        attach: (server) => {
          changed = () => server.toolListChanged();
          server.onInitialized?.((client) => seen.push(client?.name));
        },
      },
    },
  );
  expect(seen).toEqual(['codex']);
  initialized?.({ name: 'claude' });
  expect(seen).toEqual(['codex', 'claude']);
  changed?.();
  expect(changes).toBe(1);
});

test('stdin closing or the launch settling before the backend loads ends the process; after binding both are left to the backend', async () => {
  const before = early();
  before.input.emit('end');
  expect(before.exits).toEqual([0]);
  const after = early();
  const bound = backend();
  await after.session.start(bound.projects, { relay: bound.relay });
  after.input.emit('end');
  await after.session.settle();
  expect(after.exits).toEqual([]);
  expect(after.served.closed).toBe(0);
});

test('a launch that fails before the backend binds answers waiting and later tool calls with its reason, then exits with its status even if closing hangs', async () => {
  const { session, relay, served, exits } = early({}, { closeMs: 20 }, () => new Promise(() => {}));
  const waiting = relay.call(call);
  session.fail(new Error('the config file is not valid YAML'));
  for (const result of [await waiting, await relay.call(call)]) {
    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).toContain('mcp-start-failed');
    expect(JSON.stringify(result)).toContain('the config file is not valid YAML');
  }
  const previous = process.exitCode;
  process.exitCode = 1;
  try {
    await session.settle();
  } finally {
    process.exitCode = previous;
  }
  expect(served.closed).toBe(1);
  expect(exits).toEqual([1]);
});

test('a launch that ends without binding the backend tells waiting tool calls it stopped, closes the early connection and exits with its status', async () => {
  const { session, relay, served, exits } = early();
  const waiting = relay.call(call);
  const previous = process.exitCode;
  process.exitCode = 3;
  try {
    await session.settle();
  } finally {
    process.exitCode = previous;
  }
  const result = await waiting;
  expect(result).toMatchObject({ isError: true });
  expect(JSON.stringify(result)).toContain('stopped before they were ready (exit status 3)');
  expect(served.closed).toBe(1);
  expect(exits).toEqual([3]);
});

test('a launch the full CLI abandons before the backend binds answers the waiting tool call with its reason and closes without exiting', async () => {
  const { session, relay, served, exits } = early({}, { closeMs: 20 }, () => new Promise(() => {}));
  const waiting = relay.call(call);
  await session.abandon(
    new Error("ENOENT: no such file or directory, chdir '/work' -> '/missing'"),
  );
  const result = await waiting;
  expect(result).toMatchObject({ isError: true });
  expect(JSON.stringify(result)).toContain('mcp-start-failed');
  expect(JSON.stringify(result)).toContain("chdir '/work' -> '/missing'");
  expect(served.closed).toBe(1);
  expect(exits).toEqual([]);
});

test.each<
  [string, (number | string)[], (session: EarlyStdio, closeStdin: () => void) => Promise<void>]
>([
  [
    'fails',
    [1],
    async (session, closeStdin) => {
      session.fail(new Error('the config file is not valid YAML'));
      closeStdin();
      await session.settle();
    },
  ],
  [
    'is abandoned by the full CLI',
    [],
    async (session, closeStdin) => {
      const abandoning = session.abandon(new Error('ENOENT: no such file or directory, chdir'));
      closeStdin();
      await abandoning;
    },
  ],
  [
    'stops',
    [1],
    async (session, closeStdin) => {
      const settling = session.settle();
      closeStdin();
      await settling;
    },
  ],
])(
  'stdin closing after a launch %s before the backend binds leaves the exit to that failure',
  async (_, expected, failThenClose) => {
    const { session, input, exits } = early({}, { closeMs: 20 }, () => new Promise(() => {}));
    const previous = process.exitCode;
    process.exitCode = 1;
    try {
      await failThenClose(session, () => input.emit('end'));
    } finally {
      process.exitCode = previous;
    }
    expect(exits).toEqual(expected);
  },
);

test.each([
  ['--cwd', 'notes', 'mcp'],
  ['mcp', '--cwd=notes'],
])('the first handshake detects a v0 project via %s', async (...args) => {
  const home = mkdtempSync(join(tmpdir(), 'ok-early-cwd-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  expect(detectEarlierVersionSignal({ home, startupCwd: home, env: {} })).toBeUndefined();
  mkdirSync(join(home, 'notes', '.ok'), { recursive: true });
  const client = new Client({ name: 'migration-test', version: '1' });
  onTestFinished(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [CLI_ENTRY, ...args],
      cwd: home,
      env: { HOME: home, USERPROFILE: home, OK_CHANNEL: '' },
      stderr: 'pipe',
    }),
  );
  expect(client.getInstructions()).toContain('https://openknowledge.com/docs/migrate/v0-to-v1');
});

test('the first handshake resolves --cwd through symlinks before checking ancestors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ok-early-symlink-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const lexical = join(root, 'lexical');
  const physicalParent = join(root, 'physical');
  const target = join(physicalParent, 'nested');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(lexical, '.ok'), { recursive: true });
  mkdirSync(target, { recursive: true });
  expect(detectEarlierVersionSignal({ home, startupCwd: physicalParent, env: {} })).toBeUndefined();
  symlinkSync(target, join(lexical, 'link'), 'dir');
  const client = new Client({ name: 'migration-symlink-test', version: '1' });
  onTestFinished(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [CLI_ENTRY, 'mcp', '--cwd', 'link/..'],
      cwd: lexical,
      env: { HOME: home, USERPROFILE: home, OK_CHANNEL: '' },
      stderr: 'pipe',
    }),
  );
  expect(client.getInstructions()).toBeUndefined();
});
