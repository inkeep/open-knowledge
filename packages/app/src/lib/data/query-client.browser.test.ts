import { QueryClient, type QueryKey, QueryObserver } from '@tanstack/react-query';
import { afterEach, expect, test, vi } from 'vitest';
import { refreshReads } from './query-client';

const clients: QueryClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
});

async function watched(client: QueryClient, queryKey: QueryKey) {
  let fetches = 0;
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn: async () => {
      fetches += 1;
      return fetches;
    },
  });
  observer.subscribe(() => {});
  await observer.refetch();
  fetches = 0;
  return { fetches: () => fetches };
}

test('reads a list once when another stale read already covers its key', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  clients.push(client);
  const whole = ['invitations', { workspaceId: 'ws' }];
  const sent = ['invitations', { workspaceId: 'ws', sender: 'me' }];
  const other = ['members', { workspaceId: 'ws' }];
  const reads = {
    whole: await watched(client, whole),
    sent: await watched(client, sent),
    other: await watched(client, other),
  };

  refreshReads(client, [whole, sent, other, other]);
  await vi.waitFor(() => {
    expect(reads.whole.fetches()).toBe(1);
    expect(client.isFetching()).toBe(0);
  });

  expect({
    whole: reads.whole.fetches(),
    sent: reads.sent.fetches(),
    other: reads.other.fetches(),
  }).toEqual({ whole: 1, sent: 1, other: 1 });
});
