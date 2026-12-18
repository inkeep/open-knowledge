import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { BrainServer } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { commentsAvailable, setCommentsAvailable } from '../comments/provider';
import { fetchApiConfig } from './api-config';
import { isAppUpdateRequired, resetAppUpdateRequiredForTests } from './app-update-required';
import {
  getBrowserBrainId,
  getBrowserBrainPrincipal,
  setBrowserBrainId,
} from './brain-capabilities';
import {
  accountAnswerFor,
  brainAnswerFor,
  brainPrincipalFor,
} from './brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from './brain-scope';
import { createDesktopClients } from './data/clients/desktop-clients';
import { installClients } from './data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from './data/clients/local-endpoint-stand-in.test-helper';
import { warnUnreadablePublicApiResponse } from './public-api-failure';
import { recheckReleaseFloorAfterUnreadableAnswer } from './release-floor-recheck';
import { setBrainRuntime } from './runtime-profile';
import { useCollabUrl } from './use-collab-url';

vi.mock('./api-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api-config')>();
  return { ...actual, fetchApiConfig: vi.fn(actual.fetchApiConfig) };
});

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const CLOUD_SERVER = issued(parseCloudServer('https://cloud.example'));
const CLOUD_BRAIN_ID = issued(parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4'));
const CLOUD_COLLAB_URL = `wss://cloud.example/brains/${CLOUD_BRAIN_ID}/collab`;
const LOCAL_SERVER = 'http://127.0.0.1:65322';
const LOCAL_COLLAB_URL = 'ws://127.0.0.1:65322/collab';
const OTHER_LOCAL_SERVER = 'http://127.0.0.1:65323';
const principal = brainPrincipalFor('editor', 'account-a');
const brainRead = brainAnswerFor(CLOUD_BRAIN_ID, principal);

function answerAccount(endpoint: LocalEndpointStandIn): void {
  endpoint.answerCloud('me.get', () => accountAnswerFor(principal));
}

function brainServer(serves: Partial<BrainServer['serves']> = {}): BrainServer {
  return {
    serverInstanceId: 'server-instance',
    runtimeVersion: '0.0.0-unknown',
    protocolVersion: 1,
    serves: {
      history: false,
      comments: false,
      search: false,
      uploads: false,
      trash: false,
      deleteUndo: false,
      linkGraph: false,
      agentThreads: false,
      skillMoves: false,
      ...serves,
    },
    uploadLimits: null,
    trashRetentionDays: null,
    collaborationKeepAlive: null,
    editorOpenByteLimit: null,
  };
}

beforeAll(async () => {
  await import('@inkeep/openknowledge-core/public-api');
});

type LocalServerAnswer = (url: URL) => Response | Promise<Response>;

interface DesktopWindow {
  readonly endpoint: LocalEndpointStandIn;
  readonly localRequests: URL[];
  answerLocalServer(answer: LocalServerAnswer): void;
}

function desktopWindow(appVersion?: string): DesktopWindow {
  Object.defineProperty(window, 'okDesktop', {
    value: {
      ...(appVersion === undefined ? {} : { appVersion }),
      config: {},
      shellWindow: {},
    },
    configurable: true,
  });
  const endpoint = createLocalEndpointStandIn();
  const localRequests: URL[] = [];
  let localAnswer: LocalServerAnswer = () => new Response(null, { status: 404 });
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      fetch: async (url, init) => {
        const target = new URL(url);
        if (target.protocol !== 'http:') return endpoint.inputs.fetch(url, init);
        localRequests.push(target);
        return localAnswer(target);
      },
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
  return {
    endpoint,
    localRequests,
    answerLocalServer(answer) {
      localAnswer = answer;
    },
  };
}

function showCloudBrain(): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: CLOUD_SERVER, accountId: 'account-a' },
      workspaceId: 'workspace',
      brainId: CLOUD_BRAIN_ID,
    },
    name: 'Cloud brain',
  });
}

function showLocalBrain(server: string, brainId: string): void {
  enterListedBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(brainId)) },
    server,
    name: 'testing',
    folder: '/tmp/testing',
  });
}

afterEach(() => {
  cleanup();
  Object.defineProperty(window, 'okDesktop', { value: undefined, configurable: true });
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(fetchApiConfig).mockClear();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  setBrainRuntime(false);
  resetAppUpdateRequiredForTests();
});

