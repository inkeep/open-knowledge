import { rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import {
  APP_WINDOWS_REQUEST,
  type ControlClient,
  cloudTokenSocketPath,
  connectControlSocket,
  GATEWAY_OWNER_PROOF_PATH,
  HOLD_REQUEST,
  type HostTrigger,
  type ProcessHolds,
  ProcessHoldsSchema,
  type ProcessLifetime,
  ProcessLifetimeSchema,
  readGatewayToken,
  thisComputersSettingsFile,
} from '@inkeep/openknowledge-core/server';
import { MCP_SESSION_ID_HEADER } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { AGENT_HEARTBEAT_PATH } from '../status/activity.ts';
import { controlledClock } from '../testing/controlled-clock.test-helper.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';
import type { SteadyClock } from './holds.ts';
import { type BackgroundHost, runBackgroundHost } from './run-host.ts';

const TEN_MINUTES = 10 * 60_000;
const SEEN_WITHIN = { timeout: 10_000, interval: 20 };

let hostHome: HostHome;
let host: BackgroundHost | undefined;
let clients: ControlClient[];

beforeEach(() => {
  hostHome = createHostHome();
  host = undefined;
  clients = [];
});

afterEach(async () => {
  for (const client of clients) client.close();
  await host?.stop('stop');
  vi.useRealTimers();
  vi.unstubAllEnvs();
  hostHome.remove();
}, 60_000);

async function start(trigger: HostTrigger, clock?: SteadyClock) {
  for (const [name, value] of Object.entries({
    HOME: hostHome.home,
    OPENKNOWLEDGE_CHANNEL: 'cloud',
    OK_DESKTOP_E2E_SMOKE: '1',
    OK_CLOUD_TEST_CREDENTIAL_SEED: '[]',
  }))
    vi.stubEnv(name, value);
  const started = await runBackgroundHost({
    kind: 'app',
    trigger,
    channel: 'cloud',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    port: await freePort(),
    bundlePath: null,
    ...(clock === undefined ? {} : { clock }),
  });
  if (typeof started === 'string') throw new Error(`the host did not start (${started})`);
  host = started;
  const ps = await connectAs('cli');
  const token = readGatewayToken(started.paths.tokenPath);
  if (token === null) throw new Error('the host wrote no gateway token');
  return { started, ps, token };
}

async function connectAs(client: 'app' | 'cli'): Promise<ControlClient> {
  const connected = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client,
    version: 'test',
  });
  clients.push(connected);
  return connected;
}

async function lifetimeOf(ps: ControlClient): Promise<ProcessLifetime> {
  const status = (await ps.request('status')) as { lifetime?: unknown };
  return ProcessLifetimeSchema.parse(status.lifetime);
}

async function holdsOf(ps: ControlClient): Promise<ProcessHolds> {
  const status = (await ps.request('status')) as { holds?: unknown };
  return ProcessHoldsSchema.parse(status.holds);
}

