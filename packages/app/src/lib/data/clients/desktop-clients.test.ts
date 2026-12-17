import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { subscriptionRetryDelayMs } from '@inkeep/openknowledge-core/collaboration-reconnect';
import {
  LOCAL_ENDPOINT_CAPABILITY_HEADER,
  LOCAL_ENDPOINT_EVENTS_PATH,
  localEndpointSubprotocols,
} from '@inkeep/openknowledge-core/local-api';
import {
  brainIdOnWire,
  type CloudAccountRef,
  type CloudBrainId,
  type CloudServer,
} from '@inkeep/openknowledge-core/names';
import {
  classifyPublicApiError,
  createPublicApiClient,
  PUBLIC_API_CLIENT_TIMEOUT_MS,
  publicApiCallMayHaveApplied,
  publicApiTransportFailure,
} from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { CloudBrainRef, ReadAgainSignal } from './clients';
import { createDesktopClients } from './desktop-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
  type StandInRequest,
} from './local-endpoint-stand-in.test-helper';

const CLOUD_SERVER = 'https://cloud.example' as CloudServer;
const ACCOUNT: CloudAccountRef = { server: CLOUD_SERVER, accountId: 'usr_ada' };
const BRAIN: CloudBrainRef = {
  host: 'cloud',
  account: ACCOUNT,
  workspaceId: 'wsp_atlas',
  brainId: 'brn_01hzx3k8m2n4p6q8r0s2t4v6w8' as CloudBrainId,
};
const NOT_SENT = {
  kind: 'internal',
  source: 'client',
  code: undefined,
  status: undefined,
  defined: false,
};
const LISTED_BRAIN = {
  id: 'brn_01hzx3k8m2n4p6q8r0s2t4v6w9',
  name: 'Field notes',
  description: '',
  lastOpenedAt: null,
  createdAt: null,
  folder: '/Volumes/Scratch/field-notes',
  availability: { kind: 'available' },
} as const;

function desktop() {
  const endpoint = createLocalEndpointStandIn();
  const clients = createDesktopClients({ cloudServer: CLOUD_SERVER, ...endpoint.inputs });
  return { endpoint, clients };
}

function sentTo(request: StandInRequest | undefined) {
  return {
    origin: request?.url.origin,
    path: request?.url.pathname,
    capability: request?.headers.get(LOCAL_ENDPOINT_CAPABILITY_HEADER),
    account: request?.headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId),
    credentials: request?.credentials,
  };
}

