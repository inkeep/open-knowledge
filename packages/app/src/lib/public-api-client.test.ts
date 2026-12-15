import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { LAUNCHER_SHELL_META_CONTENT } from '@inkeep/openknowledge-core/launcher-shell';
import { LOCAL_ENDPOINT_CAPABILITY_HEADER } from '@inkeep/openknowledge-core/local-api';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import {
  brainCapabilities,
  classifyPublicApiError,
  isAccountDeactivatedRefusal,
  isPublicApiScopeEnded,
  publicApiCallMayHaveApplied,
} from '@inkeep/openknowledge-core/public-api';
import { ACCOUNT_SETTINGS, createSettingsService } from '@inkeep/openknowledge-core/settings';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { memorySettingsStore } from '../../../server/src/public-api/settings-store-contract.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import {
  brainScopeFromPath,
  enterBrain,
  initializeBrainScope,
  switchBrainScope,
} from './brain-scope';
import { installClientFetchWrapper } from './client-fetch';
import type { CloudBrainRef, DeviceBrainRef } from './data/clients/clients';
import { createDesktopClients, type LocalEndpointFetch } from './data/clients/desktop-clients';
import { clients, installClients } from './data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type StandInRequest,
} from './data/clients/local-endpoint-stand-in.test-helper';
import { bindPageAccount, resetPageAccountForTests } from './page-account';
import {
  connectBrainPublicApi,
  connectPublicApi,
  connectPublicApiOutcome,
  subscribeAccountDeactivatedAnswers,
  takeBrainRequestScope,
} from './public-api-client';

const ORIGIN = 'https://cloud.example';
const BRAIN_ID = 'abcdef01-2345-4234-8234-123456789012';
const OTHER_BRAIN_ID = 'fedcba98-7654-4321-8765-0123456789ab';
const ME = {
  userId: 'user-1',
  email: 'a@example.com',
  name: 'A',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: null,
} as const;
const SETTINGS = await createSettingsService({
  settings: ACCOUNT_SETTINGS,
  store: memorySettingsStore({ 'appearance.theme': 'dark' }),
}).read({ canChange: true });
const EMPTY_FILES = { items: [], nextCursor: null, folderRevision: null };

const CLOUD_SERVER = parseCloudServer(ORIGIN) ?? expect.unreachable('the Cloud server parses');
const CLOUD_BRAIN: CloudBrainRef = {
  host: 'cloud',
  account: { server: CLOUD_SERVER, accountId: 'account-a' },
  workspaceId: 'wsp_atlas',
  brainId: parseCloudBrainId(BRAIN_ID) ?? expect.unreachable('the brain id parses'),
};
const LOCAL_BRAIN: DeviceBrainRef = {
  host: 'device',
  brainId:
    parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
    expect.unreachable('the brain id parses'),
};

const g = globalThis as { window?: unknown };
let sent: Array<{ url: string; authorization: string | null; credentials?: RequestCredentials }>;

const DESKTOP_LOCATION = { origin: 'file://', protocol: 'file:', pathname: '/index.html' };

function desktopClients(fetch?: LocalEndpointFetch) {
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      ...(fetch === undefined ? {} : { fetch }),
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  return endpoint;
}

function desktopPage(fetch?: LocalEndpointFetch) {
  g.window = { location: DESKTOP_LOCATION, okDesktop: {} };
  return desktopClients(fetch);
}

function showCloudBrain(brain: CloudBrainRef = CLOUD_BRAIN) {
  enterBrain({ brain, name: 'Atlas' });
}

function showLocalBrain(server: string) {
  enterListedBrain({ brain: LOCAL_BRAIN, server, name: 'Field notes', folder: '/notes' });
}

function reachedEndpoint(request: StandInRequest) {
  return {
    path: request.url.pathname,
    capability: request.headers.get(LOCAL_ENDPOINT_CAPABILITY_HEADER),
    account: request.headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId),
    credentials: request.credentials,
  };
}

