import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  LOCAL_ENDPOINT_EVENTS_PATH,
  LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE,
  LOCAL_ENDPOINT_STATE_HEADER,
  localEndpointSubprotocols,
} from '@inkeep/openknowledge-core/local-api';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import WebSocket from 'ws';
import { type EndpointAccount, type EndpointCloud, localEndpointCloud } from './cloud.ts';
import {
  type CloudSocket,
  type CloudSocketClose,
  type CloudSocketMessage,
  type CloudStandIn,
  type CloudUpgrade,
  messagesArrive,
  recordedSocket,
  startCloudStandIn,
} from './cloud-stand-in.test-helper.ts';
import {
  type LocalEndpoint,
  type LocalEndpointLogEvent,
  startLocalEndpoint,
} from './local-endpoint.ts';
import { NO_DEVICE_SETTINGS_CALLS, NO_SETTINGS_CALLS } from './me-settings.test-helper.ts';
import { openPageSession, openPageSocket, type PageSession } from './page-stand-in.test-helper.ts';

const BEARER = `ok-test-bearer-${randomBytes(16).toString('hex')}`;
const BRAIN = randomUUID();
const DOCUMENT = randomUUID();
const BRAIN_PATH = `/brains/${BRAIN}/collab`;
const FILE_PATH = `/v1/brains/${BRAIN}/collab`;

const JOINED: CloudSocketMessage = {
  data: Buffer.from(LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE),
  binary: false,
};

const PART_BYTES = 64 * 1024;
const PARTS_PER_TURN = 16;
const FILL_CAP_BYTES = 256 * 1024 * 1024;

interface Deadline {
  readonly expire: () => void;
  armed: boolean;
}

function accountWith(overrides: Partial<EndpointAccount> = {}): EndpointAccount {
  return {
    apiToken: async () => ({
      kind: 'token',
      token: {
        accessToken: BEARER,
        expiresAt: Date.now() + 600_000,
        clientId: 'test-desktop',
        issuer: 'https://issuer.example',
      },
    }),
    rejectToken: () => undefined,
    endRefusedSession: async () => undefined,
    signedInAccount: async () => ({
      status: 'signed-in',
      accountId: 'usr_relaytest',
      email: null,
      saved: true,
    }),
    onSignedInAccountChange: () => () => undefined,
    onAccountChange: () => () => undefined,
    ...overrides,
  };
}

let cloud: CloudStandIn;
let recorder: CloudStandIn;
let endpoint: LocalEndpoint | undefined;
let endpointCloud: EndpointCloud | undefined;
let lines: LocalEndpointLogEvent[];
let lineWaiters: Set<() => void>;
let deadlines: Deadline[];
let sockets: CloudSocket[];
let sessions: PageSession[];

beforeEach(async () => {
  cloud = await startCloudStandIn();
  recorder = await startCloudStandIn();
  lines = [];
  lineWaiters = new Set();
  deadlines = [];
  sockets = [];
  sessions = [];
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    socket.socket.terminate();
    await socket.closed;
  }
  for (const session of sessions.splice(0)) await session.close();
  await endpoint?.close();
  endpoint = undefined;
  endpointCloud = undefined;
  await cloud.down();
  await recorder.down();
});

async function endpointWith(
  account: EndpointAccount = accountWith(),
  appVersion: string | undefined = undefined,
): Promise<LocalEndpoint> {
  endpointCloud = localEndpointCloud(
    { trustedOrigin: cloud.origin, frontDoor: account },
    {
      appVersion,
      armRelayDeadline: (expired) => {
        const deadline: Deadline = {
          armed: true,
          expire: () => {
            if (deadline.armed) expired();
          },
        };
        deadlines.push(deadline);
        return () => {
          deadline.armed = false;
        };
      },
    },
  );
  const started = await startLocalEndpoint({
    event: (fields) => {
      lines.push(fields);
      for (const check of lineWaiters) check();
    },
    listBrains: async () => [],
    deviceSettings: NO_DEVICE_SETTINGS_CALLS,
    mySettings: NO_SETTINGS_CALLS,
    cloud: endpointCloud,
  });
  endpoint = started;
  return started;
}

function simulateOffline(enabled: boolean): void {
  if (endpointCloud === undefined) throw new Error('the endpoint has no Cloud part');
  endpointCloud.setSimulatedOffline(enabled);
}

