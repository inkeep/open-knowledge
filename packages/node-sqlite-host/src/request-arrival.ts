import { AsyncLocalStorage } from 'node:async_hooks';

const arrivals = new AsyncLocalStorage<number>();

export function sinceArrival<T>(arrivedAt: number, handle: () => T): T {
  return arrivals.run(arrivedAt, handle);
}

export function waitedSinceArrival(): number {
  const arrivedAt = arrivals.getStore();
  return arrivedAt === undefined ? 0 : Math.max(0, performance.now() - arrivedAt);
}
