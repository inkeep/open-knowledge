import { rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import {
  type ControlClient,
  cloudTokenSocketPath,
  connectControlSocket,
  FILE_LOCK_DEFAULT_TIMEOUT_MS,
  HOLD_REQUEST,
  LOCAL_ENDPOINT_REQUEST,
  LocalEndpointReplySchema,
  PIPE_RECONNECT_POLL_MS,
  type ProcessHolds,
  ProcessHoldsSchema,
  QUIT_REQUEST,
  QUIT_WINDOWS_ASK,
  thisComputersSettingsFile,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { openPageSession, type PageSession } from '../endpoint/page-stand-in.test-helper.ts';
import {
  type HarnessSession,
  startHarnessSession,
} from '../testing/harness-simulator.test-helper.ts';
import {
  CLI_ENTRY,
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  startHostProcess,
} from '../testing/host-process.test-helper.ts';

const SEEN_WITHIN = { timeout: 10_000, interval: 20 };

let hostHome: HostHome;
let hosts: HostProcess[];
let clients: ControlClient[];
let pages: PageSession[];
let sessions: HarnessSession[];
let cleanups: (() => void)[];

beforeEach(() => {
  hostHome = createHostHome();
  hosts = [];
  clients = [];
  pages = [];
  sessions = [];
  cleanups = [];
});

afterEach(async () => {
  for (const cleanup of cleanups) cleanup();
  for (const session of sessions) await session.close().catch(() => undefined);
  for (const page of pages) page.drop();
  for (const client of clients) client.close();
  for (const host of hosts) {
    host.sigkill();
    await host.exited;
  }
  hostHome.remove();
}, 60_000);

async function startAppHost() {
  const host = startHostProcess(
    {
      ...hostHome,
      env: { ...hostHome.env, OK_DESKTOP_E2E_SMOKE: '1', OK_CLOUD_TEST_CREDENTIAL_SEED: '[]' },
    },
    ['--port', String(await freePort()), '--host-kind', 'app'],
  );
  hosts.push(host);
  const { control, discovery } = await host.confirmed();
  clients.push(control);
  return { host, ps: control, url: discovery.url };
}

async function connectAs(client: 'app' | 'tray' | 'cli'): Promise<ControlClient> {
  const connected = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client,
    version: 'test',
  });
  clients.push(connected);
  return connected;
}

async function holdsOf(ps: ControlClient): Promise<ProcessHolds> {
  const status = (await ps.request('status')) as { holds?: unknown };
  return ProcessHoldsSchema.parse(status.holds);
}

const oneCall: ProcessHolds = [{ kind: 'call', count: 1 }];

interface HeldSettingsWrites {
  readonly free: () => void;
  readonly whileHeld: () => { timeout: number; interval: number; message: string };
}

function holdSettingsWrites(): HeldSettingsWrites {
  const lock = `${thisComputersSettingsFile(hostHome.paths).path}.lock`;
  writeFileSync(lock, '', { flag: 'wx' });
  const givesUpAt = Date.now() + FILE_LOCK_DEFAULT_TIMEOUT_MS;
  const free = () => rmSync(lock, { force: true });
  cleanups.push(free);
  const whileHeld = () => {
    const timeout = givesUpAt - Date.now();
    if (timeout <= 0)
      throw new Error(
        `the held settings write gave up waiting on its lock (${FILE_LOCK_DEFAULT_TIMEOUT_MS}ms) before this wait began`,
      );
    return {
      timeout,
      interval: SEEN_WITHIN.interval,
      message: `seen while the held settings write still waits on its lock (${FILE_LOCK_DEFAULT_TIMEOUT_MS}ms)`,
    };
  };
  return { free, whileHeld };
}

async function recordedOnThisComputer(): Promise<unknown> {
  const app = await connectAs('app');
  const page = await openPageSession(
    LocalEndpointReplySchema.parse(await app.request(LOCAL_ENDPOINT_REQUEST, {})),
  );
  try {
    const read = await page.request({ path: '/v1/local/device/settings' });
    return (JSON.parse(read.body) as { settings: Record<string, { value: unknown }> }).settings[
      'diagnostics.record'
    ]?.value;
  } finally {
    page.drop();
    app.close();
  }
}

