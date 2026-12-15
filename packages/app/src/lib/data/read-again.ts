import type { InvalidateQueryFilters, Query, QueryClient } from '@tanstack/react-query';

function fetchEnded(client: QueryClient, query: Query): Promise<Query> {
  return new Promise((resolve) => {
    const stop = client.getQueryCache().subscribe((event) => {
      if (event.query !== query) return;
      if (event.type !== 'removed' && query.state.fetchStatus !== 'idle') return;
      stop();
      resolve(query);
    });
  });
}

export async function readAgain(
  client: QueryClient,
  filters: InvalidateQueryFilters,
): Promise<void> {
  const inFlight = client
    .getQueryCache()
    .findAll(filters)
    .filter((query) => query.state.fetchStatus !== 'idle')
    .map((query) => ({ query, fetch: query.promise }));
  const invalidated = client.invalidateQueries(filters);
  const reused = inFlight
    .filter(({ query, fetch }) => query.promise === fetch)
    .map(({ query }) => fetchEnded(client, query));
  await invalidated;
  await Promise.all(
    reused.map(async (ended) => {
      const query = await ended;
      await client.invalidateQueries({
        predicate: (candidate) => candidate === query,
        refetchType: filters.refetchType,
      });
    }),
  );
}
