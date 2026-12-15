import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRemoteAccountAuth } from '@inkeep/openknowledge-core/cloud-auth';
import {
  LOCAL_ACCOUNT_PATH,
  LOCAL_ENDPOINT_EVENTS_PATH,
  LOCAL_ENDPOINT_STATE_HEADER,
  LocalAccountSchema,
} from '@inkeep/openknowledge-core/local-api';
import {
  BRAIN_AUTHENTICATION_CHALLENGE,
  BRAIN_INVALID_TOKEN_CHALLENGE,
} from '@inkeep/openknowledge-server/public-api-boundary';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type WebSocket from 'ws';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { filesHolding } from '../testing/files-holding.test-helper.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';
import {
  type CloudCall,
  type CloudReply,
  type CloudStandIn,
  startCloudStandIn,
} from './cloud-stand-in.test-helper.ts';
import {
  openPageSession,
  openPageSocket,
  type PageSession,
  type StandInAnswer,
} from './page-stand-in.test-helper.ts';

const keychain = vi.hoisted(() => ({
  vault: new Map<string, string>(),
  reads: 'working' as 'working' | 'failing',
}));

const browser = vi.hoisted(() => ({
  visit: undefined as ((authorizeUrl: string) => Promise<void>) | undefined,
}));

vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    readonly key: string;
    constructor(service: string, account: string) {
      this.key = `${service}\0${account}`;
    }
    getPassword() {
      if (keychain.reads === 'failing') throw new Error('the keyring is locked');
      return keychain.vault.get(this.key) ?? null;
    }
    setPassword(value: string) {
      keychain.vault.set(this.key, value);
    }
    deletePassword() {
      return keychain.vault.delete(this.key);
    }
  },
  findCredentialsAsync: async (service: string) =>
    [...keychain.vault.keys()]
      .filter((key) => key.startsWith(`${service}\0`))
      .map((key) => ({ account: key.slice(service.length + 1) })),
}));

vi.mock('../../native/native-config-static.ts', () => ({
  listKeyringAccounts: (service: string) =>
    [...keychain.vault.keys()]
      .filter((key) => key.startsWith(`${service}\0`))
      .map((key) => key.slice(service.length + 1)),
}));

vi.mock('../../commands/browser.ts', () => ({
  launchCloudLoginUrl: (url: string, done: (error: Error | null) => void) => {
    done(null);
    void browser.visit?.(url);
  },
}));

const { runBackgroundHost, SIMULATED_OFFLINE_MARKER } = await import('../host/run-host.ts');
const {
  connectControlSocket,
  LOCAL_ENDPOINT_REQUEST,
  LocalEndpointReplySchema,
  relayMethod,
  SIMULATED_OFFLINE_REQUEST,
  SimulatedOfflineReplySchema,
} = await import('@inkeep/openknowledge-core/server');

type Host = Exclude<Awaited<ReturnType<typeof runBackgroundHost>>, string>;
type Client = Awaited<ReturnType<typeof connectControlSocket>>;
type EndpointValue = ReturnType<typeof LocalEndpointReplySchema.parse>;

const ACCOUNT = { accountId: 'usr_forwardsession', email: 'person@example.com' };

const REFUSED_TOKEN = {
  'content-type': 'application/json',
  'www-authenticate': BRAIN_INVALID_TOKEN_CHALLENGE,
};

const UNAUTHORIZED_BODY = '{"code":"UNAUTHORIZED","message":"Unauthorized","defined":false}';

let hostHome: HostHome;
let cloud: CloudStandIn;
let host: Host | undefined;
let clients: Client[];
let sessions: PageSession[];
let streams: WebSocket[];

beforeEach(async () => {
  hostHome = createHostHome();
  clients = [];
  sessions = [];
  streams = [];
  keychain.vault.clear();
  keychain.reads = 'working';
  cloud = await startCloudStandIn(ACCOUNT);
  browser.visit = async (authorizeUrl) => {
    await fetch(cloud.authorize(authorizeUrl));
  };
  vi.stubEnv('OK_DESKTOP_E2E_SMOKE', '');
  vi.stubEnv('OK_CLOUD_ORIGIN', cloud.origin);
  vi.stubEnv('OK_CLOUD_ISSUER', cloud.issuer);
});

afterEach(async () => {
  await stopHost();
  await cloud.down();
  browser.visit = undefined;
  vi.unstubAllEnvs();
  hostHome.remove();
});