function settled<T>(work: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  return work.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

function failureOf(outcome: { value: unknown } | { error: unknown }) {
  if (!('error' in outcome)) throw new Error(`The call answered ${JSON.stringify(outcome.value)}.`);
  return classifyPublicApiError(outcome.error);
}

function drained(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function recorded(endpoint: LocalEndpointStandIn) {
  return endpoint.connections.map(({ url, protocols, state }) => ({
    url: url.href,
    protocols,
    state,
  }));
}

afterEach(() => {
  vi.useRealTimers();
});

const COUNT_ONLY = { unread: true, limit: 0, includeTotalCount: true } as const;
const COUNT_ANSWER = { items: [], nextCursor: null, totalCount: 0 };

describe('a Cloud call from a desktop window', () => {
  test('an account’s call goes to the endpoint’s origin with its capability and the account, and carries no credentials', async () => {
    const { endpoint, clients } = desktop();
    endpoint.answerCloud('me.notifications.list', () => COUNT_ANSWER);

    await expect(clients.account(ACCOUNT).api.me.notifications.list(COUNT_ONLY)).resolves.toEqual(
      COUNT_ANSWER,
    );

    expect(endpoint.requests.map(sentTo)).toEqual([
      {
        origin: endpoint.address?.origin,
        path: '/v1/me/notifications',
        capability: endpoint.address?.capability,
        account: ACCOUNT.accountId,
        credentials: 'omit',
      },
    ]);
  });

  test('a Cloud brain’s call goes to the endpoint’s origin at the brain’s own path, with its capability and the brain’s account, and carries no credentials', async () => {
    const { endpoint, clients } = desktop();
    endpoint.answerCloud('brains.settings.get', () => ({ settings: {} }));

    await expect(
      clients.cloudBrain(BRAIN).api.brains.settings.get({ brainId: brainIdOnWire(BRAIN) }),
    ).resolves.toMatchObject({ settings: {} });

    expect(endpoint.requests.map(sentTo)).toEqual([
      {
        origin: endpoint.address?.origin,
        path: `/v1/brains/${BRAIN.brainId}/settings`,
        capability: endpoint.address?.capability,
        account: ACCOUNT.accountId,
        credentials: 'omit',
      },
    ]);
  });

  test('a client a caller builds from the transport names the place’s account and sends no credentials, whatever the caller asks for', async () => {
    const { endpoint, clients } = desktop();
    endpoint.answerCloud('me.notifications.list', () => COUNT_ANSWER);
    const own = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'except-outputs',
      ...clients.account(ACCOUNT).transport,
      headers: { [CLOUD_REQUEST_HEADER.expectedPrincipalId]: 'usr_someone_else' },
      credentials: 'include',
    });

    await own.me.notifications.list(COUNT_ONLY);

    expect(sentTo(endpoint.requests.at(-1))).toMatchObject({
      origin: endpoint.address?.origin,
      account: ACCOUNT.accountId,
      credentials: 'omit',
    });
  });

  test('the page-closing client sends its call so it survives the page closing', async () => {
    const { endpoint, clients } = desktop();
    endpoint.answerCloud('me.notifications.list', () => COUNT_ANSWER);

    await clients.account(ACCOUNT).closingPage.me.notifications.list(COUNT_ONLY);

    expect(endpoint.requests.map(({ keepalive }) => keepalive)).toEqual([true]);
  });

  test('a client keeps its identity when the endpoint restarts, and its next call goes to the new origin with the new capability', async () => {
    const { endpoint, clients } = desktop();
    endpoint.answerCloud('me.notifications.list', () => COUNT_ANSWER);
    const { api } = clients.account(ACCOUNT);
    await api.me.notifications.list(COUNT_ONLY);

    const restarted = endpoint.serve();
    await api.me.notifications.list(COUNT_ONLY);

    expect(clients.account({ ...ACCOUNT }).api).toBe(api);
    expect(sentTo(endpoint.requests.at(-1))).toMatchObject({
      origin: restarted.origin,
      capability: restarted.capability,
    });
  });
});

