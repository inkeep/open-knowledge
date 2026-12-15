import { createPublicApiClient, type PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test, vi } from 'vitest';
import * as publicApi from '@/lib/public-api-client';
import { readWelcomeQuery, resolveWelcomeArrival } from './welcome';

const LOCATION = {
  origin: 'https://cloud.example.test',
  pathname: '/welcome',
  search: '',
  hash: '',
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test.each(['deadline', 'leaving the page'] as const)(
  '%s ends a stalled connection and prevents a late connection from requesting the account',
  async (reason) => {
    vi.useFakeTimers();
    const connected = Promise.withResolvers<PublicApiClient>();
    vi.spyOn(publicApi, 'connectPublicApi').mockReturnValue(connected.promise);
    const request = vi.fn(() => Promise.resolve(Response.json({})));
    const client = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: LOCATION.origin,
      validation: 'except-outputs',
      fetch: request,
    });
    await client.me.get(undefined);
    expect(request).toHaveBeenCalledOnce();
    request.mockClear();
    const controller = new AbortController();
    const arrival = resolveWelcomeArrival(LOCATION, readWelcomeQuery(''), controller.signal);
    if (reason === 'deadline') await vi.advanceTimersByTimeAsync(3_000);
    else controller.abort();
    await expect(arrival).resolves.toBeNull();
    connected.resolve(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(request).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  },
);

test('a completed arrival releases its deadline', async () => {
  vi.useFakeTimers();
  vi.spyOn(publicApi, 'connectPublicApi').mockResolvedValue(undefined);
  await expect(
    resolveWelcomeArrival(LOCATION, readWelcomeQuery(''), new AbortController().signal),
  ).resolves.toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});