beforeEach(() => {
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string, init: RequestInit = {}) => {
      sent.push({
        url: String(url),
        authorization: new Headers(init.headers).get('authorization'),
        credentials: init.credentials,
      });
      const path = new URL(String(url)).pathname;
      if (path === '/v1/me/settings') return Response.json(SETTINGS);
      if (path === '/v1/brains/local/files') return Response.json(EMPTY_FILES);
      return Response.json(ME);
    }),
  );
});

afterEach(() => {
  delete g.window;
  switchBrainScope({ brainPath: null });
  resetPageAccountForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('write deadlines for shared brain operations', () => {
  const noResponse = () => new Promise<Response>(() => {});

  async function expectTimeout(call: Promise<unknown>, deadline: number) {
    const rejected = vi.fn();
    const result = call.catch(rejected);
    await vi.advanceTimersByTimeAsync(deadline - 1);
    expect(rejected).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ name: 'TimeoutError' }));
    await result;
  }

  test('Desktop keeps the local deadline while account calls still reach Cloud', async () => {
    desktopPage(noResponse);
    showLocalBrain('http://127.0.0.1:3210');
    bindPageAccount('account-a');
    const local = clients().thisComputer?.brain(LOCAL_BRAIN) ?? expect.unreachable();
    const settings = (await connectBrainPublicApi({ validation: 'full' })) ?? expect.unreachable();
    const account = (await connectPublicApi({ validation: 'full' })) ?? expect.unreachable();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const brainId = LOCAL_BRAIN.brainId;
    await expectTimeout(local.api.me.brains.markOpened({ brainId }), 30_000);
    await expectTimeout(local.closingPage.brains.update({ brainId, name: 'Notes' }), 30_000);
    await expectTimeout(settings.brains.update({ brainId, name: 'Notes' }), 30_000);
    await expectTimeout(account.me.brains.markOpened({ brainId }), 35_000);
  });

  test('local browser calls use the local deadline', async () => {
    g.window = { location: { origin: ORIGIN, protocol: 'https:', pathname: '/' } };
    vi.stubGlobal('fetch', noResponse);
    const account = (await connectPublicApi({ validation: 'full' })) ?? expect.unreachable();
    const brain = (await connectBrainPublicApi({ validation: 'full' })) ?? expect.unreachable();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await expectTimeout(account.me.brains.markOpened({ brainId: BRAIN_ID }), 30_000);
    await expectTimeout(brain.brains.update({ brainId: BRAIN_ID, name: 'Notes' }), 30_000);
  });

  test('the Cloud welcome page keeps the Cloud deadline', async () => {
    g.window = {
      location: { origin: ORIGIN, protocol: 'https:', pathname: '/welcome' },
      document: { querySelector: () => ({ getAttribute: () => LAUNCHER_SHELL_META_CONTENT }) },
    };
    vi.stubGlobal('fetch', noResponse);
    const account = (await connectPublicApi({ validation: 'full' })) ?? expect.unreachable();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await expectTimeout(account.me.brains.markOpened({ brainId: BRAIN_ID }), 35_000);
  });
});

