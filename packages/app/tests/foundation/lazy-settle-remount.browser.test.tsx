import { cleanup, getConfig, render, screen } from '@testing-library/react';
import { Suspense, useLayoutEffect } from 'react';
import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { lazyWithPreload } from '@/lib/lazy-with-preload';

const mounted = Promise.withResolvers<void>();

function Content() {
  useLayoutEffect(() => mounted.resolve(), []);
  return <span>Content from the shared lazy component</span>;
}

const chunk = Promise.withResolvers<{ default: typeof Content }>();
const queries: Promise<unknown>[] = [];
let starts = 0;
let delivered = false;
const Lazy = lazyWithPreload(() => {
  starts += 1;
  return chunk.promise;
});
void chunk.promise.then(() => {
  delivered = true;
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

afterAll(async () => {
  chunk.resolve({ default: Content });
  await Promise.allSettled(queries);
});

test('can finish a case while a rendered lazy component still shows its fallback', async () => {
  render(
    <Suspense fallback={<span>Shared chunk remains pending</span>}>
      <Lazy />
    </Suspense>,
  );
  expect(await screen.findByText('Shared chunk remains pending')).not.toBeNull();
  expect(starts).toBe(1);
  expect(delivered).toBe(false);
});

test('excludes the same pending chunk from a later case query budget', async () => {
  expect(starts).toBe(1);
  expect(delivered).toBe(false);
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  render(
    <Suspense fallback={<span>Shared chunk remains pending</span>}>
      <Lazy />
    </Suspense>,
  );
  expect(screen.getByText('Shared chunk remains pending')).not.toBeNull();
  expect(starts).toBe(1);
  let settled = false;
  const query = screen.findByText('Content from the shared lazy component').then(
    (value) => {
      settled = true;
      return value;
    },
    (error: unknown) => {
      settled = true;
      return error;
    },
  );
  queries.push(query);
  const budget = getConfig().asyncUtilTimeout;
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(budget);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(2 * budget);
  expect(settled).toBe(false);
  expect(delivered).toBe(false);
  chunk.resolve({ default: Content });
  await mounted.promise;
  await vi.advanceTimersByTimeAsync(0);
  expect(await query).toBe(screen.getByText('Content from the shared lazy component'));
});
