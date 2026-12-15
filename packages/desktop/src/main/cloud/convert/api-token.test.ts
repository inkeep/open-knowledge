import { describe, expect, it, vi } from 'vitest';
import { getConvertApiToken } from './api-token.ts';

const ORIGIN = 'https://cloud.example.com';
const BRAIN_ID = '11111111-2222-4333-8444-555555555555';
const BRAIN = `${ORIGIN}/projects/${BRAIN_ID}`;

describe('conversion brain authentication', () => {
  it('gets an API token from the shared account lifecycle without interactive sign-in', async () => {
    const apiToken = vi.fn(async () => ({
      kind: 'token' as const,
      token: {
        accessToken: 'api-token',
        expiresAt: 12345,
        clientId: 'native',
        issuer: 'https://accounts.example.com/auth',
      },
    }));
    await expect(
      getConvertApiToken({ projectUrl: BRAIN, frontDoor: { apiToken } }),
    ).resolves.toEqual({ accessToken: 'api-token', expiresAt: 12345 });
    expect(apiToken).toHaveBeenCalledExactlyOnceWith(ORIGIN, {
      interactive: false,
    });
  });

  it('preserves lifecycle failures instead of turning an outage into a sign-in request', async () => {
    const outage = new Error('Issuer unavailable');
    const apiToken = vi.fn(async () => {
      throw outage;
    });
    await expect(getConvertApiToken({ projectUrl: BRAIN, frontDoor: { apiToken } })).rejects.toBe(
      outage,
    );
    expect(apiToken).toHaveBeenCalledTimes(1);
  });

  it('requires sign-in only when the account owner returns no token', async () => {
    await expect(
      getConvertApiToken({
        projectUrl: BRAIN,
        frontDoor: { apiToken: async () => ({ kind: 'signed-out' as const }) },
      }),
    ).rejects.toMatchObject({ code: 'sign-in-required' });
  });

  it('refuses an invalid brain before requesting a token', async () => {
    const apiToken = vi.fn(async () => ({ kind: 'signed-out' as const }));
    await expect(
      getConvertApiToken({ projectUrl: `${ORIGIN}/v1`, frontDoor: { apiToken } }),
    ).rejects.toThrow('URL is invalid');
    expect(apiToken).not.toHaveBeenCalled();
  });
});
