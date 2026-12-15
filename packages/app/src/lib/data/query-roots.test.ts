import { brainKey, parseCloudServer, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { QueryClient, QueryObserver, type QueryObserverResult } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { SessionAnswer } from './clients/clients';
import { accountRoot, DEVICE_ROOT, endAccountRoots, SIGNED_IN_SESSION_KEY } from './query-roots';

function server(origin: string) {
  const parsed = parseCloudServer(origin);
  if (parsed === undefined) throw new Error(`not a Cloud server: ${origin}`);
  return parsed;
}

const ACCOUNT_A = { server: server('https://cloud.example'), accountId: 'account-a' };
const ACCOUNT_B = { server: server('https://other.example'), accountId: 'account-b' };

function deviceBrainKey() {
  const brainId = parseDeviceBrainId('11111111-2222-4333-8444-555555555555');
  if (brainId === undefined) throw new Error('not a brain id');
  return brainKey({ host: 'device', brainId });
}

const SIGNED_IN: SessionAnswer = { status: 'signed-in', account: ACCOUNT_A };

describe('a sign-out', () => {
  it('removes what every account root holds, and keeps what the device root holds', () => {
    const client = new QueryClient();
    const localSettings = [DEVICE_ROOT, 'ok-brain-settings', deviceBrainKey()];
    client.setQueryData([accountRoot(ACCOUNT_A), 'brain-settings'], 'settings of A');
    client.setQueryData([accountRoot(ACCOUNT_B), 'brain-settings'], 'settings of B');
    client.setQueryData(localSettings, 'settings on this computer');

    endAccountRoots(client);

    expect(client.getQueryData([accountRoot(ACCOUNT_A), 'brain-settings'])).toBeUndefined();
    expect(client.getQueryData([accountRoot(ACCOUNT_B), 'brain-settings'])).toBeUndefined();
    expect(client.getQueryData(localSettings)).toBe('settings on this computer');
  });

  it('stops a read in flight under an account root, and its late answer lands nowhere', async () => {
    const client = new QueryClient();
    const key = [accountRoot(ACCOUNT_A), 'workspaces'];
    const answer = Promise.withResolvers<string>();
    const requests: AbortSignal[] = [];
    const read = client
      .query({
        queryKey: key,
        queryFn: ({ signal }) => {
          requests.push(signal);
          return answer.promise;
        },
      })
      .catch(() => undefined);

    endAccountRoots(client);
    answer.resolve('workspaces of A');
    await read;

    expect(requests.map((signal) => signal.aborted)).toEqual([true]);
    expect(client.getQueryData(key)).toBeUndefined();
  });

  it('takes the signed-in answer away from what shows it, without reading the session again', () => {
    const client = new QueryClient();
    let sessionReads = 0;
    client.setQueryData(SIGNED_IN_SESSION_KEY, SIGNED_IN);
    const shown: QueryObserverResult<SessionAnswer>[] = [];
    const observer = new QueryObserver(client, {
      queryKey: SIGNED_IN_SESSION_KEY,
      queryFn: async () => {
        sessionReads += 1;
        return SIGNED_IN;
      },
      staleTime: Number.POSITIVE_INFINITY,
    });
    const stop = observer.subscribe((result) => shown.push(result));
    expect(observer.getCurrentResult().data).toEqual(SIGNED_IN);

    endAccountRoots(client);

    expect(shown.at(-1)).toMatchObject({ data: undefined, status: 'pending' });
    expect(observer.getCurrentResult()).toMatchObject({ data: undefined, status: 'pending' });
    expect(sessionReads).toBe(0);
    stop();
  });
});
