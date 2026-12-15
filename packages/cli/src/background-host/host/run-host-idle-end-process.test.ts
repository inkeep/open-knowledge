import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  type ControlClient,
  ControlError,
  connectControlSocket,
  GATEWAY_BRAIN_HEADER,
  GATEWAY_CLIENT_CWD_HEADER,
  HOLD_REQUEST,
  isProcessAlive,
  LOCAL_ENDPOINT_REQUEST,
  LOCAL_HOST_SANDBOX_MARKER,
  LocalEndpointReplySchema,
  OK_TEST_STATE_ROOT_ENV,
  ProcessLifetimeSchema,
  QUIT_REQUEST,
  QUIT_WINDOWS_ASK,
  requestCloudTokenResult,
} from '@inkeep/openknowledge-core/server';
import { readServerLock } from '@inkeep/openknowledge-server';
import type { ForwardedToolCall } from '@inkeep/openknowledge-server/brain-forwarding';
import { type Command, CommanderError } from 'commander';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createGatewayRoute } from '../../brain/gateway-route.ts';
import { createBrainDispatcher } from '../../brain/routing.ts';
import { cloudFolderSyncCommands } from '../../commands/folder-sync.ts';
import { loadFolderSyncControl } from '../../commands/host-control.ts';
import { openPageSession, type PageSession } from '../endpoint/page-stand-in.test-helper.ts';
import {
  CLI_ENTRY,
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from '../testing/local-folder-brain.test-helper.ts';
import { createGatewayClient, type GatewayStart } from './gateway-client.ts';
import { IDLE_WAIT_MS, TEST_IDLE_WAIT_ENV } from './holds.ts';
import { IDLE_END_UNFINISHED_REQUEST_WAIT_MS } from './run-host.ts';

const ownerChecks = vi.hoisted(() => ({
  next: undefined as { readonly reached: () => void; readonly released: Promise<void> } | undefined,
}));

vi.mock('@inkeep/openknowledge-core/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-core/server')>();
  const inspectGatewayOwner: typeof actual.inspectGatewayOwner = async (paths, options) => {
    const owner = await actual.inspectGatewayOwner(paths, options);
    const held = ownerChecks.next;
    if (held === undefined || owner.kind !== 'owner') return owner;
    ownerChecks.next = undefined;
    held.reached();
    await held.released;
    return owner;
  };
  return { ...actual, inspectGatewayOwner };
});

const SHORTENED_WAIT_MS = 1_000;
const EXIT_WITHIN_MS = 30_000;
const SEEN_WITHIN = { timeout: 20_000, interval: 50 };
const CONTINUE = 'HTTP/1.1 100 Continue\r\n\r\n';

let hostHome: HostHome;
let hosts: HostProcess[];
let clients: ControlClient[];
let pages: PageSession[];
let releases: (() => void)[];
let pending: Promise<void>[];
let tearingDown: boolean;

let lockDirs: string[];
let notesLockDir: string;

beforeEach(async () => {
  hostHome = createHostHome();
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  vi.stubEnv('HOME', hostHome.home);
  vi.stubEnv('USERPROFILE', hostHome.home);
  writeFileSync(join(hostHome.home, LOCAL_HOST_SANDBOX_MARKER), '');
  hosts = [];
  clients = [];
  pages = [];
  releases = [];
  pending = [];
  lockDirs = [];
  tearingDown = false;
  const notes = await createLocalFolderBrain('notes', {
    stateRoot: testStateRoot(),
    channel: 'cloud',
    home: hostHome.home,
  });
  notesLockDir = notes.lockDir;
  lockDirs.push(notes.lockDir);
  mkdirSync(hostHome.paths.stateRoot, { recursive: true });
  symlinkSync(join(testStateRoot(), 'brains'), join(hostHome.paths.stateRoot, 'brains'));
});

