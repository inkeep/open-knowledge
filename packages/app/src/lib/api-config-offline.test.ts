import { APP_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import {
  CLOUD_AUTH_ERROR,
  CLOUD_REQUEST_HEADER,
  CLOUD_RESPONSE_HEADER,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  type CloudBrainId,
  type CloudServer,
  parseCloudBrainId,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import { type BrainServer, brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { commentsAvailable, commentsServed, setCommentsAvailable } from '@/comments/provider';
import { fetchApiConfig, presentBrainBootstrap } from './api-config';
import {
  getBrowserBrainId,
  getBrowserBrainName,
  getBrowserBrainPrincipal,
  getControlPlane,
  setBrowserBrainId,
  setControlPlaneLinks,
} from './brain-capabilities';
import { accountAnswerFor, brainAnswerFor } from './brain-role-principal.test-helper';
import {
  brainScopeFromPath,
  enterBrain,
  getBrainScope,
  initializeBrainScope,
  switchBrainScope,
} from './brain-scope';
import { keepPageWhenAccountSessionEnds, reportBrainAccountChanged } from './brain-session-ended';
import { getCollaborationLifecycle } from './collaboration-lifecycle';
import { installClients } from './data/clients/installed-clients';
import { createWebClients } from './data/clients/web-clients';
import { endAccountSession } from './data/resource';
import { readOfflineBootstrap } from './offline-bootstrap';
import { offlineRouteEntry } from './offline-routes';
import { bindPageAccount, pageAccountId, resetPageAccountForTests } from './page-account';
import { hasBrainRuntime, setBrainRuntime } from './runtime-profile';

vi.mock('./brain-session-ended', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./brain-session-ended')>()),
  reportBrainAccountChanged: vi.fn(),
}));

const rawBrainId = '12345678-1234-4234-8234-123456789012';
const principal = {
  id: 'account-a',
  displayName: 'A',
  displayEmail: 'a@example.com',
  display_name: 'A',
  display_email: 'a@example.com',
  source: 'synthesized' as const,
  createdAt: '2026-09-21T00:00:00.000Z',
  ...brainCapabilities({ kind: 'role', role: 'owner', workspaceReadOnly: false }),
};
const cloudConfig = {
  projectId: rawBrainId,
  projectName: 'Offline project',
  runtimeProfile: 'store-backed',
  collabUrl: 'wss://cloud.example.com/projects/12345678-1234-4234-8234-123456789012/collab',
  suspendHiddenCollaboration: true,
  commentsProvider: 'sqlite-comments-v1',
};

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}

function browserPage(path = `/projects/${rawBrainId}/`, localStorage = memoryStorage()) {
  const listeners = new Map<string, Set<() => void>>();
  return {
    location: {
      pathname: path,
      origin: 'https://cloud.example.com',
      protocol: 'https:',
      href: `https://cloud.example.com${path}`,
    },
    localStorage,
    sessionStorage: memoryStorage(),
    addEventListener: (type: string, cb: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(cb);
    },
    removeEventListener: (type: string, cb: () => void) => listeners.get(type)?.delete(cb),
    dispatchEvent: (event: { type: string }) => {
      for (const cb of listeners.get(event.type) ?? []) cb();
      return true;
    },
    Event: class {
      constructor(readonly type: string) {}
    },
  };
}

function openPage(page: ReturnType<typeof browserPage>) {
  vi.stubGlobal('window', page);
  vi.stubGlobal('localStorage', page.localStorage);
  initializeBrainScope(brainScopeFromPath(page.location.pathname));
}

interface SentRequest {
  readonly url: string;
  readonly expectedAccount: string | null;
}

function sentRequest(input: unknown, init?: RequestInit): SentRequest {
  const url = String(input instanceof Request ? input.url : input);
  const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
  return { url, expectedAccount: headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId) };
}

const BRAIN_READ_PATH = /^\/v1\/brains\/([^/]+)$/;

function pathOf(url: string): string {
  return new URL(url, 'https://cloud.example.com').pathname;
}

function accountRead(url: string, accountId: string): Response | undefined {
  const person = { ...principal, id: accountId };
  if (pathOf(url) === '/v1/me') return Response.json(accountAnswerFor(person));
  const brainId = BRAIN_READ_PATH.exec(pathOf(url))?.[1];
  return brainId === undefined ? undefined : Response.json(brainAnswerFor(brainId, person));
}