describe('a request before the endpoint can take it', () => {
  test('waits while the endpoint has no value yet, and is sent once the endpoint serves', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { endpoint, clients } = desktop();
    endpoint.answerLocal('brains.list', () => ({ items: [LISTED_BRAIN], nextCursor: null }));
    endpoint.holdNoneYet();

    const listed = settled(clients.thisComputer.api.brains.list({}));
    await vi.advanceTimersByTimeAsync(PUBLIC_API_CLIENT_TIMEOUT_MS - 1);
    expect(endpoint.requests).toEqual([]);
    endpoint.serve();

    await expect(listed).resolves.toEqual({ value: { items: [LISTED_BRAIN], nextCursor: null } });
  });

  test('fails as not sent at its own deadline when the endpoint never gets a value, and nothing reaches the endpoint', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { endpoint, clients } = desktop();
    endpoint.holdNoneYet();

    const listed = settled(clients.thisComputer.api.brains.list({}));
    await vi.advanceTimersByTimeAsync(PUBLIC_API_CLIENT_TIMEOUT_MS);
    const failure = failureOf(await listed);

    expect(failure).toEqual(NOT_SENT);
    expect(publicApiCallMayHaveApplied(failure)).toBe(false);
    expect(endpoint.requests).toEqual([]);
  });

  test('fails as not sent at once when the endpoint is unavailable', async () => {
    const { endpoint, clients } = desktop();
    endpoint.becomeUnavailable();

    const failure = failureOf(
      await settled(clients.account(ACCOUNT).api.me.notifications.list(COUNT_ONLY)),
    );

    expect(failure).toEqual(NOT_SENT);
    expect(endpoint.requests).toEqual([]);
  });

  test('a request waiting for a value fails as not sent at once when the endpoint becomes unavailable', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { endpoint, clients } = desktop();
    endpoint.holdNoneYet();

    const listed = settled(clients.thisComputer.api.brains.list({}));
    await vi.advanceTimersByTimeAsync(1);
    endpoint.becomeUnavailable();

    expect(failureOf(await listed)).toEqual(NOT_SENT);
  });

  test('who is signed in is a failed read, not signed out, when the endpoint never gets a value or is unavailable', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { endpoint, clients } = desktop();
    endpoint.holdNoneYet();

    const waited = settled(clients.session.read(new AbortController().signal));
    await vi.advanceTimersByTimeAsync(PUBLIC_API_CLIENT_TIMEOUT_MS);
    endpoint.becomeUnavailable();
    const refused = settled(clients.session.read(new AbortController().signal));

    expect([failureOf(await waited), failureOf(await refused)]).toEqual([NOT_SENT, NOT_SENT]);
  });
});

describe('the endpoint’s own answers', () => {
  test.each(['cloud_unreachable', 'outcome_unknown'] as const)(
    '%s reaches the page as the network failure a browser’s failed fetch is',
    async (state) => {
      const { endpoint, clients } = desktop();
      endpoint.answerCloud('me.notifications.list', () => endpoint.stateAnswer(state));

      const failure = failureOf(
        await settled(clients.account(ACCOUNT).api.me.notifications.list(COUNT_ONLY)),
      );

      expect(failure).toEqual(publicApiTransportFailure('network'));
    },
  );

  test('a cloud-unreachable answer whose body broke after its headers fails only the call, as the network failure', async () => {
    const { endpoint, clients } = desktop();
    endpoint.answerCloud('me.notifications.list', () => {
      const answer = endpoint.stateAnswer('cloud_unreachable');
      const broken = new ReadableStream({
        start(controller) {
          controller.error(new TypeError('The connection was reset.'));
        },
      });
      return new Response(broken, { status: answer.status, headers: answer.headers });
    });
    const unhandled: unknown[] = [];
    const heard = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', heard);
    onTestFinished(() => {
      process.off('unhandledRejection', heard);
    });

    const failure = failureOf(
      await settled(clients.account(ACCOUNT).api.me.notifications.list(COUNT_ONLY)),
    );
    await drained();

    expect({ failure, unhandled }).toEqual({
      failure: publicApiTransportFailure('network'),
      unhandled: [],
    });
  });

  test('signed-out reaches the page as the Cloud’s refusal of a session does on the web', async () => {
    const { endpoint, clients } = desktop();
    endpoint.answerCloud('me.notifications.list', () => endpoint.stateAnswer('signed_out'));
    const refusedSession = publicApiErrorEnvelope('UNAUTHORIZED', 'Sign in again.');
    const web = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: CLOUD_SERVER,
      fetch: async () =>
        new Response(refusedSession.body, {
          status: refusedSession.status,
          headers: refusedSession.headers,
        }),
    });

    const onTheDesktop = failureOf(
      await settled(clients.account(ACCOUNT).api.me.notifications.list(COUNT_ONLY)),
    );
    const onTheWeb = failureOf(await settled(web.me.notifications.list(COUNT_ONLY)));

    expect(onTheDesktop).toEqual(onTheWeb);
    expect(onTheDesktop).toMatchObject({ kind: 'unauthorized', source: 'api' });
  });
});