function settingsCall(url: string, token: string, record: boolean) {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 'held',
    method: 'tools/call',
    params: {
      name: 'settings',
      arguments: { op: { kind: 'update_device', set: { 'diagnostics.record': record } } },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'holds-test', version: 'test' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  });
  const sent = request(`${url}/mcp`, {
    method: 'POST',
    agent: false,
    headers: {
      'openknowledge-connection-type': 'local_mcp',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/call',
      'mcp-name': 'settings',
      'mcp-protocol-version': '2026-07-28',
    },
  });
  const answered = new Promise<number>((resolve, reject) => {
    sent.once('response', (response) => {
      response.resume();
      response.once('end', () => resolve(response.statusCode ?? 0));
    });
    sent.once('error', reject);
  });
  sent.end(body);
  return { answered, drop: () => sent.destroy() };
}

function tokenSocketPath(): string {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  try {
    return cloudTokenSocketPath(hostHome.home);
  } finally {
    vi.unstubAllEnvs();
  }
}

function tokenRequest(frame: Record<string, unknown>) {
  const socket = connect(tokenSocketPath());
  const answered = new Promise<string>((resolve, reject) => {
    let text = '';
    socket.on('data', (chunk) => {
      text += String(chunk);
    });
    socket.once('end', () => resolve(text));
    socket.once('error', reject);
  });
  socket.write(`${JSON.stringify(frame)}\n`);
  return { answered, drop: () => socket.destroy() };
}

test('a command on the control socket holds from when it is accepted until its answer is written, and its lost link lets go while its work still runs', async () => {
  const { ps } = await startAppHost();
  const app = await connectAs('app');
  const asked: PromiseWithResolvers<unknown>[] = [];
  const answers: PromiseWithResolvers<unknown>[] = [];
  app.answer((kind) => {
    if (kind !== QUIT_WINDOWS_ASK) return null;
    const answer = Promise.withResolvers<unknown>();
    answers.push(answer);
    asked.shift()?.resolve(undefined);
    return answer.promise;
  });
  expect(await holdsOf(ps)).toEqual([]);

  const answeredCaller = await connectAs('cli');
  const firstAsk = Promise.withResolvers<unknown>();
  asked.push(firstAsk);
  const answered = answeredCaller.request(QUIT_REQUEST, { by: 'menu' });
  await firstAsk.promise;
  expect(await holdsOf(ps)).toEqual(oneCall);
  answers[0]?.resolve({ answer: 'stayed' });
  expect(await answered).toEqual({ outcome: 'stayed' });
  await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual([]);

  const droppedCaller = await connectAs('cli');
  const secondAsk = Promise.withResolvers<unknown>();
  asked.push(secondAsk);
  void droppedCaller.request(QUIT_REQUEST, { by: 'menu' }).catch(() => undefined);
  await secondAsk.promise;
  expect(await holdsOf(ps)).toEqual(oneCall);
  droppedCaller.close();
  await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual([]);
  answers[1]?.resolve({ answer: 'stayed' });
}, 60_000);

test('a request on the token socket holds from when it is accepted until its answer is written, and its lost link lets go while its work still runs', async () => {
  const { ps } = await startAppHost();
  const app = await connectAs('app');
  const updates: PromiseWithResolvers<unknown>[] = [];
  const asked: PromiseWithResolvers<unknown>[] = [];
  app.answer((kind) => {
    if (kind !== 'update-from-cli') return null;
    const update = Promise.withResolvers<unknown>();
    updates.push(update);
    asked.shift()?.resolve(undefined);
    return update.promise;
  });
  const report = { current: '1.0.0', available: null, action: 'up-to-date', channel: 'cloud' };

  const firstAsk = Promise.withResolvers<unknown>();
  asked.push(firstAsk);
  const answered = tokenRequest({ update: { install: false } });
  await firstAsk.promise;
  expect(await holdsOf(ps)).toEqual(oneCall);
  updates[0]?.resolve(report);
  expect(JSON.parse(await answered.answered)).toEqual({ update: report });
  await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual([]);

  const secondAsk = Promise.withResolvers<unknown>();
  asked.push(secondAsk);
  const dropped = tokenRequest({ update: { install: false } });
  dropped.answered.catch(() => undefined);
  await secondAsk.promise;
  expect(await holdsOf(ps)).toEqual(oneCall);
  dropped.drop();
  await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual([]);
  updates[1]?.resolve(report);
}, 60_000);

test('a tool call through the gateway holds from when it is accepted until its answer is written, and its lost link lets go while its work still runs', async () => {
  const { host, ps, url } = await startAppHost();
  const token = host.token();
  if (token === null) throw new Error('the host wrote no gateway token');

  const held = holdSettingsWrites();
  const answered = settingsCall(url, token, false);
  await expect.poll(() => holdsOf(ps), held.whileHeld()).toEqual(oneCall);
  held.free();
  expect(await answered.answered).toBe(200);
  await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual([]);
  expect(await recordedOnThisComputer()).toBe(false);

  const heldAgain = holdSettingsWrites();
  const dropped = settingsCall(url, token, true);
  dropped.answered.catch(() => undefined);
  await expect.poll(() => holdsOf(ps), heldAgain.whileHeld()).toEqual(oneCall);
  dropped.drop();
  await expect.poll(() => holdsOf(ps), heldAgain.whileHeld()).toEqual([]);
  heldAgain.free();
  await expect.poll(recordedOnThisComputer, SEEN_WITHIN).toBe(true);
}, 60_000);