function brainRefusesAnotherAccount(
  request: SentRequest,
  signedInAccount: string,
): Response | undefined {
  if ((request.expectedAccount ?? principal.id) === signedInAccount) return undefined;
  return Response.json(
    { error: CLOUD_AUTH_ERROR.principalMismatch },
    {
      status: 409,
      headers: { [CLOUD_RESPONSE_HEADER.authError]: CLOUD_AUTH_ERROR.principalMismatch },
    },
  );
}

function onlineFetch(accountId: string = principal.id) {
  return vi.fn(async (input: unknown, init?: RequestInit) => {
    const request = sentRequest(input, init);
    return (
      accountRead(request.url, accountId) ??
      brainRefusesAnotherAccount(request, accountId) ??
      Response.json(cloudConfig)
    );
  });
}

const offlineFetch = vi.fn(async () => {
  throw new TypeError('Failed to fetch');
});

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setBrainRuntime(false);
  setCommentsAvailable(false);
  setControlPlaneLinks(null);
  setBrowserBrainId(null);
  getCollaborationLifecycle().setEnabled(false);
  switchBrainScope({ brainPath: null });
});

const pageServer: CloudServer = defined(parseCloudServer('https://cloud.example.com'), 'server');

function installPageClients(): void {
  installClients(
    createWebClients({
      cloudServer: pageServer,
      onSignedIn: () => {},
    }),
  );
}

async function startOnline(page = browserPage(), id = rawBrainId): Promise<void> {
  openPage(page);
  installPageClients();
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: pageServer, accountId: principal.id },
      workspaceId: 'workspace-1',
      brainId: defined(parseCloudBrainId(id), 'brain id'),
    },
    name: 'Offline project',
  });
  globalThis.fetch = onlineFetch() as unknown as typeof fetch;
  expect((await fetchApiConfig()).status).toBe('ok');
}

function startOffline(page = browserPage()): ReturnType<typeof offlineRouteEntry> {
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  setBrainRuntime(false);
  getCollaborationLifecycle().setEnabled(false);
  openPage(page);
  installPageClients();
  globalThis.fetch = offlineFetch as unknown as typeof fetch;
  const brainPath = getBrainScope().brainPath;
  const entry = brainPath === null ? null : offlineRouteEntry(brainPath, pageServer);
  if (entry !== null) enterBrain(entry);
  return entry;
}