async function relayedSocket(path: string): Promise<CloudSocket> {
  if (endpoint === undefined) throw new Error('the endpoint is not started');
  const opened = await openPageSocket(endpoint.value, { path });
  if (opened.kind !== 'open') throw new Error(`the relayed socket was refused (${opened.status})`);
  const page = recordedSocket(opened.socket);
  sockets.push(page);
  return page;
}

async function pageSession(): Promise<PageSession> {
  if (endpoint === undefined) throw new Error('the endpoint is not started');
  const session = await openPageSession(endpoint.value);
  sessions.push(session);
  return session;
}

function lineArrives(expected: object): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (!lines.some((line) => isDeepStrictEqual(line, expected))) return;
      lineWaiters.delete(check);
      resolve();
    };
    lineWaiters.add(check);
    check();
  });
}

function nextUpgrade(standIn: CloudStandIn = cloud): Promise<CloudUpgrade> {
  return new Promise((resolve) => standIn.answerUpgrades(resolve));
}

async function joinedSocket(path: string): Promise<{ page: CloudSocket; cloud: CloudSocket }> {
  const arriving = nextUpgrade();
  const page = await relayedSocket(path);
  const upstream = (await arriving).accept();
  page.socket.send('joined?');
  await messagesArrive(upstream.socket, upstream.received, 1);
  await messagesArrive(page.socket, page.received, 1);
  expect(page.received).toEqual([JOINED]);
  return { page, cloud: upstream };
}

async function echoingSocket(): Promise<() => Promise<void>> {
  const { page, cloud: upstream } = await joinedSocket(`${FILE_PATH}?documentId=${DOCUMENT}`);
  upstream.socket.on('message', (data, binary) => upstream.socket.send(data, { binary }));
  let turns = 0;
  return async () => {
    turns += 1;
    page.socket.send(`turn ${turns}`);
    await messagesArrive(page.socket, page.received, turns + 1);
  };
}

function part(index: number): Buffer {
  const bytes = Buffer.alloc(PART_BYTES, index % 251);
  bytes.writeUInt32BE(index, 0);
  return bytes;
}

async function sendUntilUndrained(sender: WebSocket, turn: () => Promise<void>): Promise<number> {
  let sent = 0;
  while (sent * PART_BYTES < FILL_CAP_BYTES) {
    for (let next = 0; next < PARTS_PER_TURN; next += 1) {
      sender.send(part(sent), { binary: true });
      sent += 1;
    }
    await turn();
    if (sender.bufferedAmount > 0) return sent;
  }
  throw new Error(`the sender was drained of all ${sent} parts while its reader was stopped`);
}

function inOrderAndWhole(received: readonly CloudSocketMessage[], sent: number) {
  return {
    order: received.map(({ data }) => data.readUInt32BE(0)),
    whole: received.every(({ data, binary }, index) => binary && data.equals(part(index))),
    expected: { order: Array.from({ length: sent }, (_, index) => index), whole: true },
  };
}

const closedBy = (by: 'page' | 'cloud' | 'endpoint', code: number, failure?: string) => ({
  event: 'local-endpoint.relay-closed',
  by,
  code: String(code),
  ...(failure === undefined ? {} : { failure }),
});

