import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  LOCAL_ACCOUNT_PATH,
  LOCAL_BRAINS_PATH,
  LOCAL_ENDPOINT_CAPABILITY_HEADER,
  LOCAL_ENDPOINT_CLOSE_CODES,
  LOCAL_ENDPOINT_EVENTS_PATH,
  LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE,
  LOCAL_ENDPOINT_RELAY_SUBPROTOCOL,
  localEndpointSubprotocols,
} from '@inkeep/openknowledge-core/local-api';
import {
  admitLocalEndpointRequest,
  admitLocalEndpointUpgrade,
  LocalEndpointReplySchema,
} from '@inkeep/openknowledge-core/server';
import { describe, expect, test } from 'vitest';
import type { LocalEndpointAddress } from './desktop-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
  type StandInRelay,
  standInAdmitsRequest,
  standInAdmitsUpgrade,
} from './local-endpoint-stand-in.test-helper';

const PORT = 50_123;
const CAPABILITY = 'Qx7-'.repeat(10).concat('Qx7');
const OTHER_CAPABILITY = 'Rz9_'.repeat(10).concat('Rz9');
const LAUNCH = { port: PORT, capability: CAPABILITY };
const ADDRESS = {
  origin: `https://127.0.0.1:${PORT}`,
  capability: CAPABILITY,
  offersStartAtLogin: true,
};
const ENDPOINT_HOST = `127.0.0.1:${PORT}`;

const REQUEST_ROWS: readonly { name: string; host: string; capability: string | undefined }[] = [
  {
    name: 'the endpoint’s host with this launch’s capability',
    host: ENDPOINT_HOST,
    capability: CAPABILITY,
  },
  { name: 'another port', host: `127.0.0.1:${PORT + 1}`, capability: CAPABILITY },
  {
    name: 'the loopback name in place of the address',
    host: `localhost:${PORT}`,
    capability: CAPABILITY,
  },
  { name: 'no port', host: '127.0.0.1', capability: CAPABILITY },
  { name: 'no capability', host: ENDPOINT_HOST, capability: undefined },
  { name: 'an empty capability', host: ENDPOINT_HOST, capability: '' },
  { name: 'another launch’s capability', host: ENDPOINT_HOST, capability: OTHER_CAPABILITY },
  { name: 'a prefix of the capability', host: ENDPOINT_HOST, capability: CAPABILITY.slice(0, -1) },
  {
    name: 'the capability in another case',
    host: ENDPOINT_HOST,
    capability: CAPABILITY.toLowerCase(),
  },
];

const UPGRADE_ROWS: readonly { name: string; host: string; protocols: readonly string[] }[] = [
  {
    name: 'the relay protocol with this launch’s capability',
    host: ENDPOINT_HOST,
    protocols: localEndpointSubprotocols(CAPABILITY),
  },
  {
    name: 'another port',
    host: `127.0.0.1:${PORT + 1}`,
    protocols: localEndpointSubprotocols(CAPABILITY),
  },
  {
    name: 'another launch’s capability',
    host: ENDPOINT_HOST,
    protocols: localEndpointSubprotocols(OTHER_CAPABILITY),
  },
  {
    name: 'no relay protocol',
    host: ENDPOINT_HOST,
    protocols: [localEndpointSubprotocols(CAPABILITY)[1]],
  },
  {
    name: 'no capability protocol',
    host: ENDPOINT_HOST,
    protocols: [localEndpointSubprotocols(CAPABILITY)[0]],
  },
  {
    name: 'another launch’s capability offered before this launch’s',
    host: ENDPOINT_HOST,
    protocols: [
      ...localEndpointSubprotocols(OTHER_CAPABILITY),
      localEndpointSubprotocols(CAPABILITY)[1],
    ],
  },
];

const BRAIN_ID = 'brn_01hzx3k8m2n4p6q8r0s2t4v6w8';
const COLLABORATION_PATH = `/v1/brains/${BRAIN_ID}/collab`;

function socketAt(
  endpoint: LocalEndpointStandIn,
  served: LocalEndpointAddress,
  path: string,
  {
    scheme = 'wss:',
    capability = served.capability,
  }: { scheme?: string; capability?: string } = {},
): WebSocket {
  const address = new URL(path, served.origin);
  address.protocol = scheme;
  return new endpoint.inputs.relaySocket(address, [...localEndpointSubprotocols(capability)]);
}