afterEach(async () => {
  tearingDown = true;
  ownerChecks.next = undefined;
  for (const release of releases) release();
  for (const page of pages) page.drop();
  for (const client of clients) client.close();
  await Promise.all(pending);
  for (const host of hosts) {
    host.sigkill();
    await host.exited;
  }
  try {
    await stopHostAndServers(hostHome.paths, lockDirs);
  } finally {
    vi.unstubAllEnvs();
  }
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

const testStateRoot = () => join(hostHome.home, 'test-state');

function env(extra: Record<string, string> = {}): Record<string, string | undefined> {
  return { ...hostHome.env, [OK_TEST_STATE_ROOT_ENV]: testStateRoot(), ...extra };
}

function start(args: readonly string[], extra: Record<string, string> = {}): HostProcess {
  if (tearingDown) throw new Error('a process was asked to start after the test ended');
  const host = startHostProcess({ ...hostHome, env: env(extra) }, args);
  hosts.push(host);
  return host;
}

function joined<T>(work: Promise<T>): Promise<T> {
  pending.push(
    work.then(
      () => undefined,
      () => undefined,
    ),
  );
  return work;
}

function gate() {
  const opened = Promise.withResolvers<void>();
  releases.push(opened.resolve);
  return { opened: opened.promise, open: opened.resolve };
}

function holdNextOwnerCheck() {
  const reached = Promise.withResolvers<void>();
  const release = gate();
  ownerChecks.next = { reached: reached.resolve, released: release.opened };
  return { reached: reached.promise, release: release.open };
}

async function exited(host: HostProcess): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      host.exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`the process did not exit within ${EXIT_WITHIN_MS} ms`)),
          EXIT_WITHIN_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function answerACommandWhileHeld(ps: ControlClient): Promise<void> {
  expect(await ps.request('stop-project', { name: 'no-such-brain' })).toMatchObject({
    kind: 'unknown',
  });
  await expect
    .poll(async () => {
      const lifetime = ProcessLifetimeSchema.parse(
        ((await ps.request('status')) as { lifetime: unknown }).lifetime,
      );
      return lifetime.state === 'serving' && lifetime.waitEndsInMs <= SHORTENED_WAIT_MS;
    }, SEEN_WITHIN)
    .toBe(true);
}

const exec = (command: string): ForwardedToolCall => ({
  tool: 'exec',
  arguments: { command },
  client: undefined,
  readOnly: false,
  signal: new AbortController().signal,
});

function dispatcher(launch: () => void, send?: typeof fetch, brain = 'projects/notes') {
  const client = createGatewayClient({
    paths: hostHome.paths,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    version: 'test',
    client: 'cli',
    launch: () => {
      launch();
      return undefined;
    },
    waitMs: 30_000,
  });
  return createBrainDispatcher({
    startupCwd: hostHome.home,
    home: hostHome.home,
    brainsRoot: join(testStateRoot(), 'brains'),
    env: {},
    brain,
    gateway: async () =>
      createGatewayRoute({
        client,
        startupCwd: hostHome.home,
        clientCwdHeader: GATEWAY_CLIENT_CWD_HEADER,
        brainHeader: GATEWAY_BRAIN_HEADER,
        callerHeaders: { 'openknowledge-connection-type': 'cli' },
        ...(send === undefined ? {} : { fetch: send }),
      }),
  });
}

const IN_SMOKE_SANDBOX = { OK_DESKTOP_E2E_SMOKE: '1', OK_CLOUD_TEST_CREDENTIAL_SEED: '[]' };

async function folderSync(
  argv: readonly string[],
  startHost: () => Promise<GatewayStart>,
): Promise<{ readonly code: number; readonly out: string }> {
  let out = '';
  const command = cloudFolderSyncCommands({
    out: (text) => {
      out += text;
    },
    err: (text) => {
      out += text;
    },
    cwd: hostHome.home,
    lookupName: async () => ({ kind: 'missing' }),
    bindingAt: () => null,
    control: () => loadFolderSyncControl(hostHome.home, 'test', startHost),
  }).folderSync;
  const all = (root: Command): Command[] => [root, ...root.commands.flatMap(all)];
  for (const sub of all(command)) sub.exitOverride();
  try {
    await command.parseAsync([...argv], { from: 'user' });
    return { code: 0, out };
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    return { code: error.exitCode, out };
  }
}

function execBody(command: string): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 'exec',
    method: 'tools/call',
    params: {
      name: 'exec',
      arguments: { brain: 'projects/notes', command },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'idle-end-test', version: 'test' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  });
}

