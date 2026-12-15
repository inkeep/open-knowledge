import { afterEach, describe, expect, test, vi } from 'vitest';
import type { FrontDoorAuth } from './cloud/front-door-auth.ts';
import {
  readUninstallAccountEmail,
  UninstallAccountEmailTimeout,
} from './uninstall-account-email.ts';

const ORIGIN = 'https://cloud.example.test';

type TokenAnswer = Awaited<ReturnType<FrontDoorAuth['apiToken']>>;
type TokenOptions = Parameters<FrontDoorAuth['apiToken']>[1];

const SIGNED_IN: TokenAnswer = {
  kind: 'token',
  token: {
    accessToken: 'synthetic-token',
    expiresAt: Date.now() + 3_600_000,
    clientId: 'ok-desktop',
    issuer: `${ORIGIN}/auth`,
  },
};

function harness(options: {
  readonly apiToken?: (origin: string, options: TokenOptions) => Promise<TokenAnswer>;
  readonly origin?: () => string | null;
  readonly me?: () => Response;
  readonly timeoutMs?: number;
}) {
  const requests: { url: string; authorization: string | null }[] = [];
  const tokenRequests: TokenOptions[] = [];
  const warnings: unknown[] = [];
  const read = () =>
    readUninstallAccountEmail({
      account: {
        apiToken: (origin, tokenOptions) => {
          tokenRequests.push(tokenOptions);
          return options.apiToken?.(origin, tokenOptions) ?? Promise.resolve(SIGNED_IN);
        },
      },
      origin: options.origin ?? (() => ORIGIN),
      fetch: async (url, init) => {
        requests.push({ url, authorization: new Headers(init.headers).get('authorization') });
        return (
          options.me?.() ??
          Response.json({ userId: 'reader', email: 'reader@example.test', name: 'Reader' })
        );
      },
      warn: (err) => warnings.push(err),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
  return { read, requests, tokenRequests, warnings };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('readUninstallAccountEmail', () => {
  test('reads the signed-in account email from the cloud with a non-interactive token', async () => {
    const { read, requests, tokenRequests } = harness({});

    expect(await read()).toBe('reader@example.test');
    expect(tokenRequests.map((request) => request.interactive)).toEqual([false]);
    expect(requests).toEqual([{ url: `${ORIGIN}/v1/me`, authorization: 'Bearer synthetic-token' }]);
  });

  test('signed out, it asks the cloud nothing and has no email', async () => {
    const { read, requests, warnings } = harness({
      apiToken: async () => ({ kind: 'signed-out' }),
    });

    expect(await read()).toBeUndefined();
    expect(requests).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test('with no cloud origin, it has no email', async () => {
    const { read, requests } = harness({ origin: () => null });

    expect(await read()).toBeUndefined();
    expect(requests).toEqual([]);
  });

  test('a cloud origin that cannot be resolved leaves the email out and is logged', async () => {
    const { read, tokenRequests, warnings } = harness({
      origin: () => {
        throw new TypeError('Invalid URL');
      },
    });

    expect(await read()).toBeUndefined();
    expect(tokenRequests).toEqual([]);
    expect(warnings).toEqual([expect.any(TypeError)]);
  });

  test('a failed profile read leaves the email out and is logged', async () => {
    const { read, warnings } = harness({ me: () => new Response('nope', { status: 503 }) });

    expect(await read()).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });

  test('a token request that never settles gives up at the deadline and cancels it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let tokenSignal: AbortSignal | undefined;
    const { read, requests, warnings } = harness({
      timeoutMs: 3_000,
      apiToken: (_origin, tokenOptions) => {
        tokenSignal = tokenOptions.signal;
        return new Promise<TokenAnswer>(() => {});
      },
    });

    const result = read();
    expect(tokenSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(await result).toBeUndefined();
    expect(tokenSignal?.aborted).toBe(true);
    expect(requests).toEqual([]);
    expect(warnings).toEqual([expect.any(UninstallAccountEmailTimeout)]);
  });
});
