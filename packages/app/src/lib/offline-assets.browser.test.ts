import {
  type CloudServer,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import {
  brainCapabilities,
  PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE,
} from '@inkeep/openknowledge-core/public-api';
import { assetVersionHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { recheckBrainAccess, registerBrainAccessRecheck } from './brain-admission';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import { enterBrain, switchBrainScope } from './brain-scope';
import { type StoredDatabaseName, storedDatabaseExists } from './browser-storage/indexed-db';
import {
  forgetOfflineAsset,
  installOfflineAssetFallback,
  listOfflineAssets,
  readOfflineAssetForUrl,
  saveOfflineAsset,
} from './offline-assets';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://app.openknowledge.com'));
const CLOUD_BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const OTHER_CLOUD_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';

function showCloudBrain(accountId: string, brainId = CLOUD_BRAIN, server = SERVER): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Handbook',
  });
  setBrowserBrainId(null);
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal({
    id: accountId,
    displayName: accountId,
    displayEmail: '',
    display_name: accountId,
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-11-16T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
}

const PNG: Uint8Array<ArrayBuffer> = new Uint8Array([137, 80, 78, 71]);
const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const HIDDEN_BRAIN_REFUSAL = publicApiErrorEnvelope('NOT_FOUND', 'Project not found', undefined, {
  resource: 'brain',
}).body;
const ROUTE_MISS = publicApiErrorEnvelope('NOT_FOUND', PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE).body;
const ASSET_MISS = JSON.stringify({
  code: 'NOT_FOUND',
  message: 'Asset not found.',
  data: { resource: 'asset', type: 'urn:openknowledge:error:asset-not-found' },
});
const ASSET_NOT_READY = JSON.stringify({
  code: 'ASSET_NOT_READY',
  message: 'The upload has not finished.',
  data: { state: 'uploading' },
});
const realFetch = window.fetch;
let uninstall: (() => void) | null = null;
let shown: HTMLElement;

function servedFrom(url: string, response: Response): Response {
  Object.defineProperty(response, 'url', { value: new URL(url, window.location.href).href });
  return response;
}

function bytesResponse(input: RequestInfo | URL, bytes: Uint8Array<ArrayBuffer> = PNG): Response {
  return servedFrom(
    String(input),
    new Response(bytes, { status: 200, headers: { 'content-type': 'image/png' } }),
  );
}

function assetUrl(
  path: string,
  { version, brain = CLOUD_BRAIN }: { version?: string; brain?: string } = {},
): string {
  const query = new URLSearchParams({ path });
  if (version !== undefined) query.set('etag', version);
  return `/v1/brains/${brain}/assets/download?${query}`;
}

function bareAssetUrl(path: string): string {
  return `/v1/brains/local/assets/download?${new URLSearchParams({ path })}`;
}

function countAccessRechecks(): () => number {
  let rechecks = 0;
  onTestFinished(
    registerBrainAccessRecheck(async () => {
      rechecks += 1;
    }),
  );
  return () => rechecks;
}

type NetworkAnswer = (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>;

const served: NetworkAnswer = (input) => bytesResponse(input);

const unreachable: NetworkAnswer = () => {
  throw new TypeError('Failed to fetch');
};

function answering(status: number, body: string, type?: string): NetworkAnswer {
  return () =>
    new Response(body, {
      status,
      headers: type === undefined ? undefined : { 'content-type': type },
    });
}

function stubNetwork(initial: NetworkAnswer): (next: NetworkAnswer) => void {
  let current = initial;
  window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    current(input, init),
  ) as typeof fetch;
  return (next) => {
    current = next;
  };
}

const JSON_MEDIA_TYPE = 'application/json';
const refusingHiddenBrain: NetworkAnswer = answering(404, HIDDEN_BRAIN_REFUSAL, JSON_MEDIA_TYPE);

function heldBody(): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly pulled: Promise<void>;
  readonly cancelled: Promise<void>;
  finish(text: string): void;
  fail(): void;
} {
  const pulled = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  let source: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        source = controller;
      },
      pull() {
        pulled.resolve();
      },
      cancel() {
        cancelled.resolve();
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    pulled: pulled.promise,
    cancelled: cancelled.promise,
    finish(text) {
      issued(source).enqueue(new TextEncoder().encode(text));
      issued(source).close();
    },
    fail() {
      issued(source).error(new TypeError('network error'));
    },
  };
}

function holdClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => vi.useRealTimers());
}

async function refusalReadsSettled(): Promise<void> {
  await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
}

function hiddenBrainRefusal(body: ReadableStream<Uint8Array>): Response {
  return new Response(body, { status: 404, headers: { 'content-type': JSON_MEDIA_TYPE } });
}

function onAnotherOrigin(path: string): string {
  const url = new URL(path, window.location.href);
  url.hostname = url.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
  return url.href;
}

function onClosedPort(path: string): string {
  const url = new URL(path, window.location.href);
  url.port = '1';
  return url.href;
}

function cloudServerOf(href: string): CloudServer {
  return issued(parseCloudServer(new URL(href).origin));
}

function showImage(src: string): HTMLImageElement {
  const image = document.createElement('img');
  image.src = src;
  shown.append(image);
  return image;
}

function redeliveredErrors(image: HTMLImageElement): (string | null)[] {
  const delivered: (string | null)[] = [];
  image.addEventListener('error', (event) => {
    if (!event.isTrusted) delivered.push(image.getAttribute('src'));
  });
  return delivered;
}