describe('starting a cloud brain without a network connection', () => {
  afterEach(() => {
    switchBrainScope({ brainPath: null });
  });

  it('remembers the brain settings and account after an online start', async () => {
    await startOnline();
    const snapshot = readOfflineBootstrap();
    expect(snapshot?.config.projectId).toBe(rawBrainId);
    expect(snapshot?.principal?.id).toBe('account-a');
    const brainPath = getBrainScope().brainPath ?? '';
    expect(offlineRouteEntry(brainPath, pageServer)).toMatchObject({
      brain: {
        account: { accountId: 'account-a' },
        workspaceId: 'workspace-1',
        brainId: rawBrainId,
      },
      name: 'Offline project',
    });
  });

  it('starts from the remembered settings and account when the network is unreachable', async () => {
    const page = browserPage();
    await startOnline(page);
    expect(startOffline(page)).not.toBeNull();

    const result = await fetchApiConfig();
    expect(result).toEqual({
      status: 'ok',
      config: { collabUrl: cloudConfig.collabUrl, previewUrl: null, port: 0, singleFile: false },
    });
    expect(getBrowserBrainPrincipal()?.id).toBe('account-a');
    expect(getBrowserBrainName()).toBe('Offline project');
    expect(hasBrainRuntime()).toBe(true);
    expect(getCollaborationLifecycle().isEnabled).toBe(true);
    expect(getControlPlane().kind).toBe('cloud');
  });

  it('logs the failed read that sent it to the remembered settings', async () => {
    const page = browserPage();
    await startOnline(page);
    expect(startOffline(page)).not.toBeNull();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    expect((await fetchApiConfig()).status).toBe('ok');
    expect(warn.mock.calls).toEqual([[expect.stringContaining('(TypeError: Failed to fetch)')]]);
    expect(warn.mock.calls[0]?.[0]).toContain('starting from the saved configuration');
  });

  it('logs a remembered start it refused apart from having none', async () => {
    const page = browserPage();
    await startOnline(page);
    expect(startOffline(page)).not.toBeNull();
    const boundBefore = pageAccountId();
    onTestFinished(() => {
      resetPageAccountForTests();
      if (boundBefore !== null) bindPageAccount(boundBefore);
    });
    resetPageAccountForTests();
    bindPageAccount('account-b');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 'network' });
    expect(warn.mock.calls).toEqual([[expect.stringContaining('(TypeError: Failed to fetch)')]]);
    expect(warn.mock.calls[0]?.[0]).toContain('saved configuration refused (409)');
  });

  it('still reports the network error for a brain never opened online', async () => {
    openPage(browserPage());
    globalThis.fetch = offlineFetch as unknown as typeof fetch;
    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 'network' });
  });

  it('keeps each brain’s remembered account separate', async () => {
    const storage = memoryStorage();
    await startOnline(browserPage(`/projects/${rawBrainId}/`, storage));
    expect(
      startOffline(browserPage('/projects/b1058f9d-ef68-4ce4-88f1-02eab6d09ae4/', storage)),
    ).toBeNull();
    expect(readOfflineBootstrap()).toBeNull();
  });

  it('an offline start fails in every brain the account opened once its session ends', async () => {
    const storage = memoryStorage();
    const otherBrainId = '87654321-4321-4321-8321-210987654321';
    const pages = [
      browserPage(`/projects/${rawBrainId}/`, storage),
      browserPage(`/projects/${otherBrainId}/`, storage),
    ];
    await startOnline(pages[0], rawBrainId);
    await startOnline(pages[1], otherBrainId);
    expect(storage.getItem(APP_BASES_REMOVED_AT_SIGN_OUT.offlineRoutes)).not.toBeNull();

    await endAccountSession();

    expect(storage.getItem(APP_BASES_REMOVED_AT_SIGN_OUT.offlineRoutes)).toBeNull();
    for (const page of pages) {
      expect(startOffline(page)).toBeNull();
      expect(await fetchApiConfig()).toEqual({ status: 'error', code: 'network' });
    }
  });

  it('server errors do not fall back to the remembered settings', async () => {
    openPage(browserPage());
    globalThis.fetch = onlineFetch() as unknown as typeof fetch;
    await fetchApiConfig();
    globalThis.fetch = vi.fn(
      async () => new Response('down', { status: 503 }),
    ) as unknown as typeof fetch;
    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 503 });
  });

  it('a reachable cloud that cannot confirm the account does not fall back to the remembered settings', async () => {
    openPage(browserPage());
    globalThis.fetch = onlineFetch() as unknown as typeof fetch;
    await fetchApiConfig();
    globalThis.fetch = vi.fn(async (input: unknown) => {
      if (BRAIN_READ_PATH.test(pathOf(sentRequest(input).url)))
        throw new TypeError('Failed to fetch');
      return Response.json(cloudConfig);
    }) as unknown as typeof fetch;

    const result = await fetchApiConfig();

    expect(result.status).toBe('error');
  });

  it('reports an account change when the server answers for a different account after reconnecting', async () => {
    vi.useFakeTimers();
    const page = browserPage();
    await startOnline(page);
    startOffline(page);
    expect((await fetchApiConfig()).status).toBe('ok');
    globalThis.fetch = onlineFetch('account-b') as unknown as typeof fetch;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reportBrainAccountChanged).toHaveBeenCalledTimes(1);
  });

  it('keeps trying to reconnect after an attempt made while still offline', async () => {
    vi.useFakeTimers();
    vi.mocked(reportBrainAccountChanged).mockClear();
    const page = browserPage();
    await startOnline(page);
    startOffline(page);
    expect((await fetchApiConfig()).status).toBe('ok');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reportBrainAccountChanged).not.toHaveBeenCalled();

    globalThis.fetch = onlineFetch('account-b') as unknown as typeof fetch;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reportBrainAccountChanged).toHaveBeenCalledTimes(1);
  });

  it('holds a brain that reconnects as another account until the page reloads', async () => {
    vi.useFakeTimers();
    vi.mocked(reportBrainAccountChanged).mockClear();
    const page = browserPage();
    await startOnline(page);
    startOffline(page);
    expect((await fetchApiConfig()).status).toBe('ok');
    keepPageWhenAccountSessionEnds(() => new Promise<never>(() => undefined));
    bindPageAccount('account-a');

    globalThis.fetch = onlineFetch('account-b') as unknown as typeof fetch;
    await vi.advanceTimersByTimeAsync(2_000);

    expect(reportBrainAccountChanged).toHaveBeenCalledTimes(1);
  });
});

