import { expect, test } from 'vitest';
import { discoverDocumentRecoveryProvider } from './document-recovery-provider.ts';
import { DaemonAuthenticationError } from './transport.ts';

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