describe('connectPublicApi on Desktop', () => {
  test("sends a Cloud brain window's account calls through the local endpoint, naming the brain's account and carrying no credentials", async () => {
    const endpoint = desktopPage();
    endpoint.answerCloud('me.get', () => ME);
    showCloudBrain();

    const api = await connectPublicApi({ validation: 'full' });
    await expect(api?.me.get()).resolves.toEqual(ME);

    expect(endpoint.requests.map(reachedEndpoint)).toEqual([
      {
        path: '/v1/me',
        capability: endpoint.address?.capability,
        account: 'account-a',
        credentials: 'omit',
      },
    ]);
    expect(sent).toEqual([]);
  });

  test.each([
    ['shows no brain', () => undefined],
    ['shows a local brain', () => showLocalBrain('http://127.0.0.1:3210')],
  ])(
    'offers no client and says the credential is missing when a window that %s knows no account',
    async (_label, show) => {
      const endpoint = desktopPage();
      show();

      await expect(connectPublicApi({ validation: 'full' })).resolves.toBeUndefined();
      await expect(connectPublicApiOutcome({ validation: 'full' })).resolves.toEqual({
        missing: 'credential',
      });
      expect(endpoint.requests).toEqual([]);
      expect(sent).toEqual([]);
    },
  );

  test('says the origin cannot reach the API in a window that is not http and not a cloud brain', async () => {
    g.window = { location: { origin: 'file://', protocol: 'file:', pathname: '/index.html' } };

    await expect(connectPublicApiOutcome({ validation: 'full' })).resolves.toEqual({
      missing: 'origin',
    });
  });

  test("sends a local brain window's account calls for the page's account through the local endpoint, not to the brain's server", async () => {
    const endpoint = desktopPage();
    endpoint.answerCloud('me.get', () => ME);
    showLocalBrain('http://127.0.0.1:3210');
    bindPageAccount('account-a');

    const api = await connectPublicApi({ validation: 'full' });
    await expect(api?.me.get()).resolves.toEqual(ME);

    expect(endpoint.requests.map(reachedEndpoint)).toEqual([
      {
        path: '/v1/me',
        capability: endpoint.address?.capability,
        account: 'account-a',
        credentials: 'omit',
      },
    ]);
    expect(sent).toEqual([]);
  });
});

describe('connectPublicApi in a browser', () => {
  test('calls /v1 at the page origin with the session cookie of a cloud brain tab', async () => {
    g.window = {
      location: { origin: ORIGIN, protocol: 'https:', pathname: `/projects/${BRAIN_ID}/` },
    };

    const api = await connectPublicApi({ validation: 'full' });
    await expect(api?.me.settings.get()).resolves.toEqual(SETTINGS);

    expect(sent).toEqual([
      { url: `${ORIGIN}/v1/me/settings`, authorization: null, credentials: 'same-origin' },
    ]);
  });

  test('uses the same-origin API in a local browser tab', async () => {
    g.window = {
      location: {
        origin: 'http://localhost:5173',
        protocol: 'http:',
        pathname: '/',
      },
    };

    const api = await connectPublicApi({ validation: 'full' });
    await expect(
      api?.brains.files.list({ params: { brainId: 'local' }, query: {} }),
    ).resolves.toMatchObject({
      status: 200,
      body: EMPTY_FILES,
    });

    expect(sent).toEqual([
      {
        url: 'http://localhost:5173/v1/brains/local/files',
        authorization: null,
        credentials: 'same-origin',
      },
    ]);
  });

  test('offers no client without a window', async () => {
    await expect(connectPublicApi({ validation: 'full' })).resolves.toBeUndefined();
  });

  test('applies a cache mode to every call, with or without the client fetch wrapper', async () => {
    const wire: RequestInit[] = [];
    const reply = vi.fn(async (_url: URL | string, init: RequestInit = {}) => {
      wire.push(init);
      return Response.json(ME);
    });
    vi.stubGlobal('fetch', reply);
    g.window = {
      location: { origin: ORIGIN, protocol: 'https:', pathname: `/projects/${BRAIN_ID}/` },
    };
    const plain = await connectPublicApi({ validation: 'full', cache: 'no-store' });
    await plain?.me.get();
    g.window = {
      Event: globalThis.Event,
      dispatchEvent: vi.fn(() => true),
      location: { origin: ORIGIN, protocol: 'https:', pathname: `/projects/${BRAIN_ID}/` },
      fetch: reply,
    };
    installClientFetchWrapper();
    const wrapped = await connectPublicApi({ validation: 'full', cache: 'no-store' });
    await wrapped?.me.get();
    const uncached = await connectPublicApi({ validation: 'full' });
    await uncached?.me.get();

    expect(wire.map((init) => init.cache)).toEqual(['no-store', 'no-store', undefined]);
    expect(new Headers(wire[1]?.headers).get('openknowledge-connection-type')).toBe('browser');
  });
});