function sendExec(url: string, token: string, command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sent = request(`${url}/mcp`, {
      method: 'POST',
      agent: false,
      headers: {
        'openknowledge-connection-type': 'local_mcp',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'exec',
      },
    });
    sent.once('response', (response) => {
      let body = '';
      response.on('data', (chunk) => {
        body += String(chunk);
      });
      response.once('end', () => resolve(body));
    });
    sent.once('error', reject);
    sent.end(execBody(command));
  });
}

const cutBeforeFinished = (afterMs: number) =>
  `the process closed the held request ${afterMs} ms after the test sent its headers, before the test finished it; an ending process cuts an unfinished request after IDLE_END_UNFINISHED_REQUEST_WAIT_MS (${IDLE_END_UNFINISHED_REQUEST_WAIT_MS} ms)`;

const closedUnanswered = (afterMs: number) =>
  `the process closed the held request ${afterMs} ms after the test sent its headers, with no answer after the test finished it; an ending process cuts an unfinished request after IDLE_END_UNFINISHED_REQUEST_WAIT_MS (${IDLE_END_UNFINISHED_REQUEST_WAIT_MS} ms)`;

function heldRequestRecord() {
  const sentAt = performance.now();
  let finished = false;
  let closedAfterMs: number | undefined;
  return {
    closed: () => {
      closedAfterMs ??= Math.round(performance.now() - sentAt);
      return closedAfterMs;
    },
    finished: () => finished,
    finish: (closed: boolean) => {
      if (closedAfterMs !== undefined || closed)
        throw new Error(cutBeforeFinished(closedAfterMs ?? Math.round(performance.now() - sentAt)));
      finished = true;
    },
  };
}

function heldExec(url: string, token: string, command: string) {
  const { port } = new URL(url);
  const body = execBody(command);
  const half = Math.floor(body.length / 2);
  const socket = connect(Number(port), '127.0.0.1');
  const held = heldRequestRecord();
  const headersArrived = Promise.withResolvers<boolean>();
  const answer = new Promise<string>((resolve, reject) => {
    let text = '';
    socket.on('data', (chunk) => {
      text += String(chunk);
      if (text.startsWith(CONTINUE)) headersArrived.resolve(true);
    });
    socket.once('end', () => {
      headersArrived.resolve(false);
      const afterMs = held.closed();
      const received = text.startsWith(CONTINUE) ? text.slice(CONTINUE.length) : text;
      if (held.finished() && received === '') reject(new Error(closedUnanswered(afterMs)));
      else resolve(received);
    });
    socket.once('error', (error) => {
      headersArrived.resolve(false);
      const afterMs = held.closed();
      reject(
        new Error(held.finished() ? closedUnanswered(afterMs) : cutBeforeFinished(afterMs), {
          cause: error,
        }),
      );
    });
  });
  answer.catch(() => undefined);
  socket.write(
    [
      'POST /mcp HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      `Authorization: Bearer ${token}`,
      'Openknowledge-Connection-Type: local_mcp',
      'Content-Type: application/json',
      'Accept: application/json, text/event-stream',
      'Mcp-Protocol-Version: 2026-07-28',
      'Mcp-Method: tools/call',
      'Mcp-Name: exec',
      'Expect: 100-continue',
      `Content-Length: ${Buffer.byteLength(body)}`,
      '',
      body.slice(0, half),
    ].join('\r\n'),
  );
  return {
    headersArrived: headersArrived.promise,
    answer,
    finish: () => {
      held.finish(socket.destroyed || socket.readableEnded);
      socket.write(body.slice(half));
    },
  };
}

