import { expect, test } from 'vitest';
import { discoverDocumentRecoveryProvider } from './document-recovery-provider.ts';
import { DaemonAuthenticationError } from './transport.ts';

test.each([
  { identity: true, expected: { kind: 'supported' } },
  { identity: false, expected: { kind: 'unknown', reason: 'identity-not-owned' } },
  { identity: undefined, expected: { kind: 'unknown', reason: 'missing' } },
  { identity: 'true', expected: { kind: 'unknown', reason: 'invalid' } },
  { identity: null, expected: { kind: 'unknown', reason: 'invalid' } },
])(
  'provider identity capability $identity is reported explicitly',
  async ({ identity, expected }) => {
    expect(
      await discoverDocumentRecoveryProvider('https://provider.invalid/project', {
        fetch: async (url, init) => {
          expect(url).toBe('https://provider.invalid/project/api/server-info');
          expect(init?.redirect).toBe('error');
          return Response.json({ serverInstanceId: 'server', storeOwnsDocIdentity: identity });
        },
      }),
    ).toEqual(expected);
  },
);

test('an invalid server envelope cannot select local compatibility', async () => {
  expect(
    await discoverDocumentRecoveryProvider('https://provider.invalid', {
      fetch: async () => Response.json({ storeOwnsDocIdentity: false }),
    }),
  ).toEqual({ kind: 'unknown', reason: 'invalid' });
});

test.each([401, 403])('provider status %s preserves authentication failure', async (status) => {
  await expect(
    discoverDocumentRecoveryProvider('https://provider.invalid', {
      fetch: async () => new Response(null, { status }),
    }),
  ).rejects.toBeInstanceOf(DaemonAuthenticationError);
});

test('an unavailable provider cannot select local compatibility', async () => {
  expect(
    await discoverDocumentRecoveryProvider('https://provider.invalid', {
      fetch: async () => new Response(null, { status: 503 }),
    }),
  ).toEqual({ kind: 'unknown', reason: 'unavailable' });
});