describe('a relayed socket', () => {
  test('a page’s socket on a Cloud collaboration path is joined to the Cloud’s, and messages pass both ways unchanged, with their kind', async () => {
    await endpointWith();
    const arriving = nextUpgrade();
    const page = await relayedSocket(BRAIN_PATH);
    const upstream = (await arriving).accept();

    page.socket.send('ok-ping');
    page.socket.send(Buffer.from([0, 1, 2, 255]), { binary: true });
    await messagesArrive(upstream.socket, upstream.received, 2);
    upstream.socket.send('1');
    upstream.socket.send(Buffer.from([9, 8, 7]), { binary: true });
    await messagesArrive(page.socket, page.received, 3);

    expect(upstream.received).toEqual([
      { data: Buffer.from('ok-ping'), binary: false },
      { data: Buffer.from([0, 1, 2, 255]), binary: true },
    ]);
    expect(page.received).toEqual([
      JOINED,
      { data: Buffer.from('1'), binary: false },
      { data: Buffer.from([9, 8, 7]), binary: true },
    ]);
    expect(lines).toEqual([
      { event: 'local-endpoint.relay-opened' },
      { event: 'local-endpoint.relay-joined', renewed: false },
    ]);
  });

  test('a page’s socket is accepted while the Cloud holds the upgrade unanswered', async () => {
    await endpointWith();
    const arriving = nextUpgrade();

    const page = await relayedSocket(BRAIN_PATH);
    const held = await arriving;

    expect(page.socket.protocol).toBe('ok-relay');
    expect(held.accepted).toBeUndefined();
  });

  test('a page’s socket is accepted while no token has been handed out, and nothing reaches the Cloud', async () => {
    const asked = Promise.withResolvers<void>();
    await endpointWith(
      accountWith({
        apiToken: () => {
          asked.resolve();
          return new Promise(() => {});
        },
      }),
    );

    const page = await relayedSocket(BRAIN_PATH);
    await asked.promise;

    expect(page.socket.protocol).toBe('ok-relay');
    expect(cloud.upgrades).toEqual([]);
  });

  test('what a page sends before the Cloud’s socket is open reaches the Cloud once it is, in order and with each message’s kind, before what it sends after', async () => {
    await endpointWith();
    const turn = await echoingSocket();
    const arriving = nextUpgrade();
    const page = await relayedSocket(BRAIN_PATH);
    const held = await arriving;
    const early = [
      { data: Buffer.from('auth'), binary: false },
      { data: Buffer.from([1, 2, 3]), binary: true },
      { data: Buffer.from('ok-ping'), binary: false },
    ];
    const late = [
      { data: Buffer.from([4, 5]), binary: true },
      { data: Buffer.from('edit'), binary: false },
    ];

    for (const { data, binary } of early) page.socket.send(data, { binary });
    await turn();
    expect(held.accepted).toBeUndefined();
    const upstream = held.accept();
    await messagesArrive(upstream.socket, upstream.received, early.length);
    for (const { data, binary } of late) page.socket.send(data, { binary });
    await messagesArrive(upstream.socket, upstream.received, early.length + late.length);

    expect(upstream.received).toEqual([...early, ...late]);
  });
});

describe('what the Cloud receives', () => {
  test.each([
    [
      'a brain',
      BRAIN_PATH,
      `?traceparent=00-ab%2Fcd-01&tracestate=k%3Dv,k2%3Dv2&q=x+y%41&empty=&q=again`,
    ],
    ['a shared file', FILE_PATH, `?documentId=${DOCUMENT}&tracestate=k%3Dv,k2%3Dv2&q=x+y%41`],
  ])(
    'on %s’s path the Cloud receives the page’s path and query byte for byte and the account’s bearer, and no Origin, subprotocol or capability',
    async (_name, path, query) => {
      const opened = await endpointWith();
      const arriving = nextUpgrade();

      const page = await relayedSocket(`${path}${query}`);
      const upgrade = await arriving;

      expect(page.socket.protocol).toBe('ok-relay');
      expect(upgrade.target).toBe(`${path}${query}`);
      expect(upgrade.headers.authorization).toBe(`Bearer ${BEARER}`);
      expect(upgrade.headerNames).not.toContain('origin');
      expect(upgrade.headerNames).not.toContain('sec-websocket-protocol');
      expect(JSON.stringify([upgrade.target, upgrade.headers])).not.toContain(
        opened.value.capability,
      );
      expect(JSON.stringify(lines)).toContain('local-endpoint.relay-opened');
      expect(JSON.stringify(lines)).not.toContain(BRAIN);
      const direct = recordedSocket(
        new WebSocket(`${recorder.origin.replace(/^http:/, 'ws:')}${path}${query}`, ['ok-relay'], {
          origin: 'https://pages.example',
        }),
      );
      sockets.push(direct);
      await new Promise((resolve) => direct.socket.once('open', resolve));
      expect(recorder.upgrades.map(({ headerNames }) => headerNames)).toEqual([
        expect.arrayContaining(['origin', 'sec-websocket-protocol']),
      ]);
    },
  );

  test.each([
    ['a released app', '0.89.7-cloud.14331', '0.89.7-cloud.14331'],
    ['a build with no release version', undefined, undefined],
  ])(
    'from %s the Cloud receives the app version the collab floor compares',
    async (_name, appVersion, received) => {
      await endpointWith(accountWith(), appVersion);
      const arriving = nextUpgrade();

      await relayedSocket(BRAIN_PATH);

      expect((await arriving).headers['openknowledge-cloud-app-version']).toBe(received);
    },
  );
});