describe('who is signed in', () => {
  test('comes from the endpoint’s account read and answers the account’s reference only', async () => {
    const { endpoint, clients } = desktop();
    endpoint.answerLocal('account.get', () => ({
      kind: 'signed_in',
      cloudOrigin: CLOUD_SERVER,
      accountId: ACCOUNT.accountId,
      email: 'ada@example.com',
      saved: false,
    }));

    await expect(clients.session.read(new AbortController().signal)).resolves.toEqual({
      status: 'signed-in',
      account: ACCOUNT,
    });
    expect(endpoint.requests.map(sentTo)).toEqual([
      {
        origin: endpoint.address?.origin,
        path: '/v1/local/account',
        capability: endpoint.address?.capability,
        account: null,
        credentials: 'omit',
      },
    ]);
  });

  test('an unfamiliar account state leaves the session unresolved', async () => {
    const { endpoint, clients } = desktop();
    endpoint.answerLocal('account.get', () => Response.json({ kind: 'switching' }));
    await expect(clients.session.read(new AbortController().signal)).rejects.toThrow(
      'Unrecognized account state',
    );
  });

  test('answers signed out when the account read says nobody is signed in', async () => {
    const { endpoint, clients } = desktop();
    endpoint.answerLocal('account.get', () => ({
      kind: 'signed_out',
      cloudOrigin: CLOUD_SERVER,
    }));

    await expect(clients.session.read(new AbortController().signal)).resolves.toEqual({
      status: 'signed-out',
    });
  });

  test('is a failed read, never signed out, when the account read fails', async () => {
    const { endpoint, clients } = desktop();
    endpoint.answerLocal('account.get', () => endpoint.stateAnswer('cloud_unreachable'));

    const outcome = await settled(clients.session.read(new AbortController().signal));

    expect(failureOf(outcome)).toEqual(publicApiTransportFailure('network'));
  });
});

