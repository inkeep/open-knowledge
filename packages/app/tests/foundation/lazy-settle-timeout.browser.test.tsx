import { cleanup, getConfig, render, screen } from '@testing-library/react';
import { Suspense } from 'react';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { lazyWithPreload } from '@/lib/lazy-with-preload';

function Content() {
  return <span>Released at file teardown</span>;
}

const chunk = Promise.withResolvers<{ default: typeof Content }>();
const queries: Promise<unknown>[] = [];
let loadStarted = false;
let loadSettled = false;
let firstQuerySettled = false;
let monotonicTime = 0;
const Lazy = lazyWithPreload(() => {
  loadStarted = true;
  return chunk.promise;
});
void chunk.promise.then(() => {
  loadSettled = true;
});

beforeAll(() => {
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => monotonicTime);
  return () => clock.mockRestore();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

afterAll(async () => {
  chunk.resolve({ default: Content });
  await Promise.allSettled(queries);
  await getConfig().asyncUtilBeforeTimeout?.();
});

test('keeps the same case deadline when a resolved chunk starts another load', async ({
  task,
  onTestFinished,
}) => {
  const outer = Promise.withResolvers<{ default: typeof Parent }>();
  const inner = Promise.withResolvers<{ default: typeof Content }>();
  const innerStarted = Promise.withResolvers<void>();
  const ownQueries: Promise<unknown>[] = [];
  const Inner = lazyWithPreload(() => {
    innerStarted.resolve();
    return inner.promise;
  });
  function Parent() {
    return (
      <Suspense fallback={<span>Nested chunk remains pending</span>}>
        <Inner />
      </Suspense>
    );
  }
  const Outer = lazyWithPreload(() => outer.promise);
  onTestFinished(async () => {
    vi.useRealTimers();
    outer.resolve({ default: Parent });
    inner.resolve({ default: Content });
    await Promise.allSettled(ownQueries);
  });
  const start = monotonicTime;
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  render(
    <Suspense fallback={<span>Outer chunk remains pending</span>}>
      <Outer />
    </Suspense>,
  );
  expect(screen.getByText('Outer chunk remains pending')).not.toBeNull();
  let settled = false;
  const query = screen.findByText('Never delivered nested content').catch((error: unknown) => {
    settled = true;
    return error;
  });
  ownQueries.push(query);
  const queryBudget = getConfig().asyncUtilTimeout;
  const allowance = task.timeout - queryBudget;
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  monotonicTime = start + queryBudget;
  await vi.advanceTimersByTimeAsync(queryBudget);
  expect(settled).toBe(false);
  const partial = Math.floor(allowance / 2);
  monotonicTime = start + partial;
  await vi.advanceTimersByTimeAsync(partial - queryBudget);
  outer.resolve({ default: Parent });
  await innerStarted.promise;
  expect(settled).toBe(false);
  monotonicTime = start + allowance;
  await vi.advanceTimersByTimeAsync(allowance - partial);
  expect(settled).toBe(true);
  expect(await query).toMatchObject({
    message: expect.stringContaining('Lazy component loads did not settle'),
  });
});

test('rejects a stalled lazy load before the owning case deadline', async ({ task }) => {
  const start = monotonicTime;
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  render(
    <Suspense fallback={<span>Chunk remains pending</span>}>
      <Lazy />
    </Suspense>,
  );
  expect(loadStarted).toBe(true);
  expect(screen.getByText('Chunk remains pending')).not.toBeNull();
  const query = screen.findByText('Never delivered content').then(
    (value) => {
      firstQuerySettled = true;
      return value;
    },
    (error: unknown) => {
      firstQuerySettled = true;
      return error;
    },
  );
  queries.push(query);
  const queryBudget = getConfig().asyncUtilTimeout;
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  monotonicTime = start + queryBudget;
  await vi.advanceTimersByTimeAsync(queryBudget);
  expect(firstQuerySettled).toBe(false);
  expect(loadSettled).toBe(false);
  monotonicTime = start + task.timeout - queryBudget;
  await vi.advanceTimersByTimeAsync(task.timeout - 2 * queryBudget);
  expect(loadSettled).toBe(false);
  expect(firstQuerySettled).toBe(true);
  expect(await query).toMatchObject({
    message: expect.stringContaining('Lazy component loads did not settle'),
  });
});

test('starts the next case with a fresh normal query budget', async () => {
  expect(loadStarted).toBe(true);
  expect(loadSettled).toBe(false);
  expect(firstQuerySettled).toBe(true);
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  render(<section aria-label="Clean case">Fresh render</section>);
  expect(screen.getByRole('region', { name: 'Clean case' }).textContent).toBe('Fresh render');
  let settled = false;
  const query = screen.findByText('Missing from the fresh case').catch((error: unknown) => {
    settled = true;
    return error;
  });
  queries.push(query);
  const queryBudget = getConfig().asyncUtilTimeout;
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(queryBudget - 1);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toBe(true);
  expect(await query).toMatchObject({
    message: expect.stringContaining('Missing from the fresh case'),
  });
});