describe('a control plane that refuses the account as deleted', () => {
  test('tells every listener about each refused account or brain call and leaves the refusal to its caller, while a plain refusal tells no one', async () => {
    g.window = {
      location: { origin: ORIGIN, protocol: 'https:', pathname: `/projects/${BRAIN_ID}/` },
    };
    initializeBrainScope(brainScopeFromPath(`/projects/${BRAIN_ID}/`));
    let deleted = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        deleted
          ? Response.json(
              {
                defined: false,
                code: 'FORBIDDEN',
                message: 'Forbidden',
                data: { reason: 'account-deactivated' },
              },
              { status: 403, headers: { 'openknowledge-auth-error': 'account-deactivated' } },
            )
          : Response.json(
              { defined: false, code: 'FORBIDDEN', message: 'Forbidden' },
              { status: 403 },
            ),
      ),
    );
    const first = vi.fn();
    const second = vi.fn();
    onTestFinished(subscribeAccountDeactivatedAnswers(first));
    onTestFinished(subscribeAccountDeactivatedAnswers(second));
    const account = await connectPublicApi({ validation: 'full' });
    const brain = await connectBrainPublicApi({ validation: 'full' });

    const accountRefusal = await account?.me.settings.get().catch((error: unknown) => error);
    const brainRefusal = await brain?.brains.files
      .list({ params: { brainId: BRAIN_ID }, query: {} })
      .catch((error: unknown) => error);
    expect(isAccountDeactivatedRefusal(accountRefusal)).toBe(true);
    expect(isAccountDeactivatedRefusal(brainRefusal)).toBe(true);
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(2);

    deleted = false;
    const plain = await account?.me.settings.get().catch((error: unknown) => error);
    expect(classifyPublicApiError(plain)).toMatchObject({ kind: 'forbidden' });
    expect(isAccountDeactivatedRefusal(plain)).toBe(false);
    expect(first).toHaveBeenCalledTimes(2);
  });
});