describe('where a relayed upgrade can go', () => {
  test.each([
    ['another Host', { headers: { host: 'localhost:1' } }, 421],
    ['a page in a browser', { headers: { origin: 'https://pages.example' } }, 403],
    [
      'another launch’s capability',
      { protocols: localEndpointSubprotocols(randomBytes(32).toString('base64url')) },
      403,
    ],
  ] as const)(
    'an upgrade on a carried path with %s is refused before a 101 and reaches no Cloud',
    async (_name, options, status) => {
      const opened = await endpointWith();

      const refused = await openPageSocket(opened.value, { path: BRAIN_PATH, ...options });
      const arriving = nextUpgrade();
      await relayedSocket(BRAIN_PATH);
      await arriving;

      expect(refused).toEqual({ kind: 'refused', status });
      expect(cloud.upgrades.map(({ target }) => target)).toEqual([BRAIN_PATH]);
    },
  );

  test('an admitted upgrade on a path the relay does not carry, or one that names another server, is refused before a 101 and reaches no server', async () => {
    const opened = await endpointWith();
    const elsewhere = new URL(recorder.origin).host;

    const refused = await Promise.all(
      [
        '/v1/me',
        `/projects/${BRAIN}/collab`,
        `${BRAIN_PATH}/more`,
        `/brains/${BRAIN}`,
        `/v1/brains/${BRAIN}/documents`,
        `//${elsewhere}${BRAIN_PATH}`,
      ].map((path) => openPageSocket(opened.value, { path })),
    );
    const arriving = nextUpgrade();
    await relayedSocket(BRAIN_PATH);
    await arriving;
    const direct = recordedSocket(
      new WebSocket(`${recorder.origin.replace(/^http:/, 'ws:')}${BRAIN_PATH}`),
    );
    sockets.push(direct);
    await new Promise((resolve) => direct.socket.once('open', resolve));

    expect(refused).toEqual(Array.from({ length: 6 }, () => ({ kind: 'refused', status: 404 })));
    expect(cloud.upgrades.map(({ target }) => target)).toEqual([BRAIN_PATH]);
    expect(recorder.upgrades.map(({ headers }) => headers.authorization)).toEqual([undefined]);
  });
});