beforeEach(() => {
  showCloudBrain('usr_1');
  shown = document.createElement('div');
  document.body.append(shown);
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:saved-asset');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});

afterEach(() => {
  uninstall?.();
  uninstall = null;
  window.fetch = realFetch;
  shown.remove();
  vi.restoreAllMocks();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
});

describe('saved project assets', () => {
  test('saves the bytes of each version and lists, reads and forgets them', async () => {
    const requests: { url: string; delivery: string | null }[] = [];
    window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        delivery: new Headers(init?.headers).get('openknowledge-asset-delivery'),
      });
      return bytesResponse(input);
    }) as typeof fetch;

    expect(await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 })).toBe(
      'cached',
    );

    expect(requests).toEqual([
      {
        url: `/v1/brains/${CLOUD_BRAIN}/assets/download?path=images%2Fa.png&etag=sha-1`,
        delivery: 'bytes',
      },
    ]);
    expect(await listOfflineAssets()).toEqual(new Map([['images/a.png', 'sha-1']]));
    const saved = await readOfflineAssetForUrl(bareAssetUrl('/images/a.png'));
    expect(saved?.type).toBe('image/png');
    expect(new Uint8Array(await (saved as Blob).arrayBuffer())).toEqual(PNG);

    await forgetOfflineAsset('images/a.png');
    expect(await readOfflineAssetForUrl(bareAssetUrl('images/a.png'))).toBeNull();
  });

  test('saved files are kept under the shown Cloud brain and its account, apart from an account whose id begins the same and from another brain', async () => {
    window.fetch = vi.fn(async (input: RequestInfo | URL) => bytesResponse(input)) as typeof fetch;
    await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    expect(await readOfflineAssetForUrl(bareAssetUrl('images/a.png'))).not.toBeNull();

    expect(
      await storedDatabaseExists(
        'ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_1/b/3f2504e0-4f89-41d3-9a0c-0305e82c3301:offline-assets-v1' as StoredDatabaseName,
      ),
    ).toBe(true);

    showCloudBrain('usr_12');
    expect(await listOfflineAssets()).toEqual(new Map());
    expect(await readOfflineAssetForUrl(bareAssetUrl('images/a.png'))).toBeNull();

    showCloudBrain('usr_1', OTHER_CLOUD_BRAIN);
    expect(await listOfflineAssets()).toEqual(new Map());
    expect(await readOfflineAssetForUrl(bareAssetUrl('images/a.png'))).toBeNull();

    showCloudBrain('usr_1');
    expect(await listOfflineAssets()).toEqual(new Map([['images/a.png', 'sha-1']]));
    expect(await readOfflineAssetForUrl(bareAssetUrl('images/a.png'))).not.toBeNull();
  });

  test('a failed asset fetch is answered from the saved copy, other failures are not', async () => {
    window.fetch = vi.fn(async (input: RequestInfo | URL) => bytesResponse(input)) as typeof fetch;
    await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    window.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    uninstall = installOfflineAssetFallback();

    for (const url of [
      assetUrl('images/a.png', { version: 'sha-1' }),
      assetUrl('images/a.png'),
      `https://app.openknowledge.com/v1/brains/${CLOUD_BRAIN}/assets/download?path=images%2Fa.png&etag=sha-1`,
      `/v1/brains/${CLOUD_BRAIN}/assets/download?path=images%2Fa.png&etag=sha-1`,
      '/v1/brains/local/assets/download?path=images%2Fa.png&etag=sha-1',
      `/v1/brains/${CLOUD_BRAIN}/assets/download?path=%2Fimages%2Fa.png&etag=sha-1`,
    ]) {
      const answered = await window.fetch(url);
      expect(answered.headers.get('content-type')).toBe('image/png');
      expect(new Uint8Array(await answered.arrayBuffer())).toEqual(PNG);
    }
    await expect(window.fetch(`/brains/${CLOUD_BRAIN}/api/pages`)).rejects.toThrow(
      'Failed to fetch',
    );
    await expect(window.fetch(assetUrl('images/a.png'), { method: 'POST' })).rejects.toThrow(
      'Failed to fetch',
    );
    await expect(window.fetch(assetVersionHref('asset-1', '9f'.repeat(16)))).rejects.toThrow(
      'Failed to fetch',
    );
  });

  test.each([
    { refusal: '401', status: 401, body: 'Project authentication required', type: undefined },
    { refusal: '403', status: 403, body: 'Project access denied', type: undefined },
    {
      refusal: 'the /v1 JSON 404 for a hidden brain',
      status: 404,
      body: HIDDEN_BRAIN_REFUSAL,
      type: 'application/json',
    },
  ])(
    'an asset fetch refused with $refusal comes back as the refusal, never the saved copy, and asks for an access recheck',
    async ({ status, body, type }) => {
      window.fetch = vi.fn(async (input: RequestInfo | URL) =>
        bytesResponse(input),
      ) as typeof fetch;
      await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
      window.fetch = vi.fn(
        async () =>
          new Response(body, {
            status,
            headers: type === undefined ? undefined : { 'content-type': type },
          }),
      ) as typeof fetch;
      uninstall = installOfflineAssetFallback();
      const rechecks = countAccessRechecks();

      const answered = await window.fetch(assetUrl('images/a.png', { version: 'sha-1' }));

      expect(answered.status).toBe(status);
      expect(await answered.text()).toBe(body);
      await vi.waitFor(() => expect(rechecks()).toBe(1));
    },
  );

  test.each([
    { answer: '200', status: 200, body: 'answer', type: 'image/png' },
    { answer: 'a missing-path 404', status: 404, body: 'Not found', type: undefined },
    {
      answer: 'a missing-version 404',
      status: 404,
      body: ASSET_MISS,
      type: 'application/json',
    },
    { answer: '409', status: 409, body: ASSET_NOT_READY, type: 'application/json' },
    {
      answer: 'a /v1 JSON 404 naming no brain',
      status: 404,
      body: ROUTE_MISS,
      type: 'application/json',
    },
  ])(
    'an asset fetch answered with $answer comes back unchanged and asks for no access recheck',
    async ({ status, body, type }) => {
      const network = stubNetwork(answering(status, body, type));
      uninstall = installOfflineAssetFallback();
      const rechecks = countAccessRechecks();
      holdClock();

      const answered = await window.fetch(assetUrl('images/a.png', { version: 'sha-1' }));

      expect(answered.status).toBe(status);
      expect(await answered.text()).toBe(body);
      await refusalReadsSettled();
      expect(rechecks()).toBe(0);
      network(refusingHiddenBrain);
      await window.fetch(assetUrl('images/a.png', { version: 'sha-1' }));
      await vi.waitFor(() => expect(rechecks()).toBe(1));
    },
  );

  test('a refused asset fetch asks for an access recheck only when its link names the shown brain', async () => {
    stubNetwork(refusingHiddenBrain);
    uninstall = installOfflineAssetFallback();
    const rechecks = countAccessRechecks();
    holdClock();

    const foreign = await window.fetch(
      assetUrl('images/a.png', { version: 'sha-1', brain: OTHER_CLOUD_BRAIN }),
    );

    expect(foreign.status).toBe(404);
    expect(await foreign.text()).toBe(HIDDEN_BRAIN_REFUSAL);
    await refusalReadsSettled();
    expect(rechecks()).toBe(0);
    await window.fetch(assetUrl('images/a.png', { version: 'sha-1' }));
    await vi.waitFor(() => expect(rechecks()).toBe(1));
  });

  test('an asset refusal that arrives after another brain is shown asks for no access recheck', async () => {
    const answers: PromiseWithResolvers<Response>[] = [];
    stubNetwork(() => {
      const answer = Promise.withResolvers<Response>();
      answers.push(answer);
      return answer.promise;
    });
    uninstall = installOfflineAssetFallback();
    const rechecks = countAccessRechecks();
    const pending = [
      window.fetch(assetUrl('images/a.png', { version: 'sha-1' })),
      window.fetch('/v1/brains/local/assets/download?path=images%2Fa.png&etag=sha-1'),
    ];
    await vi.waitFor(() => expect(answers).toHaveLength(2));

    showCloudBrain('usr_1', OTHER_CLOUD_BRAIN);
    switchBrainScope({ brainPath: `/brains/${OTHER_CLOUD_BRAIN}` });
    for (const answer of answers)
      answer.resolve(new Response('Project access denied', { status: 403 }));

    for (const answered of await Promise.all(pending)) expect(answered.status).toBe(403);
    expect(rechecks()).toBe(0);
    const refused = window.fetch('/v1/brains/local/assets/download?path=images%2Fa.png&etag=sha-1');
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    answers[2]?.resolve(new Response('Project access denied', { status: 403 }));
    await refused;
    expect(rechecks()).toBe(1);
  });

  test('an asset fetch refused with the hidden-brain 404 comes back before its body arrives, and a body that arrives after another brain is shown asks for no access recheck', async () => {
    const bodies = [heldBody(), heldBody()];
    const unanswered = [...bodies];
    const network = stubNetwork(() => hiddenBrainRefusal(issued(unanswered.shift()).stream));
    uninstall = installOfflineAssetFallback();
    const rechecks = countAccessRechecks();
    holdClock();
    const pending = [
      window.fetch(assetUrl('images/a.png', { version: 'sha-1' })),
      window.fetch('/v1/brains/local/assets/download?path=images%2Fa.png&etag=sha-1'),
    ];
    const settled: Response[] = [];
    for (const request of pending) void request.then((answered) => settled.push(answered));

    await vi.waitFor(() => expect(settled).toHaveLength(2));
    switchBrainScope({ brainPath: `/brains/${OTHER_CLOUD_BRAIN}` });
    showCloudBrain('usr_1', OTHER_CLOUD_BRAIN);
    for (const body of bodies) body.finish(HIDDEN_BRAIN_REFUSAL);

    for (const answered of await Promise.all(pending)) {
      expect(answered.status).toBe(404);
      expect(await answered.text()).toBe(HIDDEN_BRAIN_REFUSAL);
    }
    await refusalReadsSettled();
    expect(rechecks()).toBe(0);
    network(answering(403, 'Project access denied'));
    await window.fetch(assetUrl('images/a.png', { brain: OTHER_CLOUD_BRAIN }));
    expect(rechecks()).toBe(1);
  });

  test('a refused request that is not an asset GET comes back unchanged and asks for no access recheck', async () => {
    window.fetch = vi.fn(
      async () => new Response('Project access denied', { status: 403 }),
    ) as typeof fetch;
    uninstall = installOfflineAssetFallback();
    const rechecks = countAccessRechecks();

    for (const request of [
      () => window.fetch(`/brains/${CLOUD_BRAIN}/api/pages`),
      () => window.fetch(assetUrl('images/a.png'), { method: 'POST' }),
      () => window.fetch(new Request(assetUrl('images/a.png'), { method: 'POST' })),
    ]) {
      expect((await request()).status).toBe(403);
    }

    expect(rechecks()).toBe(0);
    await window.fetch(new Request(assetUrl('images/a.png')));
    expect(rechecks()).toBe(1);
  });

  test.each([
    { miss: 'misses the file', body: ASSET_MISS, type: JSON_MEDIA_TYPE },
    { miss: 'misses the route', body: ROUTE_MISS, type: JSON_MEDIA_TYPE },
  ])(
    'a file save refused with the hidden-brain 404 asks for an access recheck, a save that $miss does not',
    async ({ body, type }) => {
      const network = stubNetwork(answering(404, body, type));
      uninstall = installOfflineAssetFallback();
      const rechecks = countAccessRechecks();
      holdClock();

      expect(await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 })).toBe(
        'failed',
      );
      await refusalReadsSettled();
      expect(rechecks()).toBe(0);

      network(refusingHiddenBrain);
      expect(await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 })).toBe(
        'failed',
      );
      await vi.waitFor(() => expect(rechecks()).toBe(1));
    },
  );

  test('a file save refused while an access check is already running asks for another check once that one ends', async () => {
    stubNetwork(() => new Response('Project access denied', { status: 403 }));
    uninstall = installOfflineAssetFallback();
    const held: PromiseWithResolvers<void>[] = [];
    onTestFinished(() => {
      for (const check of held) check.resolve();
    });
    onTestFinished(
      registerBrainAccessRecheck(() => {
        const check = Promise.withResolvers<void>();
        held.push(check);
        return check.promise;
      }),
    );
    const earlier = recheckBrainAccess();
    expect(held).toHaveLength(1);

    expect(await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 })).toBe(
      'failed',
    );
    held[0]?.resolve();
    await earlier;

    await vi.waitFor(() => expect(held).toHaveLength(2));
  });

  test('a file save refused after another brain is shown asks for no access recheck', async () => {
    const answers: PromiseWithResolvers<Response>[] = [];
    stubNetwork(() => {
      const answer = Promise.withResolvers<Response>();
      answers.push(answer);
      return answer.promise;
    });
    uninstall = installOfflineAssetFallback();
    const rechecks = countAccessRechecks();
    const saving = saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    await vi.waitFor(() => expect(answers).toHaveLength(1));

    switchBrainScope({ brainPath: `/brains/${OTHER_CLOUD_BRAIN}` });
    showCloudBrain('usr_1', OTHER_CLOUD_BRAIN);
    answers[0]?.resolve(new Response('Project access denied', { status: 403 }));

    expect(await saving).toBe('failed');
    expect(rechecks()).toBe(0);
    const refused = saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]?.resolve(new Response('Project access denied', { status: 403 }));
    expect(await refused).toBe('failed');
    expect(rechecks()).toBe(1);
  });

  test('a failed fetch for another version of a saved file fails as the network failure it is', async () => {
    window.fetch = vi.fn(async (input: RequestInfo | URL) => bytesResponse(input)) as typeof fetch;
    await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    window.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    uninstall = installOfflineAssetFallback();

    await expect(window.fetch(assetUrl('images/a.png', { version: 'sha-2' }))).rejects.toThrow(
      'Failed to fetch',
    );
    expect(await listOfflineAssets()).toEqual(new Map([['images/a.png', 'sha-1']]));
  });

  test('a failed fetch that names another brain or another server is never answered from the shown brain saved copy', async () => {
    window.fetch = vi.fn(async (input: RequestInfo | URL) => bytesResponse(input)) as typeof fetch;
    await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    window.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    uninstall = installOfflineAssetFallback();

    for (const url of [
      assetUrl('images/a.png', { version: 'sha-1', brain: OTHER_CLOUD_BRAIN }),
      `/v1/brains/${OTHER_CLOUD_BRAIN}/assets/download?path=images%2Fa.png&etag=sha-1`,
      `https://app.openknowledge.com/v1/brains/${OTHER_CLOUD_BRAIN}/assets/download?path=images%2Fa.png`,
      `/v1/brains/local/assets/download?path=images%2Fa.png&openknowledge-brain-id=${OTHER_CLOUD_BRAIN}`,
      `/v1/brains/${CLOUD_BRAIN}/assets/download?path=images%2Fa.png&openknowledge-brain-id=${OTHER_CLOUD_BRAIN}`,
      `/v1/brains/local/assets/download?path=images%2Fa.png&openknowledge-brain-id=${CLOUD_BRAIN}&openknowledge-brain-id=${OTHER_CLOUD_BRAIN}`,
      '/v1/workspaces/acme/brains/handbook/assets/download?path=images%2Fa.png',
      'https://other.example/v1/brains/local/assets/download?path=images%2Fa.png&etag=sha-1',
      `https://other.example/v1/brains/${CLOUD_BRAIN}/assets/download?path=images%2Fa.png&etag=sha-1`,
    ]) {
      await expect(window.fetch(url), url).rejects.toThrow('Failed to fetch');
    }
    expect(
      new Uint8Array(await (await window.fetch(assetUrl('images/a.png'))).arrayBuffer()),
    ).toEqual(PNG);
  });

  test("on a device brain, a failed fetch is answered only for the brain its asset link names, on that brain's server", async () => {
    const shownId = crypto.randomUUID();
    enterBrain({
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(shownId)) },
      server: 'http://127.0.0.1:47321',
    });
    window.fetch = vi.fn(async (input: RequestInfo | URL) => bytesResponse(input)) as typeof fetch;
    await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    window.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    uninstall = installOfflineAssetFallback();

    const answered = await window.fetch(
      `http://127.0.0.1:47321/v1/brains/${shownId}/assets/download?path=images%2Fa.png&etag=sha-1`,
    );
    expect(new Uint8Array(await answered.arrayBuffer())).toEqual(PNG);
    await expect(
      window.fetch(
        `http://127.0.0.1:47321/v1/brains/${crypto.randomUUID()}/assets/download?path=images%2Fa.png&etag=sha-1`,
      ),
    ).rejects.toThrow('Failed to fetch');
    for (const url of [
      `https://other.example/v1/brains/${shownId}/assets/download?path=images%2Fa.png&etag=sha-1`,
      `http://127.0.0.1:1/v1/brains/${shownId}/assets/download?path=images%2Fa.png&etag=sha-1`,
      'https://other.example/v1/brains/local/assets/download?path=images%2Fa.png&etag=sha-1',
    ]) {
      await expect(window.fetch(url), url).rejects.toThrow('Failed to fetch');
    }
  });

  test('a saved copy read by URL answers only for the shown brain and the version asked for', async () => {
    window.fetch = vi.fn(async (input: RequestInfo | URL) => bytesResponse(input)) as typeof fetch;
    await saveOfflineAsset({ path: 'docs/report.pdf', version: 'sha-1', size: 4 });

    for (const url of [
      assetUrl('docs/report.pdf', { version: 'sha-1' }),
      assetUrl('docs/report.pdf'),
    ]) {
      const saved = await readOfflineAssetForUrl(url);
      expect(saved).not.toBeNull();
      expect(new Uint8Array(await (saved as Blob).arrayBuffer())).toEqual(PNG);
    }
    expect(
      await readOfflineAssetForUrl(assetUrl('docs/report.pdf', { version: 'sha-2' })),
    ).toBeNull();
    expect(
      await readOfflineAssetForUrl(
        assetUrl('docs/report.pdf', { version: 'sha-1', brain: OTHER_CLOUD_BRAIN }),
      ),
    ).toBeNull();
  });

  test('a download made while the network is down never stores the old copy as new', async () => {
    window.fetch = vi.fn(async (input: RequestInfo | URL) => bytesResponse(input)) as typeof fetch;
    await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    window.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    uninstall = installOfflineAssetFallback();

    expect(await saveOfflineAsset({ path: 'images/a.png', version: 'sha-2', size: 4 })).toBe(
      'failed',
    );
    expect(await listOfflineAssets()).toEqual(new Map([['images/a.png', 'sha-1']]));
  });

  test('an image that fails to load while the network is unreachable is probed, then shows the saved copy instead', async () => {
    const network = stubNetwork(served);
    await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    const probes: {
      url: string;
      method: string;
      range: string | null;
      delivery: string | null;
      shown: string | null;
    }[] = [];
    const src = assetUrl('images/a.png', { version: 'sha-1' });
    let image: HTMLImageElement | null = null;
    network((input, init) => {
      probes.push({
        url: String(input),
        method: new Request(input, init).method,
        range: new Headers(init?.headers).get('range'),
        delivery: new Headers(init?.headers).get('openknowledge-asset-delivery'),
        shown: image?.getAttribute('src') ?? null,
      });
      return unreachable(input, init);
    });
    uninstall = installOfflineAssetFallback();
    image = showImage(src);

    image.dispatchEvent(new Event('error'));

    await vi.waitFor(() => expect(image?.getAttribute('src')).toBe('blob:saved-asset'));
    expect(probes).toEqual([
      {
        url: new URL(src, window.location.href).href,
        method: 'GET',
        range: 'bytes=0-0',
        delivery: 'bytes',
        shown: src,
      },
    ]);
  });

  test('an aborted asset request rejects instead of answering from the saved copy', async () => {
    window.fetch = vi.fn(async (input: RequestInfo | URL) => bytesResponse(input)) as typeof fetch;
    await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    window.fetch = vi.fn(async () => {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }) as typeof fetch;
    uninstall = installOfflineAssetFallback();

    await expect(
      window.fetch(assetUrl('images/a.png', { version: 'sha-1' }), { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('a saved SVG is shown from a data URL, never a same-origin blob URL', async () => {
    const network = stubNetwork((input) =>
      servedFrom(
        String(input),
        new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', {
          status: 200,
          headers: { 'content-type': 'image/svg+xml' },
        }),
      ),
    );
    await saveOfflineAsset({ path: 'images/logo.svg', version: 'sha-1', size: 40 });
    network(unreachable);
    uninstall = installOfflineAssetFallback();
    const image = showImage(assetUrl('images/logo.svg', { version: 'sha-1' }));

    image.dispatchEvent(new Event('error'));

    await vi.waitFor(() =>
      expect(image.getAttribute('src')?.startsWith('data:image/svg+xml')).toBe(true),
    );
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test('an image with no saved copy is left alone and its error reaches its own listeners', async () => {
    stubNetwork(unreachable);
    uninstall = installOfflineAssetFallback();
    const src = assetUrl('images/missing.png');
    const image = showImage(src);
    const delivered = redeliveredErrors(image);

    image.dispatchEvent(new Event('error'));

    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered).toEqual([src]);
  });

  test('an image whose link names another version is not shown from the saved copy and its error reaches its own listeners', async () => {
    const network = stubNetwork(served);
    await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    network(unreachable);
    uninstall = installOfflineAssetFallback();
    const src = assetUrl('images/a.png', { version: 'sha-2' });
    const image = showImage(src);
    const delivered = redeliveredErrors(image);

    image.dispatchEvent(new Event('error'));

    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered).toEqual([src]);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test.each([
    {
      link: 'another brain',
      src: assetUrl('images/a.png', { version: 'sha-1', brain: OTHER_CLOUD_BRAIN }),
    },
    {
      link: 'a server that serves neither this page nor the shown brain',
      src: onClosedPort(assetUrl('images/a.png', { version: 'sha-1' })),
    },
  ])(
    'an image whose link names $link is never probed and its own listeners get its error at once',
    async ({ src }) => {
      const network = stubNetwork(served);
      await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
      const probes: string[] = [];
      network((input, init) => {
        probes.push(String(input));
        return unreachable(input, init);
      });
      uninstall = installOfflineAssetFallback();
      const image = showImage(src);
      const delivered = redeliveredErrors(image);

      image.dispatchEvent(new Event('error'));

      expect(delivered).toEqual([src]);
      expect(probes).toEqual([]);
      expect(image.getAttribute('src')).toBe(src);
      expect(URL.createObjectURL).not.toHaveBeenCalled();
    },
  );

  test.each([
    { refusal: '401', status: 401, body: 'Project authentication required', type: undefined },
    { refusal: '403', status: 403, body: 'Project access denied', type: undefined },
    {
      refusal: 'the /v1 JSON 404 for a hidden brain',
      status: 404,
      body: HIDDEN_BRAIN_REFUSAL,
      type: 'application/json',
    },
  ])(
    'an image the server refuses with $refusal keeps its failed source, its error reaches its own listeners and an access recheck is asked for',
    async ({ status, body, type }) => {
      const network = stubNetwork(served);
      await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
      network(answering(status, body, type));
      uninstall = installOfflineAssetFallback();
      const rechecks = countAccessRechecks();
      const src = assetUrl('images/a.png', { version: 'sha-1' });
      const image = showImage(src);
      const delivered = redeliveredErrors(image);

      image.dispatchEvent(new Event('error'));

      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      await vi.waitFor(() => expect(rechecks()).toBe(1));
      expect(delivered).toEqual([src]);
      expect(image.getAttribute('src')).toBe(src);
      expect(URL.createObjectURL).not.toHaveBeenCalled();
    },
  );

  test.each([
    { answer: '200', status: 200, body: 'answer', type: 'image/png' },
    { answer: '206', status: 206, body: 'answer', type: 'image/png' },
    { answer: 'a missing-path 404', status: 404, body: 'Not found', type: undefined },
    {
      answer: 'a missing-version 404',
      status: 404,
      body: ASSET_MISS,
      type: 'application/json',
    },
  ])(
    'an image whose source the server answers with $answer is not masked by the saved copy and asks for no access recheck',
    async ({ status, body, type }) => {
      const network = stubNetwork(served);
      await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
      network(answering(status, body, type));
      uninstall = installOfflineAssetFallback();
      const rechecks = countAccessRechecks();
      holdClock();
      const src = assetUrl('images/a.png', { version: 'sha-1' });
      const image = showImage(src);
      const delivered = redeliveredErrors(image);

      image.dispatchEvent(new Event('error'));

      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      await refusalReadsSettled();
      expect(delivered).toEqual([src]);
      expect(image.getAttribute('src')).toBe(src);
      expect(URL.createObjectURL).not.toHaveBeenCalled();
      expect(rechecks()).toBe(0);
      network(refusingHiddenBrain);
      const refused = showImage(assetUrl('images/a.png'));
      const refusedErrors = redeliveredErrors(refused);
      refused.dispatchEvent(new Event('error'));
      await vi.waitFor(() => expect(refusedErrors).toHaveLength(1));
      await vi.waitFor(() => expect(rechecks()).toBe(1));
    },
  );

  test('an image whose source changes while its probe is pending keeps the newer source and gets no late error', async () => {
    const network = stubNetwork(served);
    await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    const probed = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<Response>();
    network(() => {
      probed.resolve();
      return answer.promise;
    });
    uninstall = installOfflineAssetFallback();
    const rechecks = countAccessRechecks();
    const image = showImage(assetUrl('images/a.png', { version: 'sha-1' }));
    const lateErrors = redeliveredErrors(image);
    image.dispatchEvent(new Event('error'));
    await probed.promise;

    image.src = PIXEL;
    answer.resolve(new Response('Project access denied', { status: 403 }));

    await vi.waitFor(() => expect(rechecks()).toBe(1));
    expect(image.getAttribute('src')).toBe(PIXEL);
    expect(lateErrors).toEqual([]);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test.each([
    {
      link: 'names the brain shown before',
      src: assetUrl('images/a.png', { version: 'sha-1' }),
      showAnotherBrain: () => showCloudBrain('usr_1', OTHER_CLOUD_BRAIN),
    },
    {
      link: 'names no brain',
      src: '/v1/brains/local/assets/download?path=images%2Fa.png&etag=sha-1',
      showAnotherBrain: () => {
        switchBrainScope({ brainPath: `/brains/${OTHER_CLOUD_BRAIN}` });
        showCloudBrain('usr_1', OTHER_CLOUD_BRAIN);
      },
    },
  ])(
    'an image whose link $link, refused after another brain is shown, asks for no access recheck',
    async ({ src, showAnotherBrain }) => {
      const network = stubNetwork(served);
      await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
      const probed = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<Response>();
      network(() => {
        probed.resolve();
        return answer.promise;
      });
      uninstall = installOfflineAssetFallback();
      const rechecks = countAccessRechecks();
      const image = showImage(src);
      const delivered = redeliveredErrors(image);
      image.dispatchEvent(new Event('error'));
      await probed.promise;

      showAnotherBrain();
      answer.resolve(new Response('Project access denied', { status: 403 }));

      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      expect(rechecks()).toBe(0);
      network(answering(403, 'Project access denied'));
      const refused = showImage(assetUrl('images/a.png', { brain: OTHER_CLOUD_BRAIN }));
      const refusedErrors = redeliveredErrors(refused);
      refused.dispatchEvent(new Event('error'));
      await vi.waitFor(() => expect(refusedErrors).toHaveLength(1));
      expect(rechecks()).toBe(1);
    },
  );

  test('an image whose probe never answers shows the saved copy once the probe deadline passes and the probe is abandoned', async () => {
    const network = stubNetwork(served);
    await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    const probed = Promise.withResolvers<RequestInit | undefined>();
    network((_input, init) => {
      probed.resolve(init);
      return new Promise<Response>(() => {});
    });
    uninstall = installOfflineAssetFallback();
    holdClock();
    const image = showImage(assetUrl('images/a.png', { version: 'sha-1' }));
    image.dispatchEvent(new Event('error'));
    const probe = await probed.promise;

    vi.advanceTimersToNextTimer();

    await vi.waitFor(() => expect(image.getAttribute('src')).toBe('blob:saved-asset'));
    expect(probe?.signal?.aborted).toBe(true);
  });

  test('an image with no saved copy whose probe never answers gets its error back once the probe deadline passes', async () => {
    const probed = Promise.withResolvers<void>();
    stubNetwork(() => {
      probed.resolve();
      return new Promise<Response>(() => {});
    });
    uninstall = installOfflineAssetFallback();
    holdClock();
    const src = assetUrl('images/missing.png');
    const image = showImage(src);
    const delivered = redeliveredErrors(image);
    image.dispatchEvent(new Event('error'));
    await probed.promise;

    vi.advanceTimersToNextTimer();

    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered).toEqual([src]);
  });

  test('an image refused with the hidden-brain 404 whose body never arrives is not shown from the saved copy, and the body read is given up without an access recheck', async () => {
    const network = stubNetwork(served);
    await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    const body = heldBody();
    const probed = Promise.withResolvers<RequestInit | undefined>();
    network((_input, init) => {
      probed.resolve(init);
      return hiddenBrainRefusal(body.stream);
    });
    uninstall = installOfflineAssetFallback();
    const rechecks = countAccessRechecks();
    holdClock();
    const src = assetUrl('images/a.png', { version: 'sha-1' });
    const image = showImage(src);
    const delivered = redeliveredErrors(image);
    image.dispatchEvent(new Event('error'));
    const probe = await probed.promise;
    await body.pulled;

    vi.advanceTimersToNextTimer();

    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    await body.cancelled;
    await vi.waitFor(() => expect(probe?.signal?.aborted).toBe(true));
    expect(delivered).toEqual([src]);
    expect(image.getAttribute('src')).toBe(src);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(rechecks()).toBe(0);
  });

  test.each([
    {
      ending: 'the refusal body',
      end: (body: ReturnType<typeof heldBody>) => body.finish(HIDDEN_BRAIN_REFUSAL),
      rechecked: 1,
    },
    {
      ending: 'a failed read',
      end: (body: ReturnType<typeof heldBody>) => body.fail(),
      rechecked: 0,
    },
  ])(
    'an image refused with the hidden-brain 404 gets its error back before the body arrives, and a body that ends in $ending decides the access recheck',
    async ({ end, rechecked }) => {
      const network = stubNetwork(served);
      await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
      const body = heldBody();
      const probed = Promise.withResolvers<RequestInit | undefined>();
      network((_input, init) => {
        probed.resolve(init);
        return hiddenBrainRefusal(body.stream);
      });
      uninstall = installOfflineAssetFallback();
      const rechecks = countAccessRechecks();
      const src = assetUrl('images/a.png', { version: 'sha-1' });
      const image = showImage(src);
      const delivered = redeliveredErrors(image);
      image.dispatchEvent(new Event('error'));
      const probe = await probed.promise;

      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      expect(rechecks()).toBe(0);
      expect(probe?.signal?.aborted).toBe(false);
      end(body);

      await vi.waitFor(() => expect(probe?.signal?.aborted).toBe(true));
      expect(rechecks()).toBe(rechecked);
      expect(delivered).toEqual([src]);
      expect(image.getAttribute('src')).toBe(src);
      expect(URL.createObjectURL).not.toHaveBeenCalled();
    },
  );

  test('an image on its brain server, on another origin, whose server answers but does not admit this page is not masked by the saved copy', async () => {
    const src = onAnotherOrigin(assetUrl('images/a.png', { version: 'sha-1' }));
    showCloudBrain('usr_1', CLOUD_BRAIN, cloudServerOf(src));
    stubNetwork(served);
    await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    await commands.servePathBytes({
      pathname: `/v1/brains/${CLOUD_BRAIN}/assets/download`,
      contentType: 'application/octet-stream',
      body: 'unavailable',
      headers: { 'access-control-allow-origin': SERVER },
    });
    onTestFinished(() => commands.stopServingPathBytes());
    window.fetch = realFetch;
    uninstall = installOfflineAssetFallback();

    const image = showImage(src);
    const delivered = redeliveredErrors(image);

    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered).toEqual([src]);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test('an image on its brain server, on another origin, that cannot be reached shows the saved copy', async () => {
    const closed = new URL(onAnotherOrigin(assetUrl('images/a.png', { version: 'sha-1' })));
    closed.port = '1';
    showCloudBrain('usr_1', CLOUD_BRAIN, cloudServerOf(closed.href));
    stubNetwork(served);
    await saveOfflineAsset({ path: 'images/a.png', version: 'sha-1', size: 4 });
    window.fetch = realFetch;
    uninstall = installOfflineAssetFallback();

    const image = showImage(closed.href);

    await vi.waitFor(() => expect(image.getAttribute('src')).toBe('blob:saved-asset'));
  });

  test('a download the server redirected to a newer version is saved under the version it holds', async () => {
    const newer = new Uint8Array([137, 80, 78, 71, 2]);
    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const current = new URL(String(input), window.location.href);
      current.searchParams.set('etag', '"sha256-b"');
      return bytesResponse(current.href, newer);
    }) as typeof fetch;

    expect(await saveOfflineAsset({ path: 'images/a.png', version: '"sha256-a"', size: 4 })).toBe(
      'cached',
    );

    expect(await listOfflineAssets()).toEqual(new Map([['images/a.png', '"sha256-b"']]));
    expect(
      new Uint8Array(
        await ((await readOfflineAssetForUrl(bareAssetUrl('images/a.png'))) as Blob).arrayBuffer(),
      ),
    ).toEqual(newer);
  });

  test('once the saved copy changes version, an image that fails to load shows the new bytes, not the copy shown before', async () => {
    const created: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      created.push(blob as Blob);
      return `blob:saved-${created.length}`;
    });
    const second = new Uint8Array([137, 80, 78, 71, 2]);
    let current = PNG;
    const online: NetworkAnswer = (input) => bytesResponse(input, current);
    const network = stubNetwork(online);
    await saveOfflineAsset({ path: 'images/a.png', version: '"sha256-a"', size: 4 });
    uninstall = installOfflineAssetFallback();
    const shownFrom = async (src: string) => {
      network(unreachable);
      const image = showImage(src);
      image.dispatchEvent(new Event('error'));
      await vi.waitFor(() => expect(image.getAttribute('src')).toMatch(/^blob:/));
      return image.getAttribute('src');
    };
    expect(await shownFrom(assetUrl('images/a.png', { version: '"sha256-a"' }))).toBe(
      'blob:saved-1',
    );

    current = second;
    network(online);
    await saveOfflineAsset({ path: 'images/a.png', version: '"sha256-b"', size: 5 });

    expect(await shownFrom(assetUrl('images/a.png', { version: '"sha256-b"' }))).toBe(
      'blob:saved-2',
    );
    expect(new Uint8Array(await (created[1] as Blob).arrayBuffer())).toEqual(second);
  });

  test('a saved copy replaced by a newer version releases its old object URL once no image shows it', async () => {
    let created = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      created += 1;
      return `blob:replaced-${created}`;
    });
    const revoked: string[] = [];
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
      if (url.startsWith('blob:replaced-')) revoked.push(url);
    });
    let current = PNG;
    const online: NetworkAnswer = (input) => bytesResponse(input, current);
    const network = stubNetwork(online);
    await saveOfflineAsset({ path: 'images/r.png', version: '"sha256-r1"', size: 4 });
    uninstall = installOfflineAssetFallback();
    const shownFrom = async (src: string) => {
      network(unreachable);
      const image = showImage(src);
      image.dispatchEvent(new Event('error'));
      await vi.waitFor(() => expect(image.getAttribute('src')).toMatch(/^blob:/));
      return image;
    };
    const first = await shownFrom(assetUrl('images/r.png', { version: '"sha256-r1"' }));
    expect(first.getAttribute('src')).toBe('blob:replaced-1');

    current = new Uint8Array([137, 80, 78, 71, 3]);
    network(online);
    await saveOfflineAsset({ path: 'images/r.png', version: '"sha256-r2"', size: 5 });
    const second = await shownFrom(assetUrl('images/r.png', { version: '"sha256-r2"' }));
    expect(second.getAttribute('src')).toBe('blob:replaced-2');
    expect(revoked).toEqual([]);

    first.remove();
    const third = await shownFrom(assetUrl('images/r.png', { version: '"sha256-r2"' }));

    expect(third.getAttribute('src')).toBe('blob:replaced-2');
    expect(revoked).toEqual(['blob:replaced-1']);
  });
});