function heldFetch() {
  const headersArrived = Promise.withResolvers<void>();
  const body = gate();
  const first = Promise.withResolvers<{ readonly status: number; readonly text: string }>();
  first.promise.catch(() => undefined);
  let record: ReturnType<typeof heldRequestRecord> | undefined;
  let held = false;
  const send: typeof fetch = async (input, init) => {
    if (held) return fetch(input, init);
    held = true;
    const outgoing = new Request(input, init);
    const text = await outgoing.text();
    const answer = await new Promise<{
      readonly status: number;
      readonly type: string;
      readonly text: string;
    }>((resolve, reject) => {
      const fail = (error: Error) => {
        const afterMs = record?.closed() ?? 0;
        first.reject(
          new Error(record?.finished() ? closedUnanswered(afterMs) : cutBeforeFinished(afterMs), {
            cause: error,
          }),
        );
        reject(error);
      };
      const sent = request(outgoing.url, {
        method: outgoing.method,
        agent: false,
        headers: {
          ...Object.fromEntries(outgoing.headers),
          expect: '100-continue',
          'content-length': String(Buffer.byteLength(text)),
        },
      });
      sent.once('continue', () => {
        headersArrived.resolve();
        void body.opened.then(() => sent.end(text));
      });
      sent.once('response', (response) => {
        let received = '';
        response.on('data', (chunk) => {
          received += String(chunk);
        });
        response.once('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            type: String(response.headers['content-type'] ?? 'application/json'),
            text: received,
          }),
        );
        response.once('error', fail);
        response.once('close', () => {
          if (!response.complete)
            fail(new Error(`the ${response.statusCode} response was cut off before it ended`));
        });
      });
      sent.once('error', fail);
      record = heldRequestRecord();
      sent.flushHeaders();
    });
    first.resolve(answer);
    return new Response(answer.text, {
      status: answer.status,
      headers: { 'content-type': answer.type },
    });
  };
  return {
    send,
    headersArrived: headersArrived.promise,
    finish: () => {
      record?.finish(false);
      body.open();
    },
    firstAnswer: first.promise,
  };
}