describe('connectBrainPublicApi', () => {
  test('a brain ownership check at dispatch blocks content after asynchronous request preparation', async () => {
    const endpoint = desktopPage();
    showCloudBrain();
    let ownsBrain = true;
    const api = await connectBrainPublicApi({
      validation: 'full',
      beforeSend: () => {
        if (!ownsBrain) throw new Error('Recovery project changed');
      },
    });
    if (!api) throw new Error('Expected project client');
    const saving = api.brains.documents.create({
      brainId: BRAIN_ID,
      path: 'recovered.md',
      content: 'private recovery source',
    });
    ownsBrain = false;
    const error = await saving.catch((error: unknown) => error);
    expect(error).toMatchObject({ message: 'Recovery project changed' });
    const failure = classifyPublicApiError(error);
    expect(failure).toMatchObject({ source: 'client', kind: 'internal' });
    expect(publicApiCallMayHaveApplied(failure)).toBe(false);
    expect(endpoint.requests).toEqual([]);
    expect(sent).toEqual([]);
  });

  test('pins the brain it connects for before the asynchronous client import can observe another brain', async () => {
    const endpoint = desktopPage();
    endpoint.answerCloud('brains.files.list', () => ({
      status: 200,
      headers: {},
      body: EMPTY_FILES,
    }));
    showCloudBrain();
    const opening = connectBrainPublicApi({ validation: 'full' });
    showCloudBrain({
      ...CLOUD_BRAIN,
      account: { server: CLOUD_SERVER, accountId: 'account-b' },
      brainId:
        parseCloudBrainId('fedcba98-7654-4321-8765-0123456789ab') ??
        expect.unreachable('the brain id parses'),
    });
    const api = await opening;
    await api?.brains.files.list({ params: { brainId: BRAIN_ID }, query: {} });
    expect(endpoint.requests.map(reachedEndpoint)).toEqual([
      {
        path: `/v1/brains/${BRAIN_ID}/files`,
        capability: endpoint.address?.capability,
        account: 'account-a',
        credentials: 'omit',
      },
    ]);
  });

  describe('on the Cloud web, when the brain it was connected for is no longer shown', () => {
    beforeEach(() => {
      g.window = { location: { origin: ORIGIN, pathname: `/projects/${BRAIN_ID}/` } };
      initializeBrainScope(brainScopeFromPath(`/projects/${BRAIN_ID}/`));
    });

    function recordSentRequests(answer?: Promise<void>) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: URL | string, init: RequestInit = {}) => {
          init.signal?.throwIfAborted();
          sent.push({ url: String(url), authorization: null, credentials: init.credentials });
          if (answer !== undefined) {
            const signal = init.signal;
            await new Promise<void>((resolve, reject) => {
              signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
              void answer.then(resolve);
            });
          }
          return Response.json(EMPTY_FILES);
        }),
      );
    }

    test('a brain change while the client is still loading sends its request whole to the brain it was started for', async () => {
      recordSentRequests();
      const opening = connectBrainPublicApi({ validation: 'full' });
      switchBrainScope(brainScopeFromPath(`/projects/${OTHER_BRAIN_ID}/`));
      const api = await opening;

      await api?.brains.files.list({ params: { brainId: BRAIN_ID }, query: {} });

      expect(sent.map((request) => request.url)).toEqual([
        `${ORIGIN}/projects/${BRAIN_ID}/v1/brains/${BRAIN_ID}/files`,
      ]);
    });

    test('a request whose caller handed in no scope, in flight at a brain change, completes for the brain it was started for', async () => {
      const answer = Promise.withResolvers<void>();
      recordSentRequests(answer.promise);
      const api = await connectBrainPublicApi({ validation: 'full' });
      const listing = api?.brains.files.list({ params: { brainId: BRAIN_ID }, query: {} });
      await vi.waitFor(() => expect(sent).toHaveLength(1));

      switchBrainScope(brainScopeFromPath(`/projects/${OTHER_BRAIN_ID}/`));
      answer.resolve();

      expect(await listing).toMatchObject({ status: 200, body: { items: [] } });
      expect(sent.map((request) => request.url)).toEqual([
        `${ORIGIN}/projects/${BRAIN_ID}/v1/brains/${BRAIN_ID}/files`,
      ]);
    });

    test('a caller whose own scope has already ended is refused at connect, and nothing is sent', async () => {
      recordSentRequests();
      const scope = takeBrainRequestScope();
      switchBrainScope(brainScopeFromPath(`/projects/${OTHER_BRAIN_ID}/`));

      const error = await connectBrainPublicApi({ validation: 'full', scope }).catch(
        (failure: unknown) => failure,
      );

      expect(sent).toEqual([]);
      expect(isPublicApiScopeEnded(error)).toBe(true);
      expect(publicApiCallMayHaveApplied(classifyPublicApiError(error))).toBe(false);
    });

    test('a request under a handed-in scope that ended after connect is refused before it is sent', async () => {
      recordSentRequests();
      const api = await connectBrainPublicApi({
        validation: 'full',
        scope: takeBrainRequestScope(),
      });
      switchBrainScope(brainScopeFromPath(`/projects/${OTHER_BRAIN_ID}/`));

      const error = await api?.brains.files
        .list({ params: { brainId: BRAIN_ID }, query: {} })
        .catch((failure: unknown) => failure);

      expect(sent).toEqual([]);
      expect(isPublicApiScopeEnded(error)).toBe(true);
      expect(publicApiCallMayHaveApplied(classifyPublicApiError(error))).toBe(false);
    });

    test('a request in flight under a handed-in scope when the brain changes is cut, and classed as stopped with its scope', async () => {
      const answer = Promise.withResolvers<void>();
      recordSentRequests(answer.promise);
      const api = await connectBrainPublicApi({
        validation: 'full',
        scope: takeBrainRequestScope(),
      });
      const listing = api?.brains.files
        .list({ params: { brainId: BRAIN_ID }, query: {} })
        .catch((failure: unknown) => failure);
      await vi.waitFor(() => expect(sent).toHaveLength(1));

      switchBrainScope(brainScopeFromPath(`/projects/${OTHER_BRAIN_ID}/`));
      answer.resolve();
      const error = await listing;

      expect(classifyPublicApiError(error)).toMatchObject({ source: 'transport', kind: 'aborted' });
      expect(publicApiCallMayHaveApplied(classifyPublicApiError(error))).toBe(true);
      expect(isPublicApiScopeEnded(error)).toBe(true);
    });
  });

  test('keeps a browser brain cookie on the brain-scoped /v1 path', async () => {
    g.window = { location: { origin: ORIGIN, pathname: `/projects/${BRAIN_ID}/` } };
    initializeBrainScope(brainScopeFromPath(`/projects/${BRAIN_ID}/`));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL | string, init: RequestInit = {}) => {
        sent.push({
          url: String(url),
          authorization: new Headers(init.headers).get('authorization'),
          credentials: init.credentials,
        });
        return Response.json(EMPTY_FILES);
      }),
    );
    const api = await connectBrainPublicApi({ validation: 'full' });
    await api?.brains.files.list({ params: { brainId: BRAIN_ID }, query: {} });
    expect(sent).toEqual([
      {
        url: `${ORIGIN}/projects/${BRAIN_ID}/v1/brains/${BRAIN_ID}/files`,
        authorization: null,
        credentials: 'same-origin',
      },
    ]);
  });

  test("sends a Desktop Cloud brain's brain calls through the local endpoint, naming the brain's account and carrying no credentials", async () => {
    const endpoint = desktopPage();
    endpoint.answerCloud('brains.files.list', () => ({
      status: 200,
      headers: {},
      body: EMPTY_FILES,
    }));
    showCloudBrain();
    const api = await connectBrainPublicApi({ validation: 'full' });
    await api?.brains.files.list({ params: { brainId: BRAIN_ID }, query: {} });
    expect(endpoint.requests.map(reachedEndpoint)).toEqual([
      {
        path: `/v1/brains/${BRAIN_ID}/files`,
        capability: endpoint.address?.capability,
        account: 'account-a',
        credentials: 'omit',
      },
    ]);
    expect(sent).toEqual([]);
  });

  test('uses the local alias on open-knowledge start without a brain-path prefix', async () => {
    g.window = { location: { origin: 'http://localhost:5173', pathname: '/' } };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL | string, init: RequestInit = {}) => {
        sent.push({
          url: String(url),
          authorization: new Headers(init.headers).get('authorization'),
          credentials: init.credentials,
        });
        return Response.json(EMPTY_FILES);
      }),
    );
    const api = await connectBrainPublicApi({ validation: 'full' });
    await api?.brains.files.list({ params: { brainId: 'local' }, query: {} });
    expect(sent[0]?.url).toContain('/v1/brains/local/files');
  });
});

