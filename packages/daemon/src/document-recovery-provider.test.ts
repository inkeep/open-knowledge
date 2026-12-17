import { afterEach, expect, test, vi } from 'vitest';
import { discoverDocumentRecoveryProvider } from './document-recovery-provider.ts';
import { createAuthenticatedTransport, DaemonAuthenticationError } from './transport.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function useFakeDeadlines() {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const deadline = new AbortController();
    setTimeout(
      () => deadline.abort(new DOMException('The operation timed out.', 'TimeoutError')),
      ms,
    );
    return deadline.signal;
  });
}

function pacedBehindOtherBrains(queueMs: number, fetch: typeof globalThis.fetch) {
  return createAuthenticatedTransport(
    'https://cloud.test/brains/p1',
    async () => ({}),
    fetch,
    undefined,
    undefined,
    undefined,
    {
      wait: () => new Promise((resolve) => setTimeout(resolve, queueMs)),
      deferUntil: () => {},
    },
  );
}

test('a server that answers the brain server read owns document identity', async () => {
  expect(
    await discoverDocumentRecoveryProvider('https://provider.invalid/projects/p1', {
      fetch: async (url) => {
        expect(String(url)).toBe('https://provider.invalid/brains/p1/v1/brains/p1/server');
        return Response.json({ serverInstanceId: 'server' });
      },
    }),
  ).toEqual({ kind: 'supported' });
});

test.each([401, 403])('provider status %s preserves authentication failure', async (status) => {
  await expect(
    discoverDocumentRecoveryProvider('https://provider.invalid/projects/p1', {
      fetch: async () => new Response(null, { status }),
    }),
  ).rejects.toBeInstanceOf(DaemonAuthenticationError);
});

test.each([
  ['an unavailable provider', async () => new Response(null, { status: 503 })],
  ['a provider without the read', async () => new Response(null, { status: 404 })],
  [
    'an unreachable provider',
    async () => {
      throw new TypeError('fetch failed');
    },
  ],
])('%s cannot select local compatibility', async (_label, fetch) => {
  expect(
    await discoverDocumentRecoveryProvider('https://provider.invalid/projects/p1', { fetch }),
  ).toEqual({ kind: 'unknown', reason: 'unavailable' });
});

test('a paced folder that waits longer than the discovery deadline for its turn still reads the capability', async () => {
  useFakeDeadlines();
  const discovery = discoverDocumentRecoveryProvider(
    'https://cloud.test/brains/p1',
    pacedBehindOtherBrains(6_000, async () => Response.json({ serverInstanceId: 'server' })),
  );
  await vi.advanceTimersByTimeAsync(6_000);
  expect(await discovery).toEqual({ kind: 'supported' });
});

test('a paced read the server never answers after its turn ends unknown within the discovery deadline', async () => {
  useFakeDeadlines();
  let outcome: unknown;
  void discoverDocumentRecoveryProvider(
    'https://cloud.test/brains/p1',
    pacedBehindOtherBrains(6_000, (_input, init) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      return promise;
    }),
  ).then((answer) => {
    outcome = answer;
  });
  await vi.advanceTimersByTimeAsync(6_000 + 4_999);
  expect(outcome).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(outcome).toEqual({ kind: 'unknown', reason: 'unavailable' });
});
