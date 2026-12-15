import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRemoteAccountAuth } from '@inkeep/openknowledge-core/cloud-auth';
import {
  LOCAL_ACCOUNT_PATH,
  LOCAL_ENDPOINT_EVENTS_PATH,
  LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE,
  LOCAL_ENDPOINT_STATE_HEADER,
} from '@inkeep/openknowledge-core/local-api';
import { BRAIN_INVALID_TOKEN_CHALLENGE } from '@inkeep/openknowledge-server/public-api-boundary';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { filesHolding } from '../testing/files-holding.test-helper.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';
import {
  type CloudCall,
  type CloudReply,
  type CloudSocket,
  type CloudStandIn,
  type CloudUpgrade,
  messagesArrive,
  recordedSocket,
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
  writes: 'working' as 'working' | 'failing',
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
      if (keychain.writes === 'failing') throw new Error('the keyring is locked');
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

const { runBackgroundHost } = await import('../host/run-host.ts');
const { connectControlSocket, LOCAL_ENDPOINT_REQUEST, LocalEndpointReplySchema, relayMethod } =
  await import('@inkeep/openknowledge-core/server');

type Host = Exclude<Awaited<ReturnType<typeof runBackgroundHost>>, string>;
type Client = Awaited<ReturnType<typeof connectControlSocket>>;
type App = Awaited<ReturnType<typeof startHost>>;

const ACCOUNT = { accountId: 'usr_relaysession', email: 'person@example.com' };
const BRAIN = randomUUID();
const DOCUMENT = randomUUID();
const BRAIN_PATH = `/brains/${BRAIN}/collab`;
const FILE_PATH = `/v1/brains/${BRAIN}/collab?documentId=${DOCUMENT}`;

const UNAUTHORIZED_BODY = '{"code":"UNAUTHORIZED","message":"Unauthorized","defined":false}';

let hostHome: HostHome;
let cloud: CloudStandIn;
let host: Host | undefined;
let clients: Client[];
let sessions: PageSession[];
let sockets: CloudSocket[];

beforeEach(async () => {
  hostHome = createHostHome();
  clients = [];
  sessions = [];
  sockets = [];
  keychain.vault.clear();
  keychain.reads = 'working';
  keychain.writes = 'working';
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
  for (const socket of sockets.splice(0)) {
    socket.socket.terminate();
    await socket.closed;
  }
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
  const endpoint = LocalEndpointReplySchema.parse(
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
    frontDoor,
    logPath: started.paths.logPath,
    signIn: () => frontDoor.ensure(cloud.origin, { interactive: true }),
    signOut: () => frontDoor.signOut(cloud.origin),
    account: async () => {
      const answer = await page.request({ path: LOCAL_ACCOUNT_PATH });
      return { status: answer.status, body: JSON.parse(answer.body) as unknown };
    },
    openEventStream: async () => {
      const opened = await openPageSocket(endpoint, { path: LOCAL_ENDPOINT_EVENTS_PATH });
      if (opened.kind !== 'open')
        throw new Error(`the event stream was refused (${opened.status})`);
      const stream = recordedSocket(opened.socket);
      sockets.push(stream);
      return stream;
    },
    relayedSocket: async (path: string) => {
      const opened = await openPageSocket(endpoint, { path });
      if (opened.kind !== 'open')
        throw new Error(`the relayed socket was refused (${opened.status})`);
      const socket = recordedSocket(opened.socket);
      sockets.push(socket);
      return socket;
    },
  };
}

async function heard(stream: CloudSocket, type: string): Promise<void> {
  const announced = () =>
    stream.received.some(({ data }) => JSON.parse(data.toString('utf8')).type === type);
  while (!announced())
    await messagesArrive(stream.socket, stream.received, stream.received.length + 1);
}

async function joinedSocket(
  app: App,
  path: string,
): Promise<{ readonly page: CloudSocket; readonly cloud: CloudSocket }> {
  const before = cloud.upgrades.length;
  const page = await app.relayedSocket(path);
  page.socket.send('joined?');
  for (let count = before + 1; ; count += 1) {
    const upstream = (await cloud.upgradesArrive(count))[count - 1]?.accepted;
    if (upstream === undefined) continue;
    await messagesArrive(upstream.socket, upstream.received, 1);
    await messagesArrive(page.socket, page.received, 1);
    expect(page.received).toEqual([
      { data: Buffer.from(LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE), binary: false },
    ]);
    return { page, cloud: upstream };
  }
}

function answeredInTurn(...answers: ((upgrade: CloudUpgrade) => void)[]) {
  let turn = 0;
  cloud.answerUpgrades((upgrade) => {
    const answer = answers[Math.min(turn, answers.length - 1)];
    turn += 1;
    answer?.(upgrade);
  });
}

const accepted = (upgrade: CloudUpgrade) => {
  upgrade.accept();
};

const accountTokenNotVerified = (upgrade: CloudUpgrade) =>
  upgrade.refuse(
    401,
    {
      'cache-control': 'no-store',
      'www-authenticate': 'Bearer',
    },
    'Project authentication required',
  );

const brainNotConfigured = (upgrade: CloudUpgrade) =>
  upgrade.refuse(401, {}, 'Project is not configured');

const fileTokenNotAccepted = (upgrade: CloudUpgrade) =>
  upgrade.refuse(
    401,
    { 'cache-control': 'no-store', 'www-authenticate': BRAIN_INVALID_TOKEN_CHALLENGE },
    'Authentication required',
  );

const ownCloudCall = (call: CloudCall) => call.target.startsWith('/mcp');

const forwarded = () => cloud.calls.filter((call) => !ownCloudCall(call));

function answerForwards(...answers: ((call: CloudCall, reply: CloudReply) => void)[]) {
  let turn = 0;
  cloud.answerApi((call, reply) => {
    if (ownCloudCall(call)) return reply.send(404, '{}');
    const answer = answers[Math.min(turn, answers.length - 1)];
    turn += 1;
    answer?.(call, reply);
  });
}

const refusedToken = (_call: CloudCall, reply: CloudReply) =>
  reply.send(401, UNAUTHORIZED_BODY, {
    'content-type': 'application/json',
    'www-authenticate': BRAIN_INVALID_TOKEN_CHALLENGE,
  });

const answered = (_call: CloudCall, reply: CloudReply) =>
  reply.send(200, '{"userId":"usr_relaysession"}', { 'content-type': 'application/json' });

const ownState = (answer: StandInAnswer) => ({
  status: answer.status,
  state: answer.headers[LOCAL_ENDPOINT_STATE_HEADER],
});

const bearers = () => cloud.upgrades.map(({ headers }) => headers.authorization);

async function passesBothWays(socket: { readonly page: CloudSocket; readonly cloud: CloudSocket }) {
  const fromThePage = socket.cloud.received.length + 1;
  const fromTheCloud = socket.page.received.length + 1;
  socket.page.socket.send('still here?');
  socket.cloud.socket.send('still here.');
  await messagesArrive(socket.cloud.socket, socket.cloud.received, fromThePage);
  await messagesArrive(socket.page.socket, socket.page.received, fromTheCloud);
}

test.each([
  ['a brain', BRAIN_PATH, accountTokenNotVerified],
  ['a shared file', FILE_PATH, fileTokenNotAccepted],
])(
  'on %s’s path a handshake refused as unauthenticated is renewed once and tried once more with the renewed token, and the socket joins',
  async (_name, path, refuse) => {
    answeredInTurn(refuse, accepted);
    const app = await startHost();
    await app.signIn();

    const socket = await joinedSocket(app, path);

    expect(cloud.renewals).toBe(1);
    expect(bearers()).toEqual([
      `Bearer ${cloud.accessTokens[0]}`,
      `Bearer ${cloud.accessTokens[1]}`,
    ]);
    expect(socket.cloud.received).toEqual([{ data: Buffer.from('joined?'), binary: false }]);
    expect((await app.account()).body).toMatchObject({ kind: 'signed_in' });
  },
  60_000,
);

test('a handshake refused as unauthenticated twice is tried exactly twice, closes the page’s socket with 1014 and leaves the sign-in in place', async () => {
  answeredInTurn(accountTokenNotVerified);
  const app = await startHost();
  await app.signIn();

  const page = await app.relayedSocket(BRAIN_PATH);

  expect(await page.closed).toEqual({ code: 1014, reason: '' });
  expect(page.received).toEqual([]);
  expect(bearers()).toEqual([`Bearer ${cloud.accessTokens[0]}`, `Bearer ${cloud.accessTokens[1]}`]);
  expect(cloud.renewals).toBe(1);
  expect((await app.account()).body).toMatchObject({ kind: 'signed_in' });
}, 60_000);

test('a handshake refused with a 401 that carries no challenge renews nothing and closes the page’s socket with 1014 after one attempt', async () => {
  answeredInTurn(brainNotConfigured);
  const app = await startHost();
  await app.signIn();

  const page = await app.relayedSocket(BRAIN_PATH);

  expect(await page.closed).toEqual({ code: 1014, reason: '' });
  expect(page.received).toEqual([]);
  expect(cloud.upgrades).toHaveLength(1);
  expect(cloud.renewals).toBe(0);
  expect((await app.account()).body).toMatchObject({ kind: 'signed_in' });
}, 60_000);

test('a later socket refused for the token an earlier refused handshake renewed renews nothing more', async () => {
  answeredInTurn(accountTokenNotVerified);
  const app = await startHost();
  await app.signIn();
  const first = await app.relayedSocket(BRAIN_PATH);
  expect(await first.closed).toEqual({ code: 1014, reason: '' });

  const second = await app.relayedSocket(BRAIN_PATH);

  expect(await second.closed).toEqual({ code: 1014, reason: '' });
  expect(bearers()).toEqual([
    `Bearer ${cloud.accessTokens[0]}`,
    `Bearer ${cloud.accessTokens[1]}`,
    `Bearer ${cloud.accessTokens[1]}`,
  ]);
  expect(cloud.renewals).toBe(1);
}, 60_000);

test('a renewal leaves an open relayed socket passing messages both ways, and a sign-out then closes it', async () => {
  answerForwards(refusedToken, answered);
  const app = await startHost();
  await app.signIn();
  const socket = await joinedSocket(app, BRAIN_PATH);

  expect((await app.page.request({ path: '/v1/me' })).status).toBe(200);
  expect(cloud.renewals).toBe(1);
  await passesBothWays(socket);

  await app.signOut();
  expect(await socket.page.closed).toEqual({ code: 1001, reason: '' });
}, 60_000);

test('a change of the account read that is not a sign-out leaves an open relayed socket passing messages both ways, and a sign-out then closes it', async () => {
  keychain.writes = 'failing';
  const app = await startHost();
  await app.signIn();
  expect((await app.account()).body).toMatchObject({ kind: 'signed_in', saved: false });
  const stream = await app.openEventStream();
  const socket = await joinedSocket(app, BRAIN_PATH);

  keychain.writes = 'working';
  await expect(app.frontDoor.ensure(cloud.origin, { interactive: false })).resolves.toBe(true);
  await heard(stream, 'account');
  expect((await app.account()).body).toMatchObject({ kind: 'signed_in', saved: true });
  await passesBothWays(socket);

  await app.signOut();
  expect(await socket.page.closed).toEqual({ code: 1001, reason: '' });
}, 60_000);

test('with no sign-in a relayed socket is accepted and closed as going away, and nothing reaches the Cloud until a sign-in', async () => {
  const app = await startHost();

  const page = await app.relayedSocket(BRAIN_PATH);

  expect(page.socket.protocol).toBe('ok-relay');
  expect(await page.closed).toEqual({ code: 1001, reason: '' });
  expect(page.received).toEqual([]);
  expect(cloud.upgrades).toEqual([]);
  expect(forwarded()).toEqual([]);
  await app.signIn();
  await joinedSocket(app, BRAIN_PATH);
  expect(cloud.upgrades).toHaveLength(1);
}, 60_000);

test('with a saved sign-in whose keyring cannot be read a relayed socket closes with 1014, nothing reaches the Cloud, and the account read does not say signed out', async () => {
  const signingIn = await startHost();
  await signingIn.signIn();
  await stopHost();
  keychain.reads = 'failing';
  const locked = await startHost();

  const page = await locked.relayedSocket(BRAIN_PATH);

  expect(await page.closed).toEqual({ code: 1014, reason: '' });
  expect(page.received).toEqual([]);
  expect(cloud.upgrades).toEqual([]);
  expect(await locked.account()).toMatchObject({ status: 503 });
}, 60_000);

test.each<[string, (app: App) => Promise<void>]>([
  [
    'a sign-out sent as main sends it',
    async (app) => {
      await app.signOut();
    },
  ],
  [
    'a renewal the issuer refuses',
    async (app) => {
      answerForwards(refusedToken);
      cloud.refuseRenewals();
      await app.page.request({ path: '/v1/me' });
    },
  ],
  [
    'a second refusal of a forwarded call’s resend',
    async (app) => {
      answerForwards(refusedToken);
      await app.page.request({ path: '/v1/me' });
    },
  ],
])(
  'at %s every relayed socket closes as going away, its Cloud socket ends, a later call gets signed_out and reaches nothing, and the event stream hears account',
  async (_name, endTheSignIn) => {
    const app = await startHost();
    await app.signIn();
    const stream = await app.openEventStream();
    const brain = await joinedSocket(app, BRAIN_PATH);
    const file = await joinedSocket(app, FILE_PATH);

    await endTheSignIn(app);

    expect(await brain.page.closed).toEqual({ code: 1001, reason: '' });
    expect(await file.page.closed).toEqual({ code: 1001, reason: '' });
    await brain.cloud.closed;
    await file.cloud.closed;
    const reached = forwarded().length;
    expect(ownState(await app.page.request({ path: '/v1/me' }))).toEqual({
      status: 401,
      state: 'signed_out',
    });
    expect(forwarded()).toHaveLength(reached);
    await heard(stream, 'account');
  },
  60_000,
);

test('no file under the background process’s home holds the capability, a private key or the account’s tokens after relayed sockets, a handshake renewal and a sign-out, and the relay’s log lines name no brain', async () => {
  answeredInTurn(accountTokenNotVerified, accepted);
  const app = await startHost();
  await app.signIn();
  const renewed = await joinedSocket(app, BRAIN_PATH);
  const file = await joinedSocket(app, FILE_PATH);
  for (const socket of [renewed, file]) await passesBothWays(socket);

  await app.signOut();
  expect(await renewed.page.closed).toEqual({ code: 1001, reason: '' });
  expect(await file.page.closed).toEqual({ code: 1001, reason: '' });

  const pageReceived = JSON.stringify(
    [renewed, file].flatMap(({ page }) => page.received.map(({ data }) => data.toString('utf8'))),
  );
  expect(pageReceived).toContain('still here.');
  for (const token of [...cloud.accessTokens, ...cloud.refreshTokens])
    expect(pageReceived).not.toContain(token);
  const secrets = [
    app.endpoint.capability,
    `ok-cap.${app.endpoint.capability}`,
    'PRIVATE KEY',
    ...cloud.accessTokens,
    ...cloud.refreshTokens,
  ];
  expect(cloud.renewals).toBe(1);
  expect(filesHolding(hostHome.home, secrets)).toEqual([]);
  const relayLines = readFileSync(app.logPath, 'utf8')
    .split('\n')
    .filter((line) => line.includes('local-endpoint.relay-'));
  expect(relayLines.join('\n')).toContain('local-endpoint.relay-joined');
  expect(relayLines.join('\n')).not.toContain(BRAIN);
  expect(relayLines.join('\n')).not.toContain(DOCUMENT);
  const planted = join(hostHome.home, 'planted');
  writeFileSync(planted, `authorization: Bearer ${cloud.accessTokens.at(-1)}`);
  expect(filesHolding(hostHome.home, secrets)).toEqual([planted]);
}, 60_000);