describe('a Cloud socket that does not open', () => {
  test('a silent handshake delays no other relayed socket, no forwarded call and no event stream', async () => {
    const opened = await endpointWith();
    const arriving = nextUpgrade();
    await relayedSocket(BRAIN_PATH);
    const silent = await arriving;

    const turn = await echoingSocket();
    await turn();
    const answer = await (await pageSession()).request({ path: '/v1/me' });
    const stream = await openPageSocket(opened.value, { path: LOCAL_ENDPOINT_EVENTS_PATH });
    if (stream.kind === 'open') sockets.push(recordedSocket(stream.socket));

    expect(answer.status).toBe(200);
    expect(stream.kind).toBe('open');
    expect(silent.accepted).toBeUndefined();
  });

  test('at the deadline the page’s socket closes with 1014 and the Cloud sees the attempt end', async () => {
    await endpointWith();
    const arriving = nextUpgrade();
    const page = await relayedSocket(BRAIN_PATH);
    const held = await arriving;
    const [deadline] = deadlines;
    expect(deadline?.armed).toBe(true);

    deadline?.expire();

    expect(await page.closed).toEqual({ code: 1014, reason: '' });
    expect(page.received).toEqual([]);
    await held.ended;
    expect(lines).toContainEqual(closedBy('endpoint', 1014, 'deadline'));
  });

  test('once the Cloud’s socket is open the deadline is released, and its passing closes nothing', async () => {
    await endpointWith();
    const { page, cloud: upstream } = await joinedSocket(BRAIN_PATH);
    expect(deadlines).toHaveLength(1);

    deadlines[0]?.expire();
    page.socket.send('after the deadline');
    await messagesArrive(upstream.socket, upstream.received, 2);
    upstream.socket.send('still joined');
    await messagesArrive(page.socket, page.received, 2);

    expect(upstream.received.at(-1)).toEqual({
      data: Buffer.from('after the deadline'),
      binary: false,
    });
    expect(page.received).toEqual([JOINED, { data: Buffer.from('still joined'), binary: false }]);
    expect(lines.map(({ event }) => event)).not.toContain('local-endpoint.relay-closed');
  });

  test('a deadline that passes while the first token is awaited closes the page’s socket with 1014, and nothing reaches the Cloud', async () => {
    const asked = Promise.withResolvers<void>();
    await endpointWith(
      accountWith({
        apiToken: () => {
          asked.resolve();
          return new Promise(() => {});
        },
      }),
    );
    const page = await relayedSocket(BRAIN_PATH);
    await asked.promise;
    const [deadline] = deadlines;
    expect(deadline?.armed).toBe(true);

    deadline?.expire();

    expect(await page.closed).toEqual({ code: 1014, reason: '' });
    expect(page.received).toEqual([]);
    expect(cloud.upgrades).toEqual([]);
    expect(lines).toContainEqual(closedBy('endpoint', 1014, 'deadline'));
  });

  test('a deadline that passes while the renewal’s token is awaited after a challenged 401 closes the page’s socket with 1014 after one attempt', async () => {
    const tokens = accountWith();
    const renewalAsked = Promise.withResolvers<void>();
    let asks = 0;
    await endpointWith(
      accountWith({
        apiToken: (origin, options) => {
          asks += 1;
          if (asks === 1) return tokens.apiToken(origin, options);
          renewalAsked.resolve();
          return new Promise(() => {});
        },
      }),
    );
    cloud.answerUpgrades((upgrade) =>
      upgrade.refuse(
        401,
        {
          'cache-control': 'no-store',
          'www-authenticate': 'Bearer',
        },
        'Project authentication required',
      ),
    );
    const page = await relayedSocket(BRAIN_PATH);
    await renewalAsked.promise;
    const [deadline] = deadlines;
    expect(deadline?.armed).toBe(true);

    deadline?.expire();

    expect(await page.closed).toEqual({ code: 1014, reason: '' });
    expect(page.received).toEqual([]);
    expect(cloud.upgrades).toHaveLength(1);
    expect(lines).toContainEqual(closedBy('endpoint', 1014, 'deadline'));
  });

  test('a handshake answered with an invalid acceptance closes the page’s socket with 1014, and the relay then holds nothing', async () => {
    const opened = await endpointWith();
    const arriving = nextUpgrade();

    const page = await relayedSocket(BRAIN_PATH);
    const answered = await arriving;
    answered.acceptInvalidly();

    expect(await page.closed).toEqual({ code: 1014, reason: '' });
    expect(page.received).toEqual([]);
    await answered.ended;
    expect(lines).toContainEqual(
      expect.objectContaining({
        event: 'local-endpoint.relay-closed',
        by: 'endpoint',
        code: '1014',
      }),
    );
    await opened.close();
    endpoint = undefined;
  });

  test('a Cloud that cannot be reached closes the page’s socket with 1014 without waiting for the deadline', async () => {
    await endpointWith();
    await cloud.down();

    const page = await relayedSocket(BRAIN_PATH);

    expect(await page.closed).toEqual({ code: 1014, reason: '' });
    expect(page.received).toEqual([]);
    expect(deadlines.map(({ armed }) => armed)).toEqual([false]);
    expect(lines).toContainEqual(closedBy('endpoint', 1014, 'ECONNREFUSED'));
  });

  test.each([
    ['a brain the account is no member of', BRAIN_PATH, 403, 'Project access denied'],
    [
      'a brain whose authorization is unavailable',
      BRAIN_PATH,
      503,
      'Brain authorization unavailable. Try again in a moment.\n',
    ],
    [
      'a shared file the account has no grant on',
      `${FILE_PATH}?documentId=${DOCUMENT}`,
      404,
      'File not found',
    ],
  ])(
    'a handshake refused for %s closes the page’s socket with 1014 after one attempt',
    async (_name, path, status, body) => {
      await endpointWith();
      cloud.answerUpgrades((upgrade) =>
        upgrade.refuse(status, { 'content-type': 'text/plain; charset=utf-8' }, body),
      );

      const page = await relayedSocket(path);

      expect(await page.closed).toEqual({ code: 1014, reason: '' });
      expect(page.received).toEqual([]);
      expect(cloud.upgrades).toHaveLength(1);
      expect(lines).toContainEqual(closedBy('endpoint', 1014, `refused-${status}`));
    },
  );
});