test('Desktop cloud does not expose a pool URL until authenticated principal binding completes', async () => {
  const { endpoint } = desktopWindow();
  showCloudBrain();
  const answer = Promise.withResolvers<typeof brainRead>();
  endpoint.answerCloud('brains.server.get', () => brainServer());
  answerAccount(endpoint);
  endpoint.answerCloud('brains.get', () => answer.promise);
  const { result } = renderHook(useCollabUrl);
  expect(result.current.collabUrl).toBeNull();
  await waitFor(() =>
    expect(
      endpoint.requests
        .map(({ url }) => url.pathname)
        .filter((path) => path === `/v1/brains/${CLOUD_BRAIN_ID}`),
    ).toEqual([`/v1/brains/${CLOUD_BRAIN_ID}`]),
  );
  expect(result.current.collabUrl).toBeNull();
  await act(async () => answer.resolve(brainRead));
  await waitFor(() => expect(result.current.collabUrl).toBe(CLOUD_COLLAB_URL));
  expect(getBrowserBrainPrincipal()?.id).toBe('account-a');
});

test('Desktop cloud principal failure holds collaboration closed and coming online binds the account', async () => {
  const { endpoint } = desktopWindow();
  showCloudBrain();
  let offline = true;
  endpoint.answerCloud('brains.server.get', () => brainServer());
  answerAccount(endpoint);
  endpoint.answerCloud('brains.get', () => {
    if (offline) throw new TypeError('offline');
    return brainRead;
  });
  const { result } = renderHook(useCollabUrl);
  await waitFor(() => expect(result.current.lastError).toEqual({ kind: 'error', code: 'network' }));
  expect(result.current.collabUrl).toBeNull();
  expect(getBrowserBrainPrincipal()).toBeNull();
  offline = false;
  act(() => window.dispatchEvent(new Event('online')));
  await waitFor(() => expect(result.current.collabUrl).toBe(CLOUD_COLLAB_URL));
  expect(getBrowserBrainPrincipal()?.id).toBe('account-a');
});

test('Desktop cloud rejected as signed out reconnects as soon as the brain is signed back in', async () => {
  const { endpoint } = desktopWindow();
  showCloudBrain();
  let signedIn = false;
  endpoint.answerCloud('brains.server.get', () =>
    signedIn ? brainServer() : new Response(null, { status: 401 }),
  );
  answerAccount(endpoint);
  endpoint.answerCloud('brains.get', () => brainRead);
  const { result } = renderHook(useCollabUrl);
  await waitFor(() => expect(result.current.lastError).toEqual({ kind: 'error', code: 401 }));
  expect(result.current.collabUrl).toBeNull();
  await expect.poll(() => endpoint.connections.map(({ state }) => state)).toContain('open');

  signedIn = true;
  act(() => endpoint.sendEvent('brains'));
  expect(result.current.lastError).toEqual({ kind: 'error', code: 401 });

  act(() => endpoint.sendEvent('account'));
  await waitFor(() => expect(result.current.collabUrl).toBe(CLOUD_COLLAB_URL), { timeout: 1000 });
});

test("Desktop local exposes the shown brain's collaboration address immediately and reads no configuration", () => {
  const { answerLocalServer } = desktopWindow();
  answerLocalServer(() => Response.json(brainServer()));
  const configReads = vi.fn(async () => Response.json({}));
  vi.stubGlobal('fetch', configReads);
  showLocalBrain(LOCAL_SERVER, '75e978c7-33c9-4ec9-836d-4f890f4c12dd');
  const { result } = renderHook(useCollabUrl);
  expect(result.current.collabUrl).toBe(LOCAL_COLLAB_URL);
  expect(configReads).not.toHaveBeenCalled();
  expect(fetchApiConfig).not.toHaveBeenCalled();
});

test('Desktop local SQLite brain turns on the comments its own server reports', async () => {
  const { answerLocalServer, localRequests } = desktopWindow();
  answerLocalServer(() => Response.json(brainServer({ comments: true })));
  showLocalBrain(LOCAL_SERVER, '75e978c7-33c9-4ec9-836d-4f890f4c12dd');
  setBrainRuntime(true);
  const { result } = renderHook(useCollabUrl);
  expect(result.current.collabUrl).toBe(LOCAL_COLLAB_URL);
  await waitFor(() => expect(commentsAvailable()).toBe(true));
  expect(localRequests.map((url) => url.origin)).toContain(LOCAL_SERVER);
  expect(getBrowserBrainId()).toBeNull();
});