function defined<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`The test's ${what} does not parse.`);
  return value;
}

describe('reading the configuration of a Brain that finished setting up', () => {
  const bootstrap = {
    kind: 'pending' as const,
    projectId: rawBrainId,
    workspaceId: 'workspace-1',
    projectName: 'Pending project',
    principal,
  };

  async function presentReadyBrain(fetchImpl: (request: SentRequest) => Promise<Response>) {
    vi.useFakeTimers();
    vi.mocked(reportBrainAccountChanged).mockClear();
    openPage(browserPage());
    installClients(
      createWebClients({
        cloudServer: defined(parseCloudServer('https://cloud.example.com'), 'server'),
        onSignedIn: () => {},
      }),
    );
    const reads: string[] = [];
    globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const request = sentRequest(input, init);
      reads.push(request.url);
      return fetchImpl(request);
    }) as unknown as typeof fetch;
    presentBrainBootstrap(rawBrainId, bootstrap);
    expect((await fetchApiConfig()).status).toBe('ok');
    expect(getBrowserBrainName()).toBe('Pending project');
    presentBrainBootstrap(rawBrainId, null);
    await vi.advanceTimersByTimeAsync(0);
    return reads;
  }

  const configReads = (reads: readonly string[]) =>
    reads.filter((url) => /\/v1\/(?:workspaces\/[^/]+\/)?brains\/[^/]+\/bootstrap$/.test(url))
      .length;

  it('reads it again after a failed read, and applies the answer', async () => {
    let configAnswers = 0;
    const reads = await presentReadyBrain(async ({ url }) => {
      const access = accountRead(url, principal.id);
      if (access !== undefined) return access;
      configAnswers += 1;
      return configAnswers === 1
        ? new Response('down', { status: 503 })
        : Response.json(cloudConfig);
    });
    expect(configReads(reads)).toBe(1);
    expect(getBrowserBrainName()).toBe('Pending project');

    await vi.advanceTimersByTimeAsync(2_000);

    expect(configReads(reads)).toBe(2);
    expect(getBrowserBrainName()).toBe('Offline project');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(configReads(reads)).toBe(2);
  });

  it('keeps the project configured when the Brain answers that it has no configuration yet', async () => {
    let configAnswers = 0;
    const reads = await presentReadyBrain(async ({ url }) => {
      const access = accountRead(url, principal.id);
      if (access !== undefined) return access;
      configAnswers += 1;
      return configAnswers === 1 ? new Response(null, { status: 404 }) : Response.json(cloudConfig);
    });
    expect(hasBrainRuntime()).toBe(true);
    expect(getControlPlane({ location: { pathname: `/projects/${rawBrainId}/` } })).toMatchObject({
      links: { workspaceId: 'workspace-1' },
    });

    await vi.advanceTimersByTimeAsync(2_000);

    expect(configReads(reads)).toBe(2);
    expect(getBrowserBrainName()).toBe('Offline project');
  });

  it('reports an account change, once, when the Brain answers for another account', async () => {
    const reads = await presentReadyBrain(
      async (request) =>
        accountRead(request.url, 'account-b') ??
        brainRefusesAnotherAccount(request, 'account-b') ??
        Response.json(cloudConfig),
    );
    expect(reportBrainAccountChanged).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(configReads(reads)).toBe(1);
    expect(reportBrainAccountChanged).toHaveBeenCalledTimes(1);
  });

  it('drops an answer that lands after the brain was left, and stops reading', async () => {
    const answer = Promise.withResolvers<Response>();
    const reads = await presentReadyBrain(
      async ({ url }) => accountRead(url, principal.id) ?? answer.promise,
    );
    switchBrainScope(brainScopeFromPath('/projects/b1058f9d-ef68-4ce4-88f1-02eab6d09ae4/'));
    const brainAfterLeaving = getBrowserBrainId();
    answer.resolve(Response.json(cloudConfig));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(configReads(reads)).toBe(1);
    expect(getBrowserBrainName()).not.toBe('Offline project');
    expect(getBrowserBrainId()).toBe(brainAfterLeaving);
  });
});