function observed(socket: WebSocket): object[] {
  const log: object[] = [];
  socket.addEventListener('open', () =>
    log.push({ type: 'open', protocol: socket.protocol, readyState: socket.readyState }),
  );
  socket.addEventListener('message', ({ data }) =>
    log.push({
      type: 'message',
      data:
        typeof data === 'string'
          ? data
          : data instanceof ArrayBuffer
            ? [...new Uint8Array(data)]
            : Object.prototype.toString.call(data),
    }),
  );
  socket.addEventListener('error', () =>
    log.push({ type: 'error', readyState: socket.readyState }),
  );
  socket.addEventListener('close', ({ code, reason, wasClean }) =>
    log.push({ type: 'close', code, reason, wasClean, readyState: socket.readyState }),
  );
  return log;
}

function relayedTo(endpoint: LocalEndpointStandIn): StandInRelay[] {
  const relays: StandInRelay[] = [];
  endpoint.answerRelay((relay) => relays.push(relay));
  return relays;
}

const drained = () => new Promise<void>((resolve) => setImmediate(resolve));

const OPENED = { type: 'open', protocol: LOCAL_ENDPOINT_RELAY_SUBPROTOCOL, readyState: 1 };
const JOINED = { type: 'message', data: LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE };
const NEVER_OPENED = [
  { type: 'error', readyState: 3 },
  { type: 'close', code: 1006, reason: '', wasClean: false, readyState: 3 },
];

describe('the stand-in’s admission', () => {
  test('admits and refuses a request exactly as the endpoint’s own admission does', () => {
    const verdicts = REQUEST_ROWS.map(({ name, host, capability }) => {
      const sent =
        capability === undefined ? {} : { [LOCAL_ENDPOINT_CAPABILITY_HEADER]: capability };
      const endpoint = admitLocalEndpointRequest(
        { method: 'GET', headers: { host, origin: APP_SHELL_ORIGIN, ...sent } },
        LAUNCH,
      );
      return {
        name,
        endpoint: endpoint.kind === 'admitted',
        standIn: standInAdmitsRequest(
          new URL(`https://${host}${LOCAL_ACCOUNT_PATH}`),
          new Headers(sent),
          ADDRESS,
        ),
      };
    });

    expect(verdicts.filter((row) => row.endpoint !== row.standIn)).toEqual([]);
    expect(verdicts.filter((row) => row.endpoint).map((row) => row.name)).toEqual([
      REQUEST_ROWS[0]?.name,
    ]);
  });

  test('admits and refuses an event socket exactly as the endpoint’s own admission does', () => {
    const verdicts = UPGRADE_ROWS.map(({ name, host, protocols }) => {
      const endpoint = admitLocalEndpointUpgrade(
        {
          headers: {
            host,
            origin: APP_SHELL_ORIGIN,
            'sec-websocket-protocol': protocols.join(', '),
          },
        },
        LAUNCH,
      );
      return {
        name,
        endpoint: endpoint.kind === 'admitted',
        standIn: standInAdmitsUpgrade(
          new URL(`wss://${host}${LOCAL_ENDPOINT_EVENTS_PATH}`),
          protocols,
          ADDRESS,
        ),
      };
    });

    expect(verdicts.filter((row) => row.endpoint !== row.standIn)).toEqual([]);
    expect(verdicts.filter((row) => row.endpoint).map((row) => row.name)).toEqual([
      UPGRADE_ROWS[0]?.name,
    ]);
  });

  test('a request the endpoint would refuse, or one sent with credentials, is a fetch the browser rejects', async () => {
    const endpoint = createLocalEndpointStandIn();
    endpoint.answerLocal('account.get', () => ({
      kind: 'signed_out',
      cloudOrigin: 'https://cloud.example',
    }));
    const served = endpoint.serve();
    const account = `${served.origin}${LOCAL_ACCOUNT_PATH}`;
    const send = (init: RequestInit) =>
      endpoint.inputs.fetch(account, init).then(
        (response) => response.status,
        (error: unknown) => String(error),
      );

    const outcomes = await Promise.all([
      send({ headers: { [LOCAL_ENDPOINT_CAPABILITY_HEADER]: OTHER_CAPABILITY } }),
      send({
        headers: { [LOCAL_ENDPOINT_CAPABILITY_HEADER]: served.capability },
        credentials: 'include',
      }),
      send({ headers: { [LOCAL_ENDPOINT_CAPABILITY_HEADER]: served.capability } }),
    ]);

    expect(outcomes).toEqual(['TypeError: Failed to fetch', 'TypeError: Failed to fetch', 200]);
  });
});