test('a call from a window on the local endpoint holds from when it is accepted until its answer is written, and its lost link lets go while its work still runs', async () => {
  const { ps } = await startAppHost();
  const app = await connectAs('app');
  const endpoint = LocalEndpointReplySchema.parse(await app.request(LOCAL_ENDPOINT_REQUEST, {}));
  const change = { method: 'PATCH', path: '/v1/local/device/settings' } as const;

  const page = await openPageSession(endpoint);
  pages.push(page);
  const answered = page.open({ ...change, unfinishedBody: '{"set":' });
  await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual(oneCall);
  answered.finish('{"diagnostics.record":false}}');
  expect(Number((await answered.head)[':status'])).toBe(200);
  await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual([]);

  expect(await recordedOnThisComputer()).toBe(false);

  const lost = await openPageSession(endpoint);
  pages.push(lost);
  const held = holdSettingsWrites();
  lost
    .open({ ...change, body: JSON.stringify({ set: { 'diagnostics.record': true } }) })
    .head.catch(() => undefined);
  await expect.poll(() => holdsOf(ps), held.whileHeld()).toEqual(oneCall);
  lost.drop();
  await expect.poll(() => holdsOf(ps), held.whileHeld()).toEqual([]);
  held.free();
  await expect.poll(recordedOnThisComputer, SEEN_WITHIN).toBe(true);
}, 60_000);

test('the app and the icon hold only by asking on their connection, each connection’s hold ends with it, and nothing else on a connection holds', async () => {
  const { ps } = await startAppHost();
  const firstApp = await connectAs('app');
  const tray = await connectAs('tray');
  await firstApp.request('folder-states', {});
  expect(await holdsOf(ps)).toEqual([]);

  expect(await firstApp.request(HOLD_REQUEST, {})).toBeNull();
  expect(await firstApp.request(HOLD_REQUEST, {})).toBeNull();
  expect(await holdsOf(ps)).toEqual([{ kind: 'app', count: 1 }]);
  await tray.request(HOLD_REQUEST, {});
  expect(await holdsOf(ps)).toEqual([
    { kind: 'app', count: 1 },
    { kind: 'icon', count: 1 },
  ]);

  const reconnectedApp = await connectAs('app');
  await reconnectedApp.request(HOLD_REQUEST, {});
  expect(await holdsOf(ps)).toEqual([
    { kind: 'app', count: 2 },
    { kind: 'icon', count: 1 },
  ]);
  firstApp.close();
  await expect
    .poll(() => holdsOf(ps), SEEN_WITHIN)
    .toEqual([
      { kind: 'app', count: 1 },
      { kind: 'icon', count: 1 },
    ]);
  tray.close();
  await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual([{ kind: 'app', count: 1 }]);
  reconnectedApp.close();
  await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual([]);

  const cli = await connectAs('cli');
  await expect(cli.request(HOLD_REQUEST, {})).rejects.toMatchObject({ code: 'unsupported' });
  const app = await connectAs('app');
  await expect(app.request(HOLD_REQUEST, { forever: true })).rejects.toMatchObject({
    code: 'bad-request',
  });
  expect(await holdsOf(ps)).toEqual([]);
}, 60_000);

test('a connector left connected and quiet holds nothing while it probes the process', async () => {
  const { ps } = await startAppHost();
  const env = Object.fromEntries(
    Object.entries(hostHome.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const connector = await startHarnessSession(
    { command: process.execPath, args: [CLI_ENTRY, 'mcp'] },
    { cwd: hostHome.home, env },
  );
  sessions.push(connector);
  const quietUntil = Date.now() + 2.5 * PIPE_RECONNECT_POLL_MS;
  const seen: ProcessHolds[] = [];
  while (Date.now() < quietUntil) {
    seen.push(await holdsOf(ps));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(seen.length).toBeGreaterThan(1);
  expect(seen.filter((holds) => holds.length > 0)).toEqual([]);

  const app = await connectAs('app');
  await app.request(HOLD_REQUEST, {});
  expect(await holdsOf(ps)).toEqual([{ kind: 'app', count: 1 }]);
}, 90_000);