test('Desktop local SQLite brain keeps comments off and says why when its server gives no answer', async () => {
  const { answerLocalServer } = desktopWindow();
  answerLocalServer(() => new Response('', { status: 503 }));
  showLocalBrain(LOCAL_SERVER, '75e978c7-33c9-4ec9-836d-4f890f4c12dd');
  setBrainRuntime(true);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { result } = renderHook(useCollabUrl);
  expect(result.current.collabUrl).toBe(LOCAL_COLLAB_URL);
  await waitFor(() =>
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[collab-url]'), expect.anything()),
  );
  expect(commentsAvailable()).toBe(false);
});

test('Desktop local window switching to another SQLite brain starts from no comments until that server answers', async () => {
  const { answerLocalServer } = desktopWindow();
  const second = Promise.withResolvers<Response>();
  answerLocalServer((url) =>
    url.origin === OTHER_LOCAL_SERVER
      ? second.promise
      : Response.json(brainServer({ comments: true })),
  );
  showLocalBrain(LOCAL_SERVER, '75e978c7-33c9-4ec9-836d-4f890f4c12dd');
  setBrainRuntime(true);
  renderHook(useCollabUrl);
  await waitFor(() => expect(commentsAvailable()).toBe(true));
  act(() => {
    switchBrainScope({ brainPath: null });
    showLocalBrain(OTHER_LOCAL_SERVER, '3f2504e0-4f89-41d3-9a0c-0305e82c3301');
  });
  expect(commentsAvailable()).toBe(false);
  second.resolve(Response.json(brainServer({ comments: true })));
  await waitFor(() => expect(commentsAvailable()).toBe(true));
});

test('Desktop cloud below its cloud release floor requires the update and still acquires its live URL for its read-only pages', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const { endpoint } = desktopWindow('0.84.1-cloud.1861');
  showCloudBrain();
  let reads = 0;
  endpoint.answerCloud('brains.server.get', () => {
    reads += 1;
    if (reads > 1) return brainServer();
    const refusal = publicApiErrorEnvelope('SERVICE_UNAVAILABLE', 'Unavailable');
    return new Response(refusal.body, { status: refusal.status, headers: refusal.headers });
  });
  answerAccount(endpoint);
  endpoint.answerCloud('brains.get', () => brainRead);
  endpoint.answerLocal('cloudRelease.get', () => ({
    kind: 'outdated',
    appVersion: '0.84.1-cloud.1861',
    minAppVersion: '0.85.0',
  }));
  const fetchConfig = vi.mocked(fetchApiConfig);
  const { result } = renderHook(useCollabUrl);
  await vi.waitFor(() => expect(isAppUpdateRequired()).toBe(true));
  await vi.waitFor(() => expect(result.current.lastError).toEqual({ kind: 'error', code: 503 }));
  expect(fetchConfig).toHaveBeenCalledOnce();
  expect(result.current.collabUrl).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  expect(fetchConfig).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(result.current.collabUrl).toBe(CLOUD_COLLAB_URL));
});

test('Desktop checks its release floor once at a time when a brain access answer is unreadable, and not for other unreadable answers', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { endpoint } = desktopWindow('1.0.0-beta.10');
  const answered = Promise.withResolvers<void>();
  let floorReads = 0;
  endpoint.answerLocal('cloudRelease.get', async () => {
    floorReads += 1;
    await answered.promise;
    return { kind: 'outdated', appVersion: '1.0.0-beta.10', minAppVersion: '1.0.0-beta.11' };
  });
  warnUnreadablePublicApiResponse('document-versions', 'brains.documents.versions', null, []);
  expect(floorReads).toBe(0);
  const first = recheckReleaseFloorAfterUnreadableAnswer();
  const second = recheckReleaseFloorAfterUnreadableAnswer();
  answered.resolve();
  await Promise.all([first, second]);
  expect(isAppUpdateRequired()).toBe(true);
  expect(floorReads).toBe(1);
});