describe('a Brain drawn from the configuration saved on this device', () => {
  const saved = { kind: 'saved' as const, projectId: rawBrainId, config: cloudConfig, principal };

  function drawSavedBrain(fetchImpl: (request: SentRequest) => Promise<Response>): string[] {
    vi.useFakeTimers();
    openPage(browserPage());
    installPageClients();
    const reads: string[] = [];
    globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const request = sentRequest(input, init);
      reads.push(request.url);
      return fetchImpl(request);
    }) as unknown as typeof fetch;
    presentBrainBootstrap(rawBrainId, saved);
    return reads;
  }

  const configReads = (reads: readonly string[]) =>
    reads.filter((url) => /\/v1\/(?:workspaces\/[^/]+\/)?brains\/[^/]+\/bootstrap$/.test(url))
      .length;

  it('starts from the saved configuration and account, and reads nothing while its access is checked', async () => {
    const reads = drawSavedBrain(async () => Response.json(cloudConfig));
    expect(await fetchApiConfig()).toEqual({
      status: 'ok',
      config: { collabUrl: cloudConfig.collabUrl, previewUrl: null, port: 0, singleFile: false },
    });
    expect(getBrowserBrainPrincipal()?.id).toBe(principal.id);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads).toEqual([]);
  });

  it('keeps the saved configuration once the check says member, until the live one answers in the background', async () => {
    const live = Promise.withResolvers<Response>();
    const reads = drawSavedBrain(async ({ url }) => accountRead(url, principal.id) ?? live.promise);
    presentBrainBootstrap(rawBrainId, null);
    presentBrainBootstrap(rawBrainId, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(configReads(reads)).toBe(1);
    expect(await fetchApiConfig()).toMatchObject({
      status: 'ok',
      config: { collabUrl: cloudConfig.collabUrl },
    });
    expect(configReads(reads)).toBe(1);

    live.resolve(Response.json({ ...cloudConfig, projectName: 'Live project' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(getBrowserBrainName()).toBe('Live project');
    presentBrainBootstrap(rawBrainId, null);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(configReads(reads)).toBe(1);
  });
});

describe('reading the configuration of a Brain that finished setting up, in a desktop window', () => {
  const server: CloudServer = defined(parseCloudServer('https://cloud.example.com'), 'server');
  const brainId: CloudBrainId = defined(parseCloudBrainId(rawBrainId), 'brain id');
  const bootstrap = {
    kind: 'pending' as const,
    projectId: rawBrainId,
    workspaceId: 'workspace-1',
    projectName: 'Pending project',
    principal,
  };
  const servedWithoutComments: BrainServer = {
    serverInstanceId: 'opening-1',
    runtimeVersion: '0.0.0-unknown',
    protocolVersion: 1,
    serves: {
      history: true,
      comments: false,
      search: true,
      uploads: true,
      trash: true,
      deleteUndo: true,
      linkGraph: true,
      agentThreads: false,
      skillMoves: false,
    },
    uploadLimits: null,
    trashRetentionDays: null,
    collaborationKeepAlive: null,
    editorOpenByteLimit: null,
  };
  const served = () => Response.json(servedWithoutComments);

  afterEach(() => {
    switchBrainScope({ brainPath: null });
  });

  async function presentReadyBrain(fetchImpl: (request: SentRequest) => Promise<Response>) {
    vi.useFakeTimers();
    vi.mocked(reportBrainAccountChanged).mockClear();
    openPage(
      Object.assign(browserPage(), {
        okDesktop: { config: {} },
      }),
    );
    installClients(
      createWebClients({
        cloudServer: server,
        onSignedIn: () => {},
      }),
    );
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server, accountId: principal.id },
        workspaceId: bootstrap.workspaceId,
        brainId,
      },
      name: bootstrap.projectName,
    });
    const reads: string[] = [];
    globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const request = sentRequest(input, init);
      reads.push(request.url);
      return fetchImpl(request);
    }) as unknown as typeof fetch;
    presentBrainBootstrap(rawBrainId, bootstrap);
    expect((await fetchApiConfig()).status).toBe('ok');
    expect(getBrowserBrainName()).toBe('Pending project');
    expect(commentsAvailable()).toBe(true);
    presentBrainBootstrap(rawBrainId, null);
    await vi.advanceTimersByTimeAsync(0);
    return reads;
  }

  const serverReads = (reads: readonly string[]) =>
    reads.filter((url) => url.endsWith(`/v1/brains/${brainId}/server`)).length;

  it('reads it again after a failed read, and applies the answer', async () => {
    let serverAnswers = 0;
    const reads = await presentReadyBrain(async ({ url }) => {
      const access = accountRead(url, principal.id);
      if (access !== undefined) return access;
      serverAnswers += 1;
      if (serverAnswers > 1) return served();
      const down = publicApiErrorEnvelope('SERVICE_UNAVAILABLE', 'The brain server is restarting.');
      return new Response(down.body, { status: down.status, headers: down.headers });
    });
    expect(serverReads(reads)).toBe(1);
    expect(commentsAvailable()).toBe(true);
    expect(
      reads.some((url) => /\/v1\/(?:workspaces\/[^/]+\/)?brains\/[^/]+\/bootstrap$/.test(url)),
    ).toBe(false);

    await vi.advanceTimersByTimeAsync(2_000);

    expect(serverReads(reads)).toBe(2);
    expect(commentsAvailable()).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(serverReads(reads)).toBe(2);
  });

  it('keeps the project configured when the Brain answers that it has no server yet', async () => {
    let serverAnswers = 0;
    const reads = await presentReadyBrain(async ({ url }) => {
      const access = accountRead(url, principal.id);
      if (access !== undefined) return access;
      serverAnswers += 1;
      if (serverAnswers > 1) return served();
      const missing = publicApiErrorEnvelope('NOT_FOUND', 'No such brain yet.');
      return new Response(missing.body, { status: missing.status, headers: missing.headers });
    });
    expect(hasBrainRuntime()).toBe(true);
    expect(getControlPlane({ location: { pathname: `/projects/${rawBrainId}/` } })).toMatchObject({
      links: { workspaceId: 'workspace-1' },
    });

    await vi.advanceTimersByTimeAsync(2_000);

    expect(serverReads(reads)).toBe(2);
    expect(commentsAvailable()).toBe(false);
  });

  it('reports an account change, once, when the Brain answers for another account', async () => {
    const reads = await presentReadyBrain(
      async (request) =>
        accountRead(request.url, 'account-b') ??
        brainRefusesAnotherAccount(request, 'account-b') ??
        served(),
    );
    expect(reportBrainAccountChanged).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(serverReads(reads)).toBe(1);
    expect(reportBrainAccountChanged).toHaveBeenCalledTimes(1);
  });

  it('drops an answer that lands after the brain was left, and stops reading', async () => {
    const answer = Promise.withResolvers<Response>();
    const reads = await presentReadyBrain(
      async ({ url }) => accountRead(url, principal.id) ?? answer.promise,
    );
    switchBrainScope(brainScopeFromPath('/projects/b1058f9d-ef68-4ce4-88f1-02eab6d09ae4/'));
    const brainAfterLeaving = getBrowserBrainId();
    answer.resolve(served());
    await vi.advanceTimersByTimeAsync(60_000);

    expect(serverReads(reads)).toBe(1);
    expect(commentsServed()).toBe('unknown');
    expect(getBrowserBrainId()).toBe(brainAfterLeaving);
  });
});

it.each(['unreachable', 'refused'] as const)(
  'keeps authoritative endpoint %s separate from a valid cached offline bootstrap',
  async (answer) => {
    vi.useFakeTimers();
    const page = browserPage();
    try {
      await startOnline(page);
      const desktop = Object.assign(page, {
        okDesktop: { windowKind: 'note' },
      });
      expect(startOffline(desktop)).not.toBeNull();
      if (answer === 'refused') {
        globalThis.fetch = async () => {
          const refused = publicApiErrorEnvelope('FORBIDDEN', 'No access.');
          return new Response(refused.body, { status: refused.status, headers: refused.headers });
        };
      }
      const result = await fetchApiConfig();
      if (answer === 'unreachable') {
        expect(result.status).toBe('ok');
        expect(getBrowserBrainPrincipal()?.id).toBe(principal.id);
        expect(getBrowserBrainName()).toBe('Offline project');
      } else {
        expect(result).toEqual({ status: 'error', code: 403 });
        expect(getBrowserBrainPrincipal()).toBeNull();
      }
    } finally {
      switchBrainScope({ brainPath: null });
    }
  },
);
