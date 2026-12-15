import { randomUUID } from 'node:crypto';
import {
  createPublicApiClient,
  listPublicApiProcedures,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { isForwardedPublicApiOperation } from './contract-operations.ts';

const ORIGIN = 'https://cloud.example';

async function addressesTheClientSends(
  call: (client: ReturnType<typeof createPublicApiClient>) => Promise<unknown>,
  brainWorkspace?: string,
): Promise<{ readonly method: string; readonly path: string }[]> {
  const sent: { method: string; path: string }[] = [];
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    origin: ORIGIN,
    token: () => 'token',
    ...(brainWorkspace === undefined ? {} : { projectWorkspace: brainWorkspace }),
    fetch: async (url, init) => {
      sent.push({ method: init.method ?? 'GET', path: new URL(String(url)).pathname });
      return new Response('{}', { headers: { 'content-type': 'application/json' } });
    },
  });
  await call(client).catch(() => undefined);
  return sent;
}

describe('the operations of the public API contract', () => {
  test('your settings and saved themes are not forwarded', () => {
    const procedures = listPublicApiProcedures(publicApiContract.me.settings);

    expect(procedures.length).toBeGreaterThan(0);
    for (const { route } of procedures) {
      expect(
        isForwardedPublicApiOperation(route.method, route.path.replace('{themeId}', 'saved-ocean')),
        route.operationId,
      ).toBe(false);
    }
  });

  test('match every path form the contract’s own client sends, a brain’s operation in its workspace form included', async () => {
    const brainId = randomUUID();
    const sent = [
      ...(await addressesTheClientSends((client) => client.me.get())),
      ...(await addressesTheClientSends((client) => client.brains.settings.get({ brainId }))),
      ...(await addressesTheClientSends(
        (client) => client.brains.settings.get({ brainId }),
        'acme',
      )),
    ];

    expect(sent).toEqual([
      { method: 'GET', path: '/v1/me' },
      { method: 'GET', path: `/v1/brains/${brainId}/settings` },
      { method: 'GET', path: `/v1/workspaces/acme/brains/${brainId}/settings` },
    ]);
    for (const { method, path } of sent)
      expect(isForwardedPublicApiOperation(method, path)).toBe(true);
  });

  test.each([
    ['a /v1 path the contract does not declare', 'GET', '/v1/me/deletion/preview'],
    ['an operation’s path with a method it does not declare', 'DELETE', '/v1/me'],
    ['an operation’s path with a segment more', 'GET', '/v1/me/extra'],
    ['an operation’s path with an empty parameter', 'GET', '/v1/brains//settings'],
    ['a HEAD of a read', 'HEAD', '/v1/me'],
    ['a path under /v1/local/', 'GET', '/v1/local/account'],
    [
      'the workspace form of a path no brain operation declares',
      'GET',
      '/v1/workspaces/acme/brains/one/nothing-here',
    ],
  ])('do not match %s', (_name, method, path) => {
    expect(isForwardedPublicApiOperation(method, path)).toBe(false);
  });
});
