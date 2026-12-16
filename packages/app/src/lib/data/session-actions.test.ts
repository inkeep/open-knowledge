import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { MutationObserver, QueryClient } from '@tanstack/react-query';
import { afterEach, expect, test, vi } from 'vitest';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { type AccountSession, endAccountSessionsOptions } from './session-actions';

afterEach(() => {
  vi.unstubAllGlobals();
});

test('ending a session answered 503 under a code this build does not know, without Retry-After, is not sent again', async () => {
  vi.stubGlobal('window', { location: { origin: 'https://cloud.example.test' } });
  const send = vi.fn<typeof fetch>(async () =>
    publicApiError(503, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', 'A_CODE_THIS_BUILD_DOES_NOT_KNOW'),
  );
  const accountApi = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: send,
  });
  const session = { id: 'session-one' } as AccountSession;

  await expect(
    new MutationObserver(
      new QueryClient(),
      endAccountSessionsOptions({ accountApi }, 'user-one'),
    ).mutate([session]),
  ).rejects.toThrow();
  expect(send).toHaveBeenCalledOnce();
});

test('ending a session whose answer was lost asks again, which ends it', async () => {
  vi.stubGlobal('window', { location: { origin: 'https://cloud.example.test' } });
  const send = vi
    .fn<typeof fetch>()
    .mockImplementationOnce(async () => {
      throw new TypeError('Failed to fetch');
    })
    .mockImplementationOnce(async () =>
      publicApiError(404, 'NOT_FOUND', 'Session not found', { resource: 'session' }),
    );
  const accountApi = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: send,
  });
  const session = { id: 'session-one' } as AccountSession;

  await expect(
    new MutationObserver(
      new QueryClient(),
      endAccountSessionsOptions({ accountApi }, 'user-one'),
    ).mutate([session]),
  ).resolves.toEqual([session]);
  expect(send).toHaveBeenCalledTimes(2);
});