function logEvents(): Record<string, unknown>[] {
  return readFileSync(hostHome.paths.logPath, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test('a process a call started exits by itself once its wait has passed after the last answered call, records what started it, why it ended and how long it ran, and leaves the brain server it started running', async () => {
  const host = start(['--port', String(await freePort()), '--trigger', 'pipe'], {
    [TEST_IDLE_WAIT_ENV]: String(SHORTENED_WAIT_MS),
  });
  const { control, discovery } = await host.confirmed();
  clients.push(control);
  const token = host.token();
  if (token === null) throw new Error('the host wrote no gateway token');
  expect(await sendExec(discovery.url, token, 'ls')).not.toContain('"isError":true');

  expect(await exited(host)).toBe(0);
  const server = readServerLock(notesLockDir);
  if (server === null) throw new Error('the call left no running brain server');
  expect(isProcessAlive(server.pid)).toBe(true);
  const events = logEvents();
  expect(events).toContainEqual(
    expect.objectContaining({
      event: 'background-host.serving',
      trigger: 'pipe',
      startedFor: 'call',
      firstWaitMs: IDLE_WAIT_MS,
    }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({ event: 'background-host.call.arrived', way: 'gateway' }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({ event: 'background-host.call.answered', way: 'gateway' }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({ event: 'background-host.idle-end', reason: 'idle' }),
  );
  const stopping = events.find((entry) => entry.event === 'background-host.stopping');
  expect(stopping).toMatchObject({ reason: 'idle', trigger: 'pipe' });
  expect(stopping?.ranMs).toBeGreaterThanOrEqual(SHORTENED_WAIT_MS);
}, 90_000);

test('the next call that needs the process after it was killed starts it again', async () => {
  const otherBrain = await createLocalFolderBrain('other', {
    stateRoot: testStateRoot(),
    channel: 'cloud',
    home: hostHome.home,
  });
  lockDirs.push(otherBrain.lockDir);
  const port = await freePort();
  let launches = 0;
  const launch = () => {
    launches++;
    start(['--port', String(port)]);
  };
  const dispatch = dispatcher(launch);
  expect(JSON.stringify(await dispatch(exec('ls')))).not.toContain('"isError":true');
  const [first] = hosts;
  if (first === undefined) throw new Error('the call started no process');
  first.child.kill('SIGKILL');
  await exited(first);

  const other = dispatcher(launch, undefined, 'projects/other');
  expect(JSON.stringify(await other(exec('ls')))).not.toContain('"isError":true');
  expect(launches).toBe(2);
}, 120_000);

test('a call that arrives once the end has begun is refused on every way in before it has any effect, the status read says it is ending, and the next start answers the call once', async () => {
  const host = start(
    ['--port', String(await freePort()), '--host-kind', 'app', '--trigger', 'pipe'],
    {
      OK_DESKTOP_E2E_SMOKE: '1',
      OK_CLOUD_TEST_CREDENTIAL_SEED: '[]',
      [TEST_IDLE_WAIT_ENV]: String(SHORTENED_WAIT_MS),
    },
  );
  const { control: ps } = await host.confirmed();
  clients.push(ps);
  const connectAs = async (client: 'app') => {
    const connected = await connectControlSocket(hostHome.paths.controlSocketPath, {
      client,
      version: 'test',
    });
    clients.push(connected);
    return connected;
  };
  const holding = await connectAs('app');
  await holding.request(HOLD_REQUEST, {});
  await answerACommandWhileHeld(ps);
  const windows = await connectAs('app');
  const page = await openPageSession(
    LocalEndpointReplySchema.parse(await windows.request(LOCAL_ENDPOINT_REQUEST, {})),
  );
  pages.push(page);
  let launches = 0;
  const port = await freePort();
  const late = heldFetch();
  const dispatch = dispatcher(() => {
    launches++;
    start(['--port', String(port)]);
  }, late.send);
  const resent = joined(dispatch(exec('echo x >> once.md')));
  await late.headersArrived;

  holding.close();
  await expect
    .poll(
      async () =>
        ProcessLifetimeSchema.parse(
          ((await ps.request('status')) as { lifetime: unknown }).lifetime,
        ),
      SEEN_WITHIN,
    )
    .toEqual({ state: 'ending', reason: 'idle' });
  await expect(ps.request('stop-project', { name: 'notes' })).rejects.toMatchObject({
    code: 'ending',
  });
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  expect(await requestCloudTokenResult(hostHome.home, 'https://cloud.example/native/mcp')).toEqual({
    kind: 'no-app',
  });
  expect((await page.request({ path: '/v1/local/device/settings' })).status).toBe(503);

  late.finish();
  const refused = await late.firstAnswer;
  expect(refused.status).toBe(503);
  expect(refused.text).toContain('"code":"host-ending"');
  expect(await exited(host)).toBe(0);

  expect(JSON.stringify(await resent)).not.toContain('"isError":true');
  expect(launches).toBe(1);
  const read = (await joined(dispatch(exec('cat once.md')))) as {
    structuredContent?: { stdout?: string };
  };
  expect(read.structuredContent?.stdout).toBe('x\n');
}, 120_000);

test('a request whose body never finishes does not hold the idle end open: the process exits cleanly and a call sent meanwhile is answered once by the next start', async () => {
  const host = start(
    ['--port', String(await freePort()), '--host-kind', 'app', '--trigger', 'pipe'],
    { ...IN_SMOKE_SANDBOX, [TEST_IDLE_WAIT_ENV]: String(SHORTENED_WAIT_MS) },
  );
  const { control: ps, discovery } = await host.confirmed();
  clients.push(ps);
  const token = host.token();
  if (token === null) throw new Error('the host wrote no gateway token');
  const holding = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(holding);
  await holding.request(HOLD_REQUEST, {});
  await answerACommandWhileHeld(ps);
  const stalled = heldExec(discovery.url, token, 'echo stalled >> once.md');
  expect(await stalled.headersArrived).toBe(true);

  holding.close();
  await expect
    .poll(
      async () =>
        ProcessLifetimeSchema.parse(
          ((await ps.request('status')) as { lifetime: unknown }).lifetime,
        ),
      SEEN_WITHIN,
    )
    .toEqual({ state: 'ending', reason: 'idle' });

  let launches = 0;
  const port = await freePort();
  const dispatch = dispatcher(() => {
    launches++;
    start(['--port', String(port)]);
  });
  const resent = joined(dispatch(exec('echo x >> once.md')));

  expect(await exited(host)).toBe(0);
  expect(await stalled.answer).toBe('');
  expect(JSON.stringify(await resent)).not.toContain('"isError":true');
  expect(launches).toBe(1);
  const read = (await joined(dispatch(exec('cat once.md')))) as {
    structuredContent?: { stdout?: string };
  };
  expect(read.structuredContent?.stdout).toBe('x\n');
}, 120_000);

test('a folder sync command sent while the process is ending waits for it to go and is answered by the next start, as a running process answers it', async () => {
  const host = start(
    ['--port', String(await freePort()), '--host-kind', 'app', '--trigger', 'pipe'],
    { ...IN_SMOKE_SANDBOX, [TEST_IDLE_WAIT_ENV]: String(SHORTENED_WAIT_MS) },
  );
  const { control: ps, discovery } = await host.confirmed();
  clients.push(ps);
  const token = host.token();
  if (token === null) throw new Error('the host wrote no gateway token');
  const holding = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(holding);
  await holding.request(HOLD_REQUEST, {});
  await answerACommandWhileHeld(ps);
  const late = heldExec(discovery.url, token, 'ls');
  expect(await late.headersArrived).toBe(true);
  holding.close();
  await expect
    .poll(
      async () =>
        ProcessLifetimeSchema.parse(
          ((await ps.request('status')) as { lifetime: unknown }).lifetime,
        ),
      SEEN_WITHIN,
    )
    .toEqual({ state: 'ending', reason: 'idle' });

  let launches = 0;
  const port = await freePort();
  const client = createGatewayClient({
    paths: hostHome.paths,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    version: 'test',
    client: 'cli',
    launch: () => {
      launches++;
      start(['--port', String(port)], IN_SMOKE_SANDBOX);
      return undefined;
    },
    waitMs: 30_000,
  });
  const startAsked = Promise.withResolvers<void>();
  const startHost = () => {
    startAsked.resolve();
    return client.start();
  };
  const status = ['status', '--brain', 'https://cloud.example/projects/aaaa', '--format', 'json'];
  const during = joined(folderSync(status, startHost));

  expect(await Promise.race([startAsked.promise.then(() => null), during])).toBeNull();
  expect(isProcessAlive(discovery.pid)).toBe(true);
  late.finish();
  expect(await late.answer).toMatch(/^HTTP\/1\.1 503 /);
  expect(await exited(host)).toBe(0);
  const answered = await during;
  expect(answered.out).not.toMatch(/host-stopping|host-not-running/);
  expect(answered).toEqual(await joined(folderSync(status, () => client.start())));
  expect(launches).toBe(1);
}, 120_000);

test('a folder sync command whose request the process it confirmed refuses as ending is answered by the next start', async () => {
  const host = start(
    ['--port', String(await freePort()), '--host-kind', 'app', '--trigger', 'pipe'],
    { ...IN_SMOKE_SANDBOX, [TEST_IDLE_WAIT_ENV]: String(SHORTENED_WAIT_MS) },
  );
  const { control: ps, discovery } = await host.confirmed();
  clients.push(ps);
  const token = host.token();
  if (token === null) throw new Error('the host wrote no gateway token');
  const holding = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(holding);
  await holding.request(HOLD_REQUEST, {});
  await answerACommandWhileHeld(ps);
  const late = heldExec(discovery.url, token, 'ls');
  expect(await late.headersArrived).toBe(true);

  let launches = 0;
  const port = await freePort();
  const client = createGatewayClient({
    paths: hostHome.paths,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    version: 'test',
    client: 'cli',
    launch: () => {
      launches++;
      start(['--port', String(port)], IN_SMOKE_SANDBOX);
      return undefined;
    },
    waitMs: 30_000,
  });
  const startAsked = Promise.withResolvers<void>();
  const startHost = () => {
    startAsked.resolve();
    return client.start();
  };
  const ownerCheck = holdNextOwnerCheck();
  const status = ['status', '--brain', 'https://cloud.example/projects/aaaa', '--format', 'json'];
  const during = joined(folderSync(status, startHost));
  await ownerCheck.reached;
  holding.close();
  await expect
    .poll(
      async () =>
        ProcessLifetimeSchema.parse(
          ((await ps.request('status')) as { lifetime: unknown }).lifetime,
        ),
      SEEN_WITHIN,
    )
    .toEqual({ state: 'ending', reason: 'idle' });
  ownerCheck.release();

  expect(await Promise.race([startAsked.promise.then(() => null), during])).toBeNull();
  late.finish();
  expect(await late.answer).toMatch(/^HTTP\/1\.1 503 /);
  expect(await exited(host)).toBe(0);
  const answered = await during;
  expect(answered.out).not.toMatch(/host-stopping|host-not-running/);
  expect(answered).toEqual(await joined(folderSync(status, () => client.start())));
  expect(launches).toBe(1);
}, 120_000);

function installWithItsOwnEntry() {
  const resources = join(hostHome.home, 'install', 'Contents', 'Resources');
  const dist = join(resources, 'cli', 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(resources, 'app.asar'), 'the installed build');
  const starts = join(hostHome.home, 'starts-from-the-install');
  const entry = join(dist, 'cli.mjs');
  writeFileSync(
    entry,
    [
      "import { appendFileSync } from 'node:fs';",
      "if (process.argv[2] === 'host' && process.argv[3] === '--host-kind')",
      `  appendFileSync(${JSON.stringify(starts)}, process.pid + '\\n');`,
      `await import(${JSON.stringify(pathToFileURL(CLI_ENTRY).href)});`,
    ].join('\n'),
  );
  return {
    entry,
    replace: () => {
      const next = join(resources, 'app.asar.next');
      writeFileSync(next, 'the next build');
      renameSync(next, join(resources, 'app.asar'));
    },
    starts: () =>
      existsSync(starts) ? readFileSync(starts, 'utf8').split('\n').filter(Boolean) : [],
  };
}

test('a process whose install is replaced takes no new call: one sent to it while a call is in progress is refused before any effect, and once that call is answered it ends and starts nothing, and a call made meanwhile is answered once by a new start', async () => {
  const install = installWithItsOwnEntry();
  const port = await freePort();
  const host = startHostProcess({ ...hostHome, env: env() }, ['--port', String(port)], {
    entry: install.entry,
  });
  hosts.push(host);
  const { control: observer } = await host.confirmed();
  clients.push(observer);
  const announced: unknown[] = [];
  await observer.subscribe(['menu'], (_topic, event) => {
    if (event.kind === 'stopping') announced.push(event.reason);
  });
  const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(app);
  const asked = Promise.withResolvers<void>();
  const answer = gate();
  app.answer(async (kind) => {
    if (kind !== QUIT_WINDOWS_ASK) return null;
    asked.resolve();
    await answer.opened;
    return { answer: 'stayed' };
  });
  const command = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  clients.push(command);
  const inProgress = joined(
    command.request(QUIT_REQUEST, { by: 'menu' }).then(
      (reply) => ({ answered: reply }),
      (error: unknown) => ({ cut: String(error) }),
    ),
  );
  await asked.promise;

  install.replace();
  const nextMenuBar = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'tray',
    version: 'test',
  });
  clients.push(nextMenuBar);
  await nextMenuBar.request(HOLD_REQUEST, {}).catch((error: unknown) => {
    if (!(error instanceof ControlError && error.code === 'ending')) throw error;
  });
  expect(
    ProcessLifetimeSchema.parse(
      ((await observer.request('status')) as { lifetime: unknown }).lifetime,
    ),
  ).toEqual({ state: 'ending', reason: 'bundle-replaced' });

  const token = host.token();
  if (token === null) throw new Error('the host wrote no gateway token');
  const url = `http://127.0.0.1:${port}`;
  const refused = await sendExec(url, token, 'echo y >> once.md');
  expect(refused).toContain('"code":"host-ending"');
  let launches = 0;
  const dispatch = dispatcher(() => {
    launches++;
    start(['--port', String(port)]);
  });
  const resent = joined(dispatch(exec('echo x >> once.md')));
  expect(host.child.exitCode).toBeNull();
  expect(launches).toBe(0);

  answer.open();
  expect(await inProgress).toEqual({ answered: { outcome: 'stayed' } });
  expect(await exited(host)).toBe(0);
  expect(announced).toEqual(['bundle-replaced']);
  expect(JSON.stringify(await resent)).not.toContain('"isError":true');
  expect(launches).toBe(1);
  const read = (await joined(dispatch(exec('cat once.md')))) as {
    structuredContent?: { stdout?: string };
  };
  expect(read.structuredContent?.stdout).toBe('x\n');
  expect(install.starts()).toEqual([String(host.child.pid)]);
}, 120_000);