describe('public API requests through the installed client fetch wrapper', () => {
  const PROTOCOL = 'openknowledge-client-protocol';
  const KIND = 'openknowledge-connection-type';
  const PRINCIPAL = 'openknowledge-expected-principal-id';
  let wire: Array<{ url: string; init: RequestInit }>;

  function wrappedWindow(properties: Record<string, unknown>, reply: () => Response) {
    wire = [];
    g.window = {
      ...properties,
      Event: globalThis.Event,
      dispatchEvent: vi.fn(() => true),
      fetch: vi.fn(async (url: URL | string, init: RequestInit = {}) => {
        wire.push({ url: String(url), init });
        return reply();
      }),
    };
  }

  function bindPrincipal() {
    setBrowserBrainId(BRAIN_ID);
    bindBrowserBrainPrincipal({
      id: 'account-a',
      display_name: 'A',
      display_email: '',
      source: 'synthesized',
      createdAt: '2026-09-21T00:00:00.000Z',
      ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
    });
  }

  function unauthorized(): Response {
    return Response.json(
      { defined: false, code: 'UNAUTHORIZED', message: 'Sign in' },
      { status: 401 },
    );
  }

  afterEach(() => {
    setBrowserBrainId(null);
  });

  test('a cloud brain tab sends brain calls with the brain session semantics of /api', async () => {
    wrappedWindow(
      { location: { origin: ORIGIN, protocol: 'https:', pathname: `/projects/${BRAIN_ID}/` } },
      unauthorized,
    );
    bindPrincipal();
    const onBrainUnauthorized = vi.fn();
    installClientFetchWrapper({ onBrainUnauthorized });

    const api = await connectBrainPublicApi({ validation: 'full' });
    await expect(
      api?.brains.files.list({ params: { brainId: BRAIN_ID }, query: {} }),
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });

    expect(wire.map((request) => request.url)).toEqual([
      `${ORIGIN}/projects/${BRAIN_ID}/v1/brains/${BRAIN_ID}/files`,
    ]);
    const headers = new Headers(wire[0]?.init.headers);
    expect(headers.get(PROTOCOL)).toBeTruthy();
    expect(headers.get(KIND)).toBe('browser');
    expect(headers.get(PRINCIPAL)).toBe('account-a');
    expect(wire[0]?.init.credentials).toBe('same-origin');
    expect(onBrainUnauthorized).toHaveBeenCalledExactlyOnceWith(`/projects/${BRAIN_ID}`);
    expect(sent).toEqual([]);
  });

  test("the account API in the same tab is versioned, names the tab's account, and its session refusal ends the session", async () => {
    wrappedWindow(
      { location: { origin: ORIGIN, protocol: 'https:', pathname: `/projects/${BRAIN_ID}/` } },
      unauthorized,
    );
    bindPrincipal();
    const onBrainUnauthorized = vi.fn();
    installClientFetchWrapper({ onBrainUnauthorized });

    const api = await connectPublicApi({ validation: 'full' });
    await expect(api?.me.get()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect(wire.map((request) => request.url)).toEqual([`${ORIGIN}/v1/me`]);
    const headers = new Headers(wire[0]?.init.headers);
    expect(headers.get(PROTOCOL)).toBeTruthy();
    expect(headers.get(KIND)).toBe('browser');
    expect(headers.get(PRINCIPAL)).toBe('account-a');
    expect(onBrainUnauthorized).toHaveBeenCalledExactlyOnceWith(`/projects/${BRAIN_ID}`);
  });

  test("a Desktop window showing a Cloud brain names the brain's account, sends no cookie, and leaves 401s to Desktop", async () => {
    wrappedWindow({ location: DESKTOP_LOCATION, okDesktop: {} }, unauthorized);
    const endpoint = desktopClients();
    endpoint.answerCloud('brains.settings.get', unauthorized);
    showCloudBrain();
    const onBrainUnauthorized = vi.fn();
    installClientFetchWrapper({ onBrainUnauthorized });

    const api = await connectBrainPublicApi({ validation: 'full' });
    await expect(api?.brains.settings.get({ brainId: BRAIN_ID })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });

    expect(endpoint.requests.map(reachedEndpoint)).toEqual([
      {
        path: `/v1/brains/${BRAIN_ID}/settings`,
        capability: endpoint.address?.capability,
        account: 'account-a',
        credentials: 'omit',
      },
    ]);
    expect(onBrainUnauthorized).not.toHaveBeenCalled();
  });

  test("a Desktop window showing a local brain sends brain calls to the brain's server, naming no account", async () => {
    const server = 'http://127.0.0.1:59534';
    const reached: Array<{ url: string; init: RequestInit }> = [];
    wrappedWindow({ location: DESKTOP_LOCATION, okDesktop: {} }, () => Response.json(EMPTY_FILES));
    desktopClients(async (url, init) => {
      reached.push({ url, init });
      return Response.json(EMPTY_FILES);
    });
    showLocalBrain(server);
    installClientFetchWrapper();

    const api = await connectBrainPublicApi({ validation: 'full' });
    await expect(
      api?.brains.files.list({ params: { brainId: 'local' }, query: {} }),
    ).resolves.toMatchObject({
      status: 200,
      body: EMPTY_FILES,
    });

    expect(reached.map((request) => request.url)).toEqual([
      `${server}/v1/brains/${LOCAL_BRAIN.brainId}/files`,
    ]);
    expect(new Headers(reached[0]?.init.headers).get(PRINCIPAL)).toBeNull();
    expect(sent).toEqual([]);
  });
});
