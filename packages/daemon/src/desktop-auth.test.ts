import type { CloudTokenResult } from '@inkeep/openknowledge-core/server';
import { describe, expect, test, vi } from 'vitest';
import { createDesktopAuthHeaders, createDesktopTransport } from './desktop-auth.ts';
import { DaemonAuthenticationError } from './transport.ts';

const brainUrl = 'https://cloud.example.com/projects/11111111-1111-4111-8111-111111111111';

describe('Desktop account broker', () => {
  test('requests the current brain token for every operation', async () => {
    let token = 'first';
    const requestToken = vi.fn(
      async (): Promise<CloudTokenResult> => ({
        kind: 'token',
        token,
        expiresAt: 2000,
      }),
    );
    const headers = await createDesktopAuthHeaders(`${brainUrl}/document`, {
      home: '/isolated',
      now: () => 1000,
      requestToken,
    });
    expect(await headers()).toEqual({ Authorization: 'Bearer first' });
    token = 'renewed';
    expect(await headers()).toEqual({ Authorization: 'Bearer renewed' });
    expect(requestToken).toHaveBeenCalledWith('/isolated', 'https://cloud.example.com/v1/mcp');
    expect(requestToken).toHaveBeenCalledTimes(2);
  });

  test('distinguishes sign-out from a temporary broker outage', async () => {
    for (const kind of ['signed-out', 'unavailable', 'timeout', 'invalid-response'] as const) {
      const headers = await createDesktopAuthHeaders(brainUrl, {
        requestToken: async () => ({ kind }),
      });
      if (kind === 'signed-out') await expect(headers()).rejects.toThrow(DaemonAuthenticationError);
      else {
        await expect(headers()).rejects.not.toBeInstanceOf(DaemonAuthenticationError);
        await expect(headers()).rejects.toThrow(kind);
      }
    }
  });

  test('a sandbox-denied connection to the app says it was denied and nothing was sent', async () => {
    const headers = await createDesktopAuthHeaders(brainUrl, {
      requestToken: async () => ({ kind: 'blocked' }),
    });
    await expect(headers()).rejects.toThrow(/denied.*nothing was sent.*allow it to reach the app/);
    await expect(headers()).rejects.not.toThrow(/this command/);
  });

  test('an unsafe sign-in socket is reported without retry advice', async () => {
    const headers = await createDesktopAuthHeaders(brainUrl, {
      requestToken: async () => ({ kind: 'permission-denied' }),
    });
    await expect(headers()).rejects.toThrow(/safety check/);
    await expect(headers()).rejects.not.toThrow(/retry/i);
  });

  test.each([
    { token: 'expired', expiresAt: 1000 },
    { token: 'bad\ninjected', expiresAt: 2000 },
    { token: '', expiresAt: 2000 },
  ])('refuses expired or unsafe broker credentials', async (token) => {
    const headers = await createDesktopAuthHeaders(brainUrl, {
      now: () => 1000,
      requestToken: async () => ({ kind: 'token', ...token }),
    });
    await expect(headers()).rejects.toThrow('invalid or expired');
  });

  test('invalidates a rejected token without replaying a write, and preserves 403', async () => {
    const rejectToken = vi.fn(async () => true);
    const fetchImpl = vi.fn(async () => new Response('', { status: 401 }));
    const transport = await createDesktopTransport(brainUrl, {
      home: '/isolated',
      now: () => 1000,
      fetchImpl,
      rejectToken,
      requestToken: async () => ({ kind: 'token', token: 'refused', expiresAt: 2000 }),
    });
    await expect(
      transport.fetch(`${brainUrl}/v1/brains/11111111-1111-4111-8111-111111111111/documents`, {
        method: 'POST',
      }),
    ).rejects.toThrow(DaemonAuthenticationError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(rejectToken).toHaveBeenCalledWith(
      '/isolated',
      'https://cloud.example.com/v1/mcp',
      'refused',
    );
    fetchImpl.mockResolvedValueOnce(new Response('', { status: 403 }));
    expect(
      (await transport.fetch(`${brainUrl}/v1/brains/11111111-1111-4111-8111-111111111111/files`))
        .status,
    ).toBe(403);
    expect(rejectToken).toHaveBeenCalledTimes(1);
  });

  test('refuses non-project and insecure remote URLs before requesting credentials', async () => {
    const requestToken = vi.fn(async (): Promise<CloudTokenResult> => ({ kind: 'signed-out' }));
    for (const url of [
      'http://cloud.example.com/projects/11111111-1111-4111-8111-111111111111',
      'https://cloud.example.com',
      'https://user:secret@cloud.example.com/projects/11111111-1111-4111-8111-111111111111',
    ]) {
      await expect(createDesktopAuthHeaders(url, { requestToken })).rejects.toThrow(
        DaemonAuthenticationError,
      );
    }
    expect(requestToken).not.toHaveBeenCalled();
  });
});