describe('the stand-in’s launches and answers', () => {
  test('each launch has the origin and capability shape the background process hands main', () => {
    const endpoint = createLocalEndpointStandIn();
    const launches = [endpoint.address, endpoint.serve()];
    const fingerprint256 = Array.from({ length: 32 }, () => 'AB').join(':');

    expect(
      launches.map(
        (launch) => LocalEndpointReplySchema.safeParse({ ...launch, fingerprint256 }).success,
      ),
    ).toEqual([true, true]);
    expect(new Set(launches.map((launch) => launch?.origin)).size).toBe(2);
  });

  test('a path no operation declares gets the endpoint’s not found', async () => {
    const endpoint = createLocalEndpointStandIn();
    const served = endpoint.serve();

    const response = await endpoint.inputs.fetch(`${served.origin}/v1/local/nothing-serves-this`, {
      headers: { [LOCAL_ENDPOINT_CAPABILITY_HEADER]: served.capability },
    });

    expect({ status: response.status, body: await response.json() }).toMatchObject({
      status: 404,
      body: { code: 'NOT_FOUND' },
    });
  });

  test('answers the two published upload routes in their published form only', async () => {
    const endpoint = createLocalEndpointStandIn();
    const served = endpoint.serve();
    const usage = { usedBytes: 10, reservedBytes: 0, limitBytes: 100, warnAtBytes: 80 };
    const part = { partNumber: 1, size: 3 };
    endpoint.answerUpload('usage', () => usage);
    endpoint.answerUpload('part', () => part);
    const headers = { [LOCAL_ENDPOINT_CAPABILITY_HEADER]: served.capability };
    const answered = async (response: Response) => ({
      status: response.status,
      body: await response.json(),
    });

    expect({
      usage: await answered(
        await endpoint.inputs.fetch(`${served.origin}/v1/brains/${BRAIN_ID}/uploads/usage`, {
          headers,
        }),
      ),
      part: await answered(
        await endpoint.inputs.fetch(`${served.origin}/v1/brains/${BRAIN_ID}/uploads/up_1/parts/1`, {
          method: 'PUT',
          headers,
          body: new Uint8Array([1, 2, 3]),
        }),
      ),
      earlierPath: (
        await endpoint.inputs.fetch(`${served.origin}/brains/${BRAIN_ID}/api/uploads/usage`, {
          headers,
        })
      ).status,
    }).toEqual({
      usage: { status: 200, body: usage },
      part: { status: 200, body: part },
      earlierPath: 404,
    });
  });
});

