import { parseCloudServer, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import {
  classifyPublicApiError,
  type PublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  BrainApiUnavailableError,
  callBrainApi,
  connectBrainApi,
  onServerWithoutBrainApi,
  resetBrainApiReportsForTests,
} from '@/lib/brain-api-support';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { publicApiCall } from '@/lib/public-api-failure';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';

vi.mock('@/lib/documents-events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents-events')>()),
  emitDocumentsChanged: vi.fn(),
}));

const DEVICE_BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const DESKTOP_API_ORIGIN = 'http://127.0.0.1:4555';

afterEach(() => {
  presentPendingBrain(null);
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
  resetBrainApiReportsForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubDesktopWindow(): void {
  vi.stubGlobal('window', {
    location: { origin: 'file://', pathname: '/index.html', protocol: 'file:' },
    okDesktop: {},
  });
  installClients(
    createDesktopClients({
      cloudServer:
        parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
      ...createLocalEndpointStandIn().inputs,
      fetch: (url, init) => fetch(url, init),
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
}

function stubDesktopLocalWindow(): void {
  stubDesktopWindow();
  enterListedBrain({
    brain: {
      host: 'device',
      brainId: parseDeviceBrainId(DEVICE_BRAIN) ?? expect.unreachable('the brain id parses'),
    },
    server: DESKTOP_API_ORIGIN,
    name: 'Field notes',
    folder: '/notes',
  });
}

function stubBrowserLocalWindow(): void {
  vi.stubGlobal('window', {
    location: { origin: 'http://127.0.0.1:5173', pathname: '/', protocol: 'http:' },
  });
}

function stubServer(respond: () => Response): string[] {
  const sent: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      sent.push(String(input));
      return respond();
    }),
  );
  return sent;
}

function htmlPage(status: number): () => Response {
  return () =>
    new Response('<!doctype html><title>page</title>', {
      status,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
}

function legacyNotFound(): Response {
  return new Response(
    JSON.stringify({ type: 'urn:ok:error:not-found', title: 'Not found.', status: 404 }),
    { status: 404, headers: { 'content-type': 'application/problem+json' } },
  );
}

const SEARCH = publicApiCall((api) => api.brains.search);

async function searchThroughBrainApi(): Promise<unknown> {
  try {
    const brain = await connectBrainApi('except-outputs');
    return await callBrainApi(SEARCH, brain, (search, brainId) =>
      search({ brainId, query: 'notes', intent: 'full_text', limit: 5 }),
    );
  } catch (error) {
    return error;
  }
}

function unavailableReason(error: unknown): string | null {
  return error instanceof BrainApiUnavailableError ? error.reason : null;
}

describe('a Brain being set up', () => {
  test('is not asked anything until setup finishes, and is asked once it has', async () => {
    stubDesktopLocalWindow();
    const sent = stubServer(() => Response.json({ items: [] }));
    presentPendingBrain('brain-being-set-up');

    const held = await searchThroughBrainApi();
    expect(unavailableReason(held)).toBe('brain-setting-up');
    expect(sent).toEqual([]);

    presentPendingBrain(null);
    await searchThroughBrainApi();
    expect(sent).toEqual([`${DESKTOP_API_ORIGIN}/v1/brains/${DEVICE_BRAIN}/search`]);
  });
});

describe('a local server that predates the brain API', () => {
  test.each([
    ['answers with its web app shell', htmlPage(200), 200],
    ['answers with its own not-found problem', legacyNotFound, 404],
  ])(
    '%s is diagnosed once, with the evidence that triggered it',
    async (_label, respond, status) => {
      stubDesktopLocalWindow();
      const sent = stubServer(respond);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const reported = vi.fn();
      const stop = onServerWithoutBrainApi(reported);

      const first = await searchThroughBrainApi();
      const second = await searchThroughBrainApi();
      stop();

      expect(sent).toEqual([
        `${DESKTOP_API_ORIGIN}/v1/brains/${DEVICE_BRAIN}/search`,
        `${DESKTOP_API_ORIGIN}/v1/brains/${DEVICE_BRAIN}/search`,
      ]);
      expect(unavailableReason(first)).toBe('server-outdated');
      expect(unavailableReason(second)).toBe('server-outdated');
      expect(reported).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify({
          event: 'brain-api-server-outdated',
          procedure: 'brains.search',
          source: 'gateway',
          status,
        }),
      );
    },
  );

  test.each([
    ['an internal server error page', 500],
    ['a bad gateway page', 502],
    ['a service unavailable page', 503],
    ['a rate limit page', 429],
    ['a sign-in page', 401],
    ['an access denied page', 403],
  ])('%s from a local server stays an ordinary failure', async (_label, status) => {
    stubDesktopLocalWindow();
    stubServer(htmlPage(status));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reported = vi.fn();
    const stop = onServerWithoutBrainApi(reported);

    const failure = await searchThroughBrainApi();
    stop();

    expect(failure).not.toBeInstanceOf(BrainApiUnavailableError);
    expect(classifyPublicApiError(failure)).toMatchObject({ source: 'gateway', status });
    expect(reported).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  test('the same answer in a browser tab of a local server stays an ordinary failure', async () => {
    stubBrowserLocalWindow();
    const sent = stubServer(htmlPage(200));
    const reported = vi.fn();
    const stop = onServerWithoutBrainApi(reported);

    const failure = await searchThroughBrainApi();
    stop();

    expect(sent).toEqual(['http://127.0.0.1:5173/v1/brains/local/search']);
    expect(failure).not.toBeInstanceOf(BrainApiUnavailableError);
    expect(classifyPublicApiError(failure)).toMatchObject({ source: 'gateway', status: 200 });
    expect(reported).not.toHaveBeenCalled();
  });

  test('the same answer for a published brain id stays an ordinary failure', async () => {
    stubDesktopLocalWindow();
    setBrowserBrainId('project-1');
    stubServer(htmlPage(200));
    const reported = vi.fn();
    const stop = onServerWithoutBrainApi(reported);

    const failure = await searchThroughBrainApi();
    stop();

    expect(failure).not.toBeInstanceOf(BrainApiUnavailableError);
    expect(reported).not.toHaveBeenCalled();
  });
});

describe('a window that cannot call the brain API', () => {
  test('without a brain id it fails as no-brain-id, sends nothing and logs once', async () => {
    vi.stubGlobal('window', {
      location: {
        origin: 'https://cloud.example',
        pathname: '/projects/acme/notes',
        protocol: 'https:',
      },
    });
    const sent = stubServer(htmlPage(200));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const first = await searchThroughBrainApi();
    const second = await searchThroughBrainApi();

    expect(unavailableReason(first)).toBe('no-project-id');
    expect(unavailableReason(second)).toBe('no-project-id');
    expect(sent).toEqual([]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ event: 'brain-api-unavailable', reason: 'no-project-id' }),
    );
  });

  test('a Desktop window showing no brain fails as no-client, sends nothing and logs once until the window switches brains', async () => {
    stubDesktopWindow();
    const sent = stubServer(htmlPage(200));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const first = await searchThroughBrainApi();
    const second = await searchThroughBrainApi();

    expect(unavailableReason(first)).toBe('no-client');
    expect(unavailableReason(second)).toBe('no-client');
    expect(sent).toEqual([]);
    const logged = JSON.stringify({ event: 'brain-api-unavailable', reason: 'no-client' });
    expect(warn).toHaveBeenCalledExactlyOnceWith(logged);

    switchBrainScope({ brainPath: null });
    await searchThroughBrainApi();
    expect(warn.mock.calls).toEqual([[logged], [logged]]);
  });
});

describe('the client time budget', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function stubHangingServer(): number[] {
    const abortedAt: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                abortedAt.push(Date.now());
                reject(init.signal?.reason);
              },
              { once: true },
            );
          }),
      ),
    );
    return abortedAt;
  }

  test.each([
    {
      label: 'a search at the default budget',
      expected: 30_000,
      call: (api: PublicApiClient, brainId: string) =>
        api.brains.search({ brainId, query: 'notes', intent: 'full_text', limit: 5 }),
    },
  ])('a hanging read is abandoned for $label', async ({ call, expected }) => {
    vi.useFakeTimers();
    stubBrowserLocalWindow();
    const abortedAt = stubHangingServer();
    const { api, brainId } = await connectBrainApi('except-outputs');
    const start = Date.now();
    const pending = call(api, brainId).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(expected - 1);
    expect(abortedAt).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(abortedAt).toEqual([start + expected]);
    await pending;
  });
});