describe('a close', () => {
  test.each<[string, (socket: WebSocket) => void, CloudSocketClose]>([
    [
      'its credential’s refresh',
      (socket) => socket.close(1008, 'Reconnect to refresh authentication'),
      { code: 1008, reason: 'Reconnect to refresh authentication' },
    ],
    [
      'a code of the application’s own',
      (socket) => socket.close(4403, 'denied'),
      { code: 4403, reason: 'denied' },
    ],
    [
      'its message limit',
      (socket) => socket.close(1009, 'OK Cloud message limit exceeded'),
      { code: 1009, reason: 'OK Cloud message limit exceeded' },
    ],
    ['no code', (socket) => socket.close(), { code: 1005, reason: '' }],
    ['a dropped connection', (socket) => socket.terminate(), { code: 1006, reason: '' }],
  ])(
    'the Cloud closing with %s reaches the page as the same, and the endpoint still relays the next socket',
    async (_name, close, seen) => {
      await endpointWith();
      const { page, cloud: upstream } = await joinedSocket(BRAIN_PATH);

      close(upstream.socket);

      expect(await page.closed).toEqual(seen);
      expect(lines).toContainEqual(expect.objectContaining(closedBy('cloud', seen.code)));
      const next = await joinedSocket(BRAIN_PATH);
      expect(next.cloud.received).toHaveLength(1);
    },
  );

  test.each<[string, (socket: WebSocket) => void, CloudSocketClose]>([
    ['a code and a reason', (socket) => socket.close(1000, 'done'), { code: 1000, reason: 'done' }],
    ['going away', (socket) => socket.close(1001), { code: 1001, reason: '' }],
    ['no code', (socket) => socket.close(), { code: 1005, reason: '' }],
    ['a dropped connection', (socket) => socket.terminate(), { code: 1006, reason: '' }],
  ])(
    'the page closing with %s reaches the Cloud as the same, and the endpoint still relays the next socket',
    async (_name, close, seen) => {
      await endpointWith();
      const { page, cloud: upstream } = await joinedSocket(BRAIN_PATH);

      close(page.socket);

      expect(await upstream.closed).toEqual(seen);
      expect(lines).toContainEqual(expect.objectContaining(closedBy('page', seen.code)));
      const next = await joinedSocket(BRAIN_PATH);
      expect(next.cloud.received).toHaveLength(1);
    },
  );

  test('a page that closes while the Cloud holds the upgrade ends that held upgrade', async () => {
    await endpointWith();
    const arriving = nextUpgrade();
    const page = await relayedSocket(BRAIN_PATH);
    const held = await arriving;
    expect(held.accepted).toBeUndefined();
    expect(page.socket.readyState).toBe(WebSocket.OPEN);

    page.socket.close(1000, 'done');

    await expect(held.ended).resolves.toBeUndefined();
  });

  test('a page that closes while its token is awaited opens nothing to the Cloud once the token arrives', async () => {
    const tokens = accountWith();
    const asked = Promise.withResolvers<void>();
    let held: PromiseWithResolvers<Awaited<ReturnType<EndpointAccount['apiToken']>>> | undefined;
    await endpointWith(
      accountWith({
        apiToken: (origin, options) => {
          if (held === undefined) return tokens.apiToken(origin, options);
          asked.resolve();
          return held.promise;
        },
      }),
    );
    const turn = await echoingSocket();
    held = Promise.withResolvers();
    const page = await relayedSocket(BRAIN_PATH);
    await asked.promise;
    expect(cloud.upgrades).toHaveLength(1);

    page.socket.close(1000, 'done');
    await lineArrives(closedBy('page', 1000));
    held.resolve(await tokens.apiToken(cloud.origin, { interactive: false }));
    await turn();

    expect(cloud.upgrades).toHaveLength(1);
  });
});