describe('a relayed socket', () => {
  test.each([
    { binaryType: 'blob', binaryFrame: '[object Blob]' },
    { binaryType: 'arraybuffer', binaryFrame: [1, 2, 3] },
  ] as const)(
    'opens at once with the relay’s protocol, hears the join only when the Cloud joins and before any Cloud frame, and takes a binary frame as $binaryType',
    async ({ binaryType, binaryFrame }) => {
      const endpoint = createLocalEndpointStandIn();
      const relays = relayedTo(endpoint);
      const socket = socketAt(endpoint, endpoint.serve(), COLLABORATION_PATH);
      socket.binaryType = binaryType;
      const log = observed(socket);
      await drained();
      const beforeTheJoin = [...log];

      for (const relay of relays) {
        relay.join();
        relay.send(new Uint8Array([1, 2, 3]));
        relay.send('text-after');
        relay.closeFromEndpoint(LOCAL_ENDPOINT_CLOSE_CODES.upstreamFailed);
      }
      await drained();

      expect({ paths: relays.map((relay) => relay.url.pathname), beforeTheJoin, log }).toEqual({
        paths: [COLLABORATION_PATH],
        beforeTheJoin: [OPENED],
        log: [
          OPENED,
          JOINED,
          { type: 'message', data: binaryFrame },
          { type: 'message', data: 'text-after' },
          { type: 'close', code: 1014, reason: '', wasClean: true, readyState: 3 },
        ],
      });
    },
  );

  test('holds what the page sends before the join and hands it to the Cloud at the join, in order', async () => {
    const endpoint = createLocalEndpointStandIn();
    const relays = relayedTo(endpoint);
    const socket = socketAt(endpoint, endpoint.serve(), COLLABORATION_PATH);
    await drained();

    socket.send('first');
    socket.send(new Uint8Array([7, 8]));
    const beforeTheJoin = relays.map((relay) => [...relay.received]);
    for (const relay of relays) relay.join();
    socket.send('after');

    expect({ beforeTheJoin, received: relays.map((relay) => relay.received) }).toEqual({
      beforeTheJoin: [[]],
      received: [['first', new Uint8Array([7, 8]), 'after']],
    });
  });

  test.each([
    {
      name: 'a close with a code and a reason passes both',
      cloudCloses: (relay: StandInRelay) => relay.closeFromCloud(4403, 'cloud-said-no'),
      seen: { code: 4403, reason: 'cloud-said-no', wasClean: true },
    },
    {
      name: 'a bare close reaches the page as 1005',
      cloudCloses: (relay: StandInRelay) => relay.closeFromCloud(1005),
      seen: { code: 1005, reason: '', wasClean: true },
    },
    {
      name: 'a dropped Cloud socket reaches the page as an unclean 1006, with no error',
      cloudCloses: (relay: StandInRelay) => relay.closeFromCloud(1006),
      seen: { code: 1006, reason: '', wasClean: false },
    },
  ])('after the join, the Cloud’s close passes through: $name', async ({ cloudCloses, seen }) => {
    const endpoint = createLocalEndpointStandIn();
    const relays = relayedTo(endpoint);
    const log = observed(socketAt(endpoint, endpoint.serve(), COLLABORATION_PATH));
    await drained();

    for (const relay of relays) {
      relay.join();
      cloudCloses(relay);
    }
    await drained();

    expect(log).toEqual([OPENED, JOINED, { type: 'close', ...seen, readyState: 3 }]);
  });

  test('before the join, only the endpoint closes it, with one of its own codes and no reason, and the Cloud can neither send nor close', async () => {
    const endpoint = createLocalEndpointStandIn();
    const relays = relayedTo(endpoint);
    const log = observed(socketAt(endpoint, endpoint.serve(), COLLABORATION_PATH));
    await drained();
    const [relay] = relays;

    expect(() => relay?.send('early')).toThrow('Call join() first');
    expect(() => relay?.closeFromCloud(4403, 'refused')).toThrow(
      'only the endpoint closes a relayed socket',
    );
    relay?.closeFromEndpoint(LOCAL_ENDPOINT_CLOSE_CODES.goingAway);
    await drained();

    expect(log).toEqual([
      OPENED,
      { type: 'close', code: 1001, reason: '', wasClean: true, readyState: 3 },
    ]);
  });

  test.each([
    {
      name: 'with a code and a reason',
      pageCloses: (socket: WebSocket) => socket.close(4000, 'page-bye'),
      sent: { code: 4000, reason: 'page-bye' },
    },
    {
      name: 'bare',
      pageCloses: (socket: WebSocket) => socket.close(),
      sent: { code: 1005, reason: '' },
    },
  ])(
    'a page’s close, $name, reaches the Cloud as the page sent it',
    async ({ pageCloses, sent }) => {
      const endpoint = createLocalEndpointStandIn();
      const relays = relayedTo(endpoint);
      const socket = socketAt(endpoint, endpoint.serve(), COLLABORATION_PATH);
      const log = observed(socket);
      await drained();
      for (const relay of relays) relay.join();
      await drained();

      pageCloses(socket);
      await drained();

      expect({ cloudSaw: relays.map((relay) => relay.closedByPage), log }).toEqual({
        cloudSaw: [sent],
        log: [OPENED, JOINED, { type: 'close', ...sent, wasClean: true, readyState: 3 }],
      });
    },
  );

  test.each([
    {
      name: 'another launch’s capability',
      path: COLLABORATION_PATH,
      capability: 'Rz9_'.repeat(10).concat('Rz9'),
    },
    { name: 'a path under the earlier projects root', path: `/projects/${BRAIN_ID}/collab` },
    { name: 'a path below a brain’s collaboration path', path: `${COLLABORATION_PATH}/more` },
    { name: 'a plain ws: address', path: COLLABORATION_PATH, scheme: 'ws:' },
  ])(
    'a socket the endpoint would refuse, at $name, never opens: an error, then an unclean 1006',
    async ({ path, ...offered }) => {
      const endpoint = createLocalEndpointStandIn();
      const relays = relayedTo(endpoint);
      const log = observed(socketAt(endpoint, endpoint.serve(), path, offered));
      await drained();

      expect({ relays: relays.length, log }).toEqual({ relays: 0, log: NEVER_OPENED });
    },
  );

  test('the page cannot send before it opens or close it with the endpoint’s own code, and closing it while it connects fails it', async () => {
    const endpoint = createLocalEndpointStandIn();
    const relays = relayedTo(endpoint);
    const socket = socketAt(endpoint, endpoint.serve(), COLLABORATION_PATH);
    const log = observed(socket);

    expect(() => socket.send('early')).toThrow(
      expect.objectContaining({ name: 'InvalidStateError' }),
    );
    expect(() => socket.close(LOCAL_ENDPOINT_CLOSE_CODES.goingAway)).toThrow(
      expect.objectContaining({ name: 'InvalidAccessError' }),
    );
    socket.close();
    await drained();

    expect({ relays: relays.length, log }).toEqual({ relays: 0, log: NEVER_OPENED });
  });

  test('its handler properties hear what its listeners hear', async () => {
    const endpoint = createLocalEndpointStandIn();
    const relays = relayedTo(endpoint);
    const served = endpoint.serve();
    const heard: string[] = [];
    const joined = socketAt(endpoint, served, COLLABORATION_PATH);
    joined.onopen = () => heard.push('joined: open');
    joined.onmessage = ({ data }) => heard.push(`joined: message ${String(data)}`);
    joined.onclose = ({ code }) => heard.push(`joined: close ${code}`);
    const refused = socketAt(endpoint, served, `/projects/${BRAIN_ID}/collab`);
    refused.onerror = () => heard.push('refused: error');
    refused.onclose = ({ code }) => heard.push(`refused: close ${code}`);
    await drained();

    for (const relay of relays) {
      relay.join();
      relay.closeFromEndpoint(LOCAL_ENDPOINT_CLOSE_CODES.goingAway);
    }
    await drained();

    expect(heard).toEqual([
      'joined: open',
      'refused: error',
      'refused: close 1006',
      `joined: message ${LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE}`,
      'joined: close 1001',
    ]);
  });

  test('when the endpoint stops, its event stream and every relayed socket close as going away', async () => {
    const endpoint = createLocalEndpointStandIn();
    relayedTo(endpoint);
    const served = endpoint.serve();
    const events = new URL(LOCAL_ENDPOINT_EVENTS_PATH, served.origin);
    events.protocol = 'wss:';
    const logs = [
      observed(
        new endpoint.inputs.WebSocket(events, [...localEndpointSubprotocols(served.capability)]),
      ),
      observed(socketAt(endpoint, served, COLLABORATION_PATH)),
    ];
    await drained();

    endpoint.serve();
    await drained();

    const closedAsGoingAway = [
      OPENED,
      { type: 'close', code: 1001, reason: '', wasClean: true, readyState: 3 },
    ];
    expect(logs).toEqual([closedAsGoingAway, closedAsGoingAway]);
  });
});