async function stopHost(): Promise<void> {
  for (const stream of streams.splice(0)) stream.terminate();
  for (const session of sessions.splice(0)) await session.close();
  for (const client of clients.splice(0)) client.close();
  await host?.stop('stop');
  host = undefined;
}

async function startHost() {
  const started = await runBackgroundHost({
    kind: 'app',
    trigger: 'app',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  if (typeof started === 'string') throw new Error(`the host did not start (${started})`);
  host = started;
  const control = await connectControlSocket(started.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(control);
  const endpoint: EndpointValue = LocalEndpointReplySchema.parse(
    await control.request(LOCAL_ENDPOINT_REQUEST, {}),
  );
  const page = await openPageSession(endpoint);
  sessions.push(page);
  const frontDoor = createRemoteAccountAuth(
    relayMethod((kind, params) => control.request(kind, params), 'front-door'),
  );
  return {
    endpoint,
    page,
    control,
    logPath: started.paths.logPath,
    signIn: () => frontDoor.ensure(cloud.origin, { interactive: true }),
    accountStatus: async () => {
      const answer = await page.request({ path: LOCAL_ACCOUNT_PATH });
      return LocalAccountSchema.parse(JSON.parse(answer.body)).kind;
    },
    openEventStream: async () => {
      const opened = await openPageSocket(endpoint, { path: LOCAL_ENDPOINT_EVENTS_PATH });
      if (opened.kind !== 'open')
        throw new Error(`the event stream was refused (${opened.status})`);
      streams.push(opened.socket);
      const types: string[] = [];
      opened.socket.on('message', (data) =>
        types.push((JSON.parse(String(data)) as { type: string }).type),
      );
      return types;
    },
  };
}

const ownCloudCall = (call: CloudCall) => call.target.startsWith('/mcp');

const forwarded = () => cloud.calls.filter((call) => !ownCloudCall(call));

function answerForwards(answer: (call: CloudCall, reply: CloudReply) => void) {
  cloud.answerApi((call, reply) =>
    ownCloudCall(call) ? reply.send(404, '{}') : answer(call, reply),
  );
}

function answeredInTurn(...answers: ((call: CloudCall, reply: CloudReply) => void)[]) {
  let turn = 0;
  answerForwards((call, reply) => {
    const answer = answers[Math.min(turn, answers.length - 1)];
    turn += 1;
    answer?.(call, reply);
  });
}

const refusedToken = (_call: CloudCall, reply: CloudReply) =>
  reply.send(401, UNAUTHORIZED_BODY, REFUSED_TOKEN);

const answered = (status: number, body: string) => (_call: CloudCall, reply: CloudReply) =>
  reply.send(status, body, { 'content-type': 'application/json' });

const ownState = (answer: StandInAnswer) => ({
  status: answer.status,
  state: answer.headers[LOCAL_ENDPOINT_STATE_HEADER],
});

const bearerOf = (call: CloudCall | undefined) => call?.headers.authorization;

test('a token the Cloud refuses is renewed once and the same call is sent once more, and the page gets the Cloud’s answer to it', async () => {
  answeredInTurn(refusedToken, answered(201, '{"threadId":"thread-1"}'));
  const app = await startHost();
  await app.signIn();
  const path = `/v1/brains/${randomUUID()}/comments?origin=page`;
  const body = '{"documentId":"doc-1","body":"First"}';

  const answer = await app.page.request({
    method: 'POST',
    path,
    body,
    headers: { 'content-type': 'application/json', 'idempotency-key': 'one-comment' },
  });

  expect(answer.status).toBe(201);
  expect(answer.body).toBe('{"threadId":"thread-1"}');
  const [first, resent] = forwarded();
  expect(forwarded()).toHaveLength(2);
  expect(cloud.renewals).toBe(1);
  expect(bearerOf(first)).toBe(`Bearer ${cloud.accessTokens[0]}`);
  expect(bearerOf(resent)).toBe(`Bearer ${cloud.accessTokens[1]}`);
  expect({ method: resent?.method, target: resent?.target, body: resent?.body }).toEqual({
    method: first?.method,
    target: first?.target,
    body: first?.body,
  });
  expect(resent?.body.toString('utf8')).toBe(body);
  const { authorization: _first, ...firstHeaders } = first?.headers ?? {};
  const { authorization: _resent, ...resentHeaders } = resent?.headers ?? {};
  expect(resentHeaders).toEqual(firstHeaders);
  expect(await app.accountStatus()).toBe('signed_in');
}, 60_000);

test('a second refusal of the token ends the session: the call gets signed-out, every open stream hears account, and later calls get signed-out without reaching the Cloud', async () => {
  answerForwards(refusedToken);
  const app = await startHost();
  await app.signIn();
  const heard = await app.openEventStream();

  const answer = await app.page.request({ path: '/v1/me' });

  expect(ownState(answer)).toEqual({ status: 401, state: 'signed_out' });
  expect(forwarded()).toHaveLength(2);
  expect(await app.accountStatus()).toBe('signed_out');
  await vi.waitFor(() => expect(heard).toContain('account'));
  await vi.waitFor(() => expect(cloud.revoked).toEqual([cloud.refreshTokens[1]]));
  expect(ownState(await app.page.request({ path: '/v1/me' }))).toEqual({
    status: 401,
    state: 'signed_out',
  });
  expect(forwarded()).toHaveLength(2);
}, 60_000);

test.each([
  ['a 403', 403, { 'content-type': 'application/json' }],
  [
    'a 401 the Cloud does not mark as a refused token',
    401,
    { 'content-type': 'application/json', 'www-authenticate': BRAIN_AUTHENTICATION_CHALLENGE },
  ],
] as const)(
  '%s reaches the page untouched, is sent once, and the session stays',
  async (_name, status, headers) => {
    answerForwards((_call, reply) => reply.send(status, UNAUTHORIZED_BODY, headers));
    const app = await startHost();
    await app.signIn();

    const answer = await app.page.request({ path: '/v1/me' });

    expect(answer.status).toBe(status);
    expect(answer.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBeUndefined();
    expect(answer.body).toBe(UNAUTHORIZED_BODY);
    expect(forwarded()).toHaveLength(1);
    expect(cloud.renewals).toBe(0);
    expect(await app.accountStatus()).toBe('signed_in');
  },
  60_000,
);

test('a renewal the Cloud refuses ends the session, and the call gets signed-out', async () => {
  answerForwards(refusedToken);
  const app = await startHost();
  await app.signIn();
  cloud.refuseRenewals();

  const answer = await app.page.request({ path: '/v1/me' });

  expect(ownState(answer)).toEqual({ status: 401, state: 'signed_out' });
  expect(forwarded()).toHaveLength(1);
  expect(await app.accountStatus()).toBe('signed_out');
}, 60_000);

test('a renewal that cannot finish gets cloud-unreachable, the call is not sent again, and the session stays', async () => {
  answerForwards(refusedToken);
  const app = await startHost();
  await app.signIn();
  cloud.failRenewals();

  const answer = await app.page.request({ path: '/v1/me' });

  expect(ownState(answer)).toEqual({ status: 503, state: 'cloud_unreachable' });
  expect(forwarded()).toHaveLength(1);
  expect(await app.accountStatus()).toBe('signed_in');
}, 60_000);

test('with no sign-in a call gets signed-out, and nothing reaches the Cloud', async () => {
  const app = await startHost();

  const answer = await app.page.request({ path: '/v1/me' });

  expect(ownState(answer)).toEqual({ status: 401, state: 'signed_out' });
  expect(forwarded()).toEqual([]);
}, 60_000);

test('a saved sign-in whose keyring cannot be read gets cloud-unreachable, never signed-out, and nothing reaches the Cloud', async () => {
  const signingIn = await startHost();
  await signingIn.signIn();
  await stopHost();
  keychain.reads = 'failing';

  const locked = await startHost();
  const answer = await locked.page.request({ path: '/v1/me' });

  expect(ownState(answer)).toEqual({ status: 503, state: 'cloud_unreachable' });
  expect(forwarded()).toEqual([]);
}, 60_000);

test('no file under the background process’s home holds the capability, a private key or the account’s tokens after forwarded calls, a renewal and resend and the endpoint’s own answers', async () => {
  answeredInTurn(
    answered(200, '{"userId":"usr_forwardsession"}'),
    refusedToken,
    answered(200, '{"userId":"usr_forwardsession"}'),
    (_call, reply) => reply.cut(),
    refusedToken,
  );
  const app = await startHost();
  await app.signIn();
  const answers: StandInAnswer[] = [];
  const call = async () => {
    const answer = await app.page.request({ path: '/v1/me' });
    answers.push(answer);
    return answer;
  };

  expect((await call()).status).toBe(200);
  expect((await call()).status).toBe(200);
  expect(ownState(await call())).toEqual({ status: 504, state: 'outcome_unknown' });
  expect(ownState(await call())).toEqual({ status: 401, state: 'signed_out' });
  expect(forwarded()).toHaveLength(6);
  const pageReceived = JSON.stringify(answers.map(({ headers, body }) => ({ headers, body })));
  expect(pageReceived).toContain('usr_forwardsession');
  expect(pageReceived).toContain('outcome_unknown');
  for (const token of [...cloud.accessTokens, ...cloud.refreshTokens])
    expect(pageReceived).not.toContain(token);
  const secrets = [
    app.endpoint.capability,
    `ok-cap.${app.endpoint.capability}`,
    'PRIVATE KEY',
    ...cloud.accessTokens,
    ...cloud.refreshTokens,
  ];

  expect(filesHolding(hostHome.home, secrets)).toEqual([]);
  const answeredStates = readFileSync(app.logPath, 'utf8')
    .split('\n')
    .filter((line) => line.includes('local-endpoint.answered'))
    .map((line) => (JSON.parse(line) as { state?: unknown }).state);
  expect(answeredStates).toEqual(['outcome_unknown', 'signed_out']);
  const planted = join(hostHome.home, 'planted');
  writeFileSync(planted, `authorization: Bearer ${cloud.accessTokens.at(-1)}`);
  expect(filesHolding(hostHome.home, secrets)).toEqual([planted]);
}, 60_000);

test('Simulate Offline set over the control connection cuts the next forward and reads the same on another connection, and a restart takes it from its marker alone: on after a restart, off after a restart once it was set off, and off after a restart once its marker was removed', async () => {
  answerForwards(answered(200, '{"userId":"usr_forwardsession"}'));
  const simulatedOffline = async (control: Client, params: Record<string, unknown> = {}) =>
    SimulatedOfflineReplySchema.parse(await control.request(SIMULATED_OFFLINE_REQUEST, params))
      .enabled;
  const forward = async (app: Awaited<ReturnType<typeof startHost>>) =>
    ownState(await app.page.request({ path: '/v1/me' }));
  const reached = { status: 200, state: undefined };
  const cut = { status: 503, state: 'cloud_unreachable' };

  const first = await startHost();
  await first.signIn();
  if (host === undefined) throw new Error('the host did not start');
  const { controlSocketPath, dataDir } = host.paths;
  const beforeIt = await forward(first);
  const turnedOn = await simulatedOffline(first.control, { enabled: true });
  const whileOn = await forward(first);
  const anotherConnection = await connectControlSocket(controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(anotherConnection);
  const readElsewhere = await simulatedOffline(anotherConnection);
  await stopHost();

  const restarted = await startHost();
  const readAfterRestart = await simulatedOffline(restarted.control);
  const forwardAfterRestart = await forward(restarted);
  const turnedOff = await simulatedOffline(restarted.control, { enabled: false });
  const forwardOnceOff = await forward(restarted);
  await stopHost();

  const restartedOff = await startHost();
  const readAfterRestartOff = await simulatedOffline(restartedOff.control);
  const forwardAfterRestartOff = await forward(restartedOff);
  await simulatedOffline(restartedOff.control, { enabled: true });
  await stopHost();
  rmSync(join(dataDir, SIMULATED_OFFLINE_MARKER));
  const withoutTheMarker = await startHost();
  const readWithoutTheMarker = await simulatedOffline(withoutTheMarker.control);
  const forwardWithoutTheMarker = await forward(withoutTheMarker);

  expect(beforeIt).toEqual(reached);
  expect(turnedOn).toBe(true);
  expect(whileOn).toEqual(cut);
  expect(readElsewhere).toBe(true);
  expect(readAfterRestart).toBe(true);
  expect(forwardAfterRestart).toEqual(cut);
  expect(turnedOff).toBe(false);
  expect(forwardOnceOff).toEqual(reached);
  expect(readAfterRestartOff).toBe(false);
  expect(forwardAfterRestartOff).toEqual(reached);
  expect(readWithoutTheMarker).toBe(false);
  expect(forwardWithoutTheMarker).toEqual(reached);
  expect(forwarded()).toHaveLength(4);
}, 60_000);
