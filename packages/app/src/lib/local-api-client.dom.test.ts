import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

async function connectLocalApi(
  ...args: Parameters<typeof import('./local-api-client').connectLocalApi>
) {
  const { connectLocalApi: connect } = await import('./local-api-client');
  return connect(...args);
}

function stubFetch(answer: unknown) {
  const seen: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string, init: RequestInit) => {
      seen.push({ url: String(url), init });
      return Response.json(answer);
    }),
  );
  return seen;
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('connectLocalApi', () => {
  test('a browser tab calls the server that served it', async () => {
    const seen = stubFetch({ reconcileCount: 2 });
    const api = await connectLocalApi({ validation: 'full' });
    await expect(api?.metrics.reconciliation.get()).resolves.toEqual({ reconcileCount: 2 });
    expect(seen.map(({ url }) => url)).toEqual([
      `${window.location.origin}/v1/local/metrics/reconciliation`,
    ]);
  });

  test('a Cloud project page in the browser has no local server, since Cloud serves no local API', async () => {
    const seen = stubFetch([]);
    window.history.replaceState(null, '', '/projects/p-1/notes/readme');
    await expect(connectLocalApi({ validation: 'full' })).resolves.toBeUndefined();
    expect(seen).toEqual([]);
  });

  test('a keepalive client marks every request keepalive so it survives the page closing', async () => {
    const seen = stubFetch({ accepted: 1 });
    const api = await connectLocalApi({ validation: 'except-outputs', keepalive: true });
    await api?.clientLogs.submit({ entries: [{ level: 'info', message: 'bye' }] });
    expect(seen).toMatchObject([
      { url: `${window.location.origin}/v1/local/client-logs/submit`, init: { keepalive: true } },
    ]);
  });
});