describe('a side that cannot keep up', () => {
  test('a Cloud that stops reading leaves the page undrained instead of the relay holding what it sends, and once it reads again everything arrives in order and whole', async () => {
    await endpointWith();
    const turn = await echoingSocket();
    const { page, cloud: upstream } = await joinedSocket(BRAIN_PATH);
    upstream.socket.pause();
    expect(upstream.socket.isPaused).toBe(true);

    const sent = await sendUntilUndrained(page.socket, turn);

    expect(upstream.received.length - 1).toBeLessThan(sent);
    upstream.socket.resume();
    await messagesArrive(upstream.socket, upstream.received, sent + 1);
    const arrived = inOrderAndWhole(upstream.received.slice(1), sent);
    expect({ order: arrived.order, whole: arrived.whole }).toEqual(arrived.expected);
  });

  test('a page that stops reading leaves the Cloud undrained instead of the relay holding what it sends, and once it reads again everything arrives in order and whole', async () => {
    await endpointWith();
    const turn = await echoingSocket();
    const { page, cloud: upstream } = await joinedSocket(BRAIN_PATH);
    page.socket.pause();
    expect(page.socket.isPaused).toBe(true);

    const sent = await sendUntilUndrained(upstream.socket, turn);

    expect(page.received.length - 1).toBeLessThan(sent);
    page.socket.resume();
    await messagesArrive(page.socket, page.received, sent + 1);
    expect(page.received[0]).toEqual(JOINED);
    const arrived = inOrderAndWhole(page.received.slice(1), sent);
    expect({ order: arrived.order, whole: arrived.whole }).toEqual(arrived.expected);
  });
});

describe('closing the endpoint', () => {
  test('closes a joined relayed socket and one still waiting for the Cloud as going away, ends both on the Cloud’s side, and finishes', async () => {
    const opened = await endpointWith();
    const joined = await joinedSocket(BRAIN_PATH);
    const arriving = nextUpgrade();
    const waiting = await relayedSocket(`${FILE_PATH}?documentId=${DOCUMENT}`);
    const pending = await arriving;

    await opened.close();
    endpoint = undefined;

    expect(await joined.page.closed).toEqual({ code: 1001, reason: '' });
    expect(await waiting.closed).toEqual({ code: 1001, reason: '' });
    expect(await joined.cloud.closed).toEqual({ code: 1001, reason: '' });
    expect(joined.page.received).toEqual([JOINED]);
    expect(waiting.received).toEqual([]);
    await pending.ended;
    expect(pending.accepted).toBeUndefined();
  });
});