describe('the event stream', () => {
  test('opens when the endpoint serves, offering the endpoint’s capability', async () => {
    const { endpoint, clients } = desktop();
    endpoint.holdNoneYet();
    clients.signals.subscribe(() => {});
    await drained();
    expect(endpoint.connections).toEqual([]);

    const served = endpoint.serve();
    await drained();

    expect(recorded(endpoint)).toEqual([
      {
        url: `${served.origin.replace('https:', 'wss:')}${LOCAL_ENDPOINT_EVENTS_PATH}`,
        protocols: localEndpointSubprotocols(served.capability),
        state: 'open',
      },
    ]);
  });

  test('the first open tells the page to read again after a change between its read and the open', async () => {
    const { endpoint, clients } = desktop();
    endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
    await expect(clients.thisComputer.api.brains.list({})).resolves.toEqual({
      items: [],
      nextCursor: null,
    });

    const fired: ReadAgainSignal[] = [];
    clients.signals.subscribe((signal) => fired.push(signal));
    expect(endpoint.connections.map(({ state }) => state)).toEqual(['connecting']);
    endpoint.answerLocal('brains.list', () => ({ items: [LISTED_BRAIN], nextCursor: null }));
    endpoint.sendEvent('brains');
    await drained();

    expect(endpoint.connections.map(({ state }) => state)).toEqual(['open']);
    expect(fired).toEqual(['resync']);
    await expect(clients.thisComputer.api.brains.list({})).resolves.toEqual({
      items: [LISTED_BRAIN],
      nextCursor: null,
    });
  });

  test('an account, brains or settings message fires that signal, and a message of another type fires nothing', async () => {
    const { endpoint, clients } = desktop();
    const fired: ReadAgainSignal[] = [];
    clients.signals.subscribe((signal) => fired.push(signal));
    await drained();

    for (const type of ['account', 'brains', 'settings', 'brain-renamed']) endpoint.sendEvent(type);
    await drained();

    expect(fired).toEqual(['resync', 'account', 'brains', 'settings']);
  });

  test('a message it cannot read is ignored, and the stream keeps firing later signals', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const { endpoint, clients } = desktop();
    const fired: ReadAgainSignal[] = [];
    clients.signals.subscribe((signal) => fired.push(signal));
    await drained();

    endpoint.sendEvent('');
    endpoint.sendEvent('brains');
    await drained();

    expect(fired).toEqual(['resync', 'brains']);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('one stream serves every subscriber', async () => {
    const { endpoint, clients } = desktop();
    const first: ReadAgainSignal[] = [];
    const second: ReadAgainSignal[] = [];
    clients.signals.subscribe((signal) => first.push(signal));
    clients.signals.subscribe((signal) => second.push(signal));
    await drained();

    endpoint.sendEvent('brains');
    await drained();

    expect([first, second, endpoint.connections.length]).toEqual([
      ['resync', 'brains'],
      ['resync', 'brains'],
      1,
    ]);
  });

  test('after a drop it reconnects on core’s schedule, reads the capability again on each connect, and fires resync on each successful open', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { endpoint, clients } = desktop();
    const fired: ReadAgainSignal[] = [];
    clients.signals.subscribe((signal) => fired.push(signal));
    await drained();

    endpoint.dropEvents();
    await drained();
    vi.advanceTimersByTime(Math.ceil(subscriptionRetryDelayMs(0, 0)) - 1);
    expect(endpoint.connections).toHaveLength(1);
    vi.advanceTimersByTime(Math.ceil(subscriptionRetryDelayMs(0, 1)));
    expect(endpoint.connections).toHaveLength(2);
    const restarted = endpoint.serve();
    await drained();
    expect(endpoint.connections[1]?.state).toBe('refused');

    vi.advanceTimersByTime(Math.ceil(subscriptionRetryDelayMs(1, 0)) - 1);
    expect(endpoint.connections).toHaveLength(2);
    vi.advanceTimersByTime(Math.ceil(subscriptionRetryDelayMs(1, 1)));
    await drained();

    expect({ connected: recorded(endpoint).at(-1), fired }).toEqual({
      connected: {
        url: `${restarted.origin.replace('https:', 'wss:')}${LOCAL_ENDPOINT_EVENTS_PATH}`,
        protocols: localEndpointSubprotocols(restarted.capability),
        state: 'open',
      },
      fired: ['resync', 'resync'],
    });
  });
});

describe('this computer’s clients', () => {
  test('are present, and a read through them reaches the endpoint', async () => {
    const { endpoint, clients } = desktop();
    endpoint.answerLocal('brains.list', () => ({ items: [LISTED_BRAIN], nextCursor: null }));

    await expect(clients.thisComputer.api.brains.list({})).resolves.toEqual({
      items: [LISTED_BRAIN],
      nextCursor: null,
    });
    expect(sentTo(endpoint.requests.at(-1))).toMatchObject({
      origin: endpoint.address?.origin,
      path: '/v1/local/brains',
      capability: endpoint.address?.capability,
    });
  });
});

test('device clients read brains without constructing a session or account client', async () => {
  const endpoint = createLocalEndpointStandIn();
  endpoint.answerLocal('brains.list', () => ({ items: [LISTED_BRAIN], nextCursor: null }));
  const local = createDesktopClients({ cloudServer: null, ...endpoint.inputs });
  expect(local.kind).toBe('device');
  expect('account' in local || 'session' in local || 'cloudBrain' in local).toBe(false);
  expect(await local.thisComputer.api.brains.list({})).toMatchObject({ items: [LISTED_BRAIN] });
  expect(endpoint.requests).toHaveLength(1);
});
test('a configured desktop rejects another server before forwarding the request', () => {
  const { clients, endpoint } = desktop();
  const other = { ...ACCOUNT, server: 'https://other.example' as CloudServer };
  expect(() => clients.account(other)).toThrow();
  expect(() => clients.cloudBrain({ ...BRAIN, account: other })).toThrow();
  expect(endpoint.requests).toEqual([]);
});