describe('the background host’s status', () => {
  test('answers the latest status set, and a listener hears each status set after it subscribes until it stops listening', async () => {
    const endpoint = createLocalEndpointStandIn();
    const { backgroundHost } = endpoint.inputs;
    const heard: BackgroundHostStatus[] = [];
    const beforeAny = await backgroundHost.status();
    const stopListening = backgroundHost.onStatus((status) => heard.push(status));

    endpoint.setBackgroundHostStatus('connecting');
    endpoint.setBackgroundHostStatus('running');
    await drained();
    const whileListening = await backgroundHost.status();
    stopListening();
    endpoint.setBackgroundHostStatus('could-not-start');
    await drained();

    expect({ beforeAny, heard, whileListening, afterwards: await backgroundHost.status() }).toEqual(
      {
        beforeAny: null,
        heard: ['connecting', 'running'],
        whileListening: 'running',
        afterwards: 'could-not-start',
      },
    );
  });
});

describe('finishing the stand-in', () => {
  const askedForBrains = async (endpoint: LocalEndpointStandIn, served: LocalEndpointAddress) => {
    await endpoint.inputs.fetch(`${served.origin}${LOCAL_BRAINS_PATH}`, {
      headers: { [LOCAL_ENDPOINT_CAPABILITY_HEADER]: served.capability },
    });
  };
  const operationLeft =
    'While this test ran, the page requested GET /v1/local/brains (local_brains_list), which no answer given to the local endpoint stand-in covers, so each got 501. Answer each operation with answerLocal, answerCloud or answerUpload before the page requests it.';

  test.each([
    {
      name: 'an operation',
      leave: askedForBrains,
      reported: operationLeft,
    },
    {
      name: 'a published upload route',
      leave: async (endpoint: LocalEndpointStandIn, served: LocalEndpointAddress) => {
        await endpoint.inputs.fetch(`${served.origin}/v1/brains/${BRAIN_ID}/uploads/usage`, {
          headers: { [LOCAL_ENDPOINT_CAPABILITY_HEADER]: served.capability },
        });
      },
      reported: `While this test ran, the page requested GET /v1/brains/${BRAIN_ID}/uploads/usage (the published upload route GET /v1/brains/{brainId}/uploads/usage), which no answer given to the local endpoint stand-in covers, so each got 501. Answer each operation with answerLocal, answerCloud or answerUpload before the page requests it.`,
    },
    {
      name: 'a relayed socket',
      leave: async (endpoint: LocalEndpointStandIn, served: LocalEndpointAddress) => {
        socketAt(endpoint, served, COLLABORATION_PATH);
        await drained();
      },
      reported: `While this test ran, the page opened a relayed socket at ${COLLABORATION_PATH}, which no answer given to the local endpoint stand-in covers, so the Cloud never joined. Answer relayed sockets with answerRelay before the page opens one.`,
    },
    {
      name: 'an operation and two relayed sockets',
      leave: async (endpoint: LocalEndpointStandIn, served: LocalEndpointAddress) => {
        await askedForBrains(endpoint, served);
        socketAt(endpoint, served, COLLABORATION_PATH);
        socketAt(endpoint, served, `/brains/${BRAIN_ID}/collab`);
        await drained();
      },
      reported: `${operationLeft} While this test ran, the page opened relayed sockets at ${COLLABORATION_PATH}, /brains/${BRAIN_ID}/collab, which no answer given to the local endpoint stand-in covers, so the Cloud never joined. Answer relayed sockets with answerRelay before the page opens one.`,
    },
  ])(
    'fails, naming $name the page left unanswered and how to answer it',
    async ({ leave, reported }) => {
      const endpoint = createLocalEndpointStandIn();
      await leave(endpoint, endpoint.serve());

      expect(() => endpoint.finish()).toThrow(new Error(reported));
    },
  );

  test('passes when the page left nothing unanswered, and leaves the endpoint unavailable', async () => {
    const endpoint = createLocalEndpointStandIn();
    endpoint.answerLocal('account.get', () => ({
      kind: 'signed_out',
      cloudOrigin: 'https://cloud.example',
    }));
    relayedTo(endpoint);
    const served = endpoint.serve();
    await endpoint.inputs.fetch(`${served.origin}${LOCAL_ACCOUNT_PATH}`, {
      headers: { [LOCAL_ENDPOINT_CAPABILITY_HEADER]: served.capability },
    });
    socketAt(endpoint, served, COLLABORATION_PATH);
    await drained();

    expect(() => endpoint.finish()).not.toThrow();
    expect(endpoint.inputs.endpoint.current()).toEqual({ state: 'unavailable' });
  });

  test('happens when the test that made the stand-in finishes', ({ onTestFinished }) => {
    let endpoint: LocalEndpointStandIn | undefined;
    onTestFinished(() => {
      expect(endpoint?.inputs.endpoint.current()).toEqual({ state: 'unavailable' });
    });

    endpoint = createLocalEndpointStandIn();

    expect(endpoint.inputs.endpoint.current().state).toBe('available');
  });
});