function gatewaySend(
  url: string,
  token: string,
  path: string,
  method: 'GET' | 'POST',
  body?: unknown,
  extra: Readonly<Record<string, string>> = {},
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const sent = request(`${url}${path}`, {
      method,
      agent: false,
      headers: {
        'openknowledge-connection-type': 'local_mcp',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        ...extra,
      },
    });
    sent.once('response', (response) => {
      let body = '';
      response.on('data', (chunk) => {
        body += String(chunk);
      });
      response.once('end', () => resolve({ status: response.statusCode ?? 0, body }));
    });
    sent.once('error', reject);
    sent.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'idle-end-test', version: 'test' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

function tokenRequest(resource: string): Promise<string> {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  const socket = connect(cloudTokenSocketPath(hostHome.home));
  return new Promise((resolve, reject) => {
    let text = '';
    socket.on('data', (chunk) => {
      text += String(chunk);
    });
    socket.once('end', () => resolve(text));
    socket.once('error', reject);
    socket.write(`${JSON.stringify({ resource })}\n`);
  });
}

test('a process started for a call ends ten minutes after its last answered call; an answered call of any outcome, a token request and a command restart the ten minutes, and nothing else does', async () => {
  const time = controlledClock();
  const { started, ps, token } = await start('pipe', time.clock);
  const waitLeft = async () => {
    const lifetime = await lifetimeOf(ps);
    if (lifetime.state !== 'serving') throw new Error(`not serving: ${JSON.stringify(lifetime)}`);
    return lifetime.waitEndsInMs;
  };
  expect(await waitLeft()).toBe(TEN_MINUTES);

  time.advance(60_000);
  expect(await waitLeft()).toBe(TEN_MINUTES - 60_000);
  for (const method of ['server/discover', 'tools/list'])
    expect(
      await gatewaySend(
        started.url,
        token,
        '/mcp',
        'POST',
        { jsonrpc: '2.0', id: method, method, params: { _meta: META } },
        { 'mcp-method': method },
      ),
    ).toMatchObject({ status: 200 });
  expect(
    await gatewaySend(
      started.url,
      token,
      AGENT_HEARTBEAT_PATH,
      'POST',
      { pipePid: process.pid },
      { [MCP_SESSION_ID_HEADER]: 'idle-end-connector' },
    ),
  ).toMatchObject({ status: 204 });
  expect(
    await gatewaySend(
      started.url,
      token,
      `${GATEWAY_OWNER_PROOF_PATH}?nonce=${'a'.repeat(64)}`,
      'GET',
    ),
  ).toMatchObject({ status: 200 });
  const app = await connectAs('app');
  await app.request(HOLD_REQUEST, {});
  await app.request(APP_WINDOWS_REQUEST, { projects: [] });
  app.close();
  await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual([]);
  expect(await waitLeft()).toBe(TEN_MINUTES - 60_000);

  const failed = await gatewaySend(
    started.url,
    token,
    '/mcp',
    'POST',
    {
      jsonrpc: '2.0',
      id: 'failed-call',
      method: 'tools/call',
      params: {
        name: 'exec',
        arguments: { brain: 'projects/no-such-brain', command: 'ls' },
        _meta: META,
      },
    },
    { 'mcp-method': 'tools/call', 'mcp-name': 'exec' },
  );
  expect(failed.status).toBe(200);
  expect(failed.body).toContain('"isError":true');
  expect(await waitLeft()).toBe(TEN_MINUTES);

  time.advance(60_000);
  expect(await tokenRequest('https://cloud.example/native/mcp')).toContain('error');
  expect(await waitLeft()).toBe(TEN_MINUTES);

  time.advance(60_000);
  expect(await ps.request('stop-project', { name: 'no-such-brain' })).toMatchObject({
    kind: 'unknown',
  });
  expect(await waitLeft()).toBe(TEN_MINUTES);

  time.advance(TEN_MINUTES - 1);
  expect(await lifetimeOf(ps)).toEqual({ state: 'serving', waitEndsInMs: 1 });
  time.advance(1);
  expect(await started.stopped).toBe('idle');
  host = undefined;
}, 90_000);

test('a call still open when the ten minutes would have run out restarts them from its answer, not from its arrival', async () => {
  const time = controlledClock();
  const { started, ps, token } = await start('pipe', time.clock);
  const lock = `${thisComputersSettingsFile(hostHome.paths).path}.lock`;
  writeFileSync(lock, '', { flag: 'wx' });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const answered = gatewaySend(
      started.url,
      token,
      '/mcp',
      'POST',
      {
        jsonrpc: '2.0',
        id: 'held-call',
        method: 'tools/call',
        params: {
          name: 'settings',
          arguments: { op: { kind: 'update_device', set: { 'diagnostics.record': false } } },
          _meta: META,
        },
      },
      { 'mcp-method': 'tools/call', 'mcp-name': 'settings' },
    );
    await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual([{ kind: 'call', count: 1 }]);
    time.advance(TEN_MINUTES);
    rmSync(lock, { force: true });
    expect(await answered).toMatchObject({ status: 200 });
    vi.useRealTimers();
    await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual([]);
    expect(await lifetimeOf(ps)).toEqual({ state: 'serving', waitEndsInMs: TEN_MINUTES });
  } finally {
    rmSync(lock, { force: true });
  }
}, 60_000);

test.each([
  ['pipe', TEN_MINUTES],
  ['cli', TEN_MINUTES],
  ['app', 20_000],
  ['menu', 20_000],
  ['login', 20_000],
] as const)(
  'a start made by %s first waits %i ms once it can answer',
  async (trigger, first) => {
    const time = controlledClock();
    const { started, ps } = await start(trigger, time.clock);
    expect(await lifetimeOf(ps)).toEqual({ state: 'serving', waitEndsInMs: first });
    if (trigger !== 'app') return;
    time.advance(first - 1);
    expect(await lifetimeOf(ps)).toEqual({ state: 'serving', waitEndsInMs: 1 });
    time.advance(1);
    expect(await started.stopped).toBe('idle');
    host = undefined;
  },
  60_000,
);

test('a change of the computer’s date and time moves nothing', async () => {
  const { ps } = await start('pipe');
  vi.useFakeTimers({ toFake: ['Date'] });
  for (const shift of [24 * 60 * 60_000, -48 * 60 * 60_000]) {
    vi.setSystemTime(Date.now() + shift);
    const app = await connectAs('app');
    await app.request(HOLD_REQUEST, {});
    app.close();
    await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual([]);
    const lifetime = await lifetimeOf(ps);
    expect(lifetime.state).toBe('serving');
    expect(lifetime.state === 'serving' && lifetime.waitEndsInMs).toBeGreaterThan(
      TEN_MINUTES - 60_000,
    );
  }
}, 60_000);