describe('Simulate Offline', () => {
  test('when it turns on, a joined relayed socket and one still waiting for the Cloud close with 1014 and both end on the Cloud’s side; a socket opened while it is on is accepted and closes with 1014, and the Cloud receives no upgrade for it', async () => {
    await endpointWith();
    const joined = await joinedSocket(BRAIN_PATH);
    const arriving = nextUpgrade();
    const waiting = await relayedSocket(`${FILE_PATH}?documentId=${DOCUMENT}`);
    const pending = await arriving;

    const linesBefore = lines.length;
    simulateOffline(true);
    expect(lines.slice(linesBefore)).toEqual([
      closedBy('endpoint', 1014, 'simulated-offline'),
      closedBy('endpoint', 1014, 'simulated-offline'),
    ]);

    expect(await joined.page.closed).toEqual({ code: 1014, reason: '' });
    expect(await waiting.closed).toEqual({ code: 1014, reason: '' });
    expect(await joined.cloud.closed).toEqual({ code: 1001, reason: '' });
    expect(joined.page.received).toEqual([JOINED]);
    expect(waiting.received).toEqual([]);
    await pending.ended;
    expect(pending.accepted).toBeUndefined();
    const upgradesBefore = cloud.upgrades.length;
    const late = await relayedSocket(BRAIN_PATH);
    expect(late.socket.protocol).toBe('ok-relay');
    expect(await late.closed).toEqual({ code: 1014, reason: '' });
    expect(late.received).toEqual([]);
    expect(upgradesBefore).toBe(2);
    expect(cloud.upgrades).toHaveLength(upgradesBefore);
    expect(lines.filter((line) => line.event === 'local-endpoint.relay-closed')).toEqual([
      closedBy('endpoint', 1014, 'simulated-offline'),
      closedBy('endpoint', 1014, 'simulated-offline'),
      closedBy('endpoint', 1014, 'simulated-offline'),
    ]);
  });

  test('once it is off, a new relayed socket joins the Cloud and passes messages both ways', async () => {
    await endpointWith();
    simulateOffline(true);
    const cut = await relayedSocket(BRAIN_PATH);
    expect(await cut.closed).toEqual({ code: 1014, reason: '' });

    simulateOffline(false);
    const { page, cloud: upstream } = await joinedSocket(BRAIN_PATH);
    upstream.socket.send('back');
    await messagesArrive(page.socket, page.received, 2);

    expect(upstream.received).toEqual([{ data: Buffer.from('joined?'), binary: false }]);
    expect(page.received).toEqual([JOINED, { data: Buffer.from('back'), binary: false }]);
    expect(cloud.upgrades).toHaveLength(1);
  });

  test('with no one signed in while it is on, a forward is still answered signed-out and a new socket still closes with 1001, and nothing reaches the Cloud', async () => {
    await endpointWith(
      accountWith({
        apiToken: async () => ({ kind: 'sign-in-required' }),
        signedInAccount: async () => ({ status: 'signed-out' }),
      }),
    );
    simulateOffline(true);

    const socket = await relayedSocket(BRAIN_PATH);
    const answer = await (await pageSession()).request({ path: '/v1/me' });

    expect(await socket.closed).toEqual({ code: 1001, reason: '' });
    expect(socket.received).toEqual([]);
    expect(answer.status).toBe(401);
    expect(answer.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBe('signed_out');
    expect(cloud.upgrades).toEqual([]);
    expect(cloud.calls).toEqual([]);
  });
});

describe('the join message', () => {
  test.each([
    ['a brain', BRAIN_PATH],
    ['a shared file', `${FILE_PATH}?documentId=${DOCUMENT}`],
  ])(
    'on %s’s path, the page’s socket receives it once and first when the Cloud’s socket opens, before messages the Cloud sends as it opens, and then only the Cloud’s messages, unchanged and with their kind',
    async (_name, path) => {
      await endpointWith();
      const arriving = nextUpgrade();
      const page = await relayedSocket(path);
      const upstream = (await arriving).accept();
      upstream.socket.send('1');
      upstream.socket.send(Buffer.from([7, 7]), { binary: true });
      await messagesArrive(page.socket, page.received, 3);
      upstream.socket.send('later');
      await messagesArrive(page.socket, page.received, 4);

      expect(page.received).toEqual([
        JOINED,
        { data: Buffer.from('1'), binary: false },
        { data: Buffer.from([7, 7]), binary: true },
        { data: Buffer.from('later'), binary: false },
      ]);
    },
  );

  test('a socket that joins on its attempt after a renewed token receives it once, first', async () => {
    await endpointWith();
    let attempts = 0;
    cloud.answerUpgrades((upgrade) => {
      attempts += 1;
      if (attempts === 1) {
        upgrade.refuse(
          401,
          {
            'www-authenticate': 'Bearer',
          },
          'Project authentication required',
        );
        return;
      }
      upgrade.accept().socket.send('after the renewal');
    });

    const page = await relayedSocket(BRAIN_PATH);
    await messagesArrive(page.socket, page.received, 2);

    expect(page.received).toEqual([
      JOINED,
      { data: Buffer.from('after the renewal'), binary: false },
    ]);
    expect(cloud.upgrades).toHaveLength(2);
    expect(lines).toContainEqual({ event: 'local-endpoint.relay-joined', renewed: true });
  });

  test('a socket that a sign-out ends while the Cloud holds its upgrade receives nothing before its close', async () => {
    let signedOut: ((origin: string, signedIn: boolean) => void) | undefined;
    await endpointWith(
      accountWith({
        onAccountChange: (listener) => {
          signedOut = listener;
          return () => undefined;
        },
      }),
    );
    const arriving = nextUpgrade();
    const page = await relayedSocket(BRAIN_PATH);
    const held = await arriving;

    signedOut?.(cloud.origin, false);

    expect(await page.closed).toEqual({ code: 1001, reason: '' });
    expect(page.received).toEqual([]);
    await held.ended;
    expect(held.accepted).toBeUndefined();
  });
});
