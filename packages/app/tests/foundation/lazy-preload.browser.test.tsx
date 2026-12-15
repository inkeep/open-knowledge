import { getConfig, render, screen, waitFor } from '@testing-library/react';
import { type ReactNode, Suspense, useLayoutEffect } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { loadedLazyChunks } from './fixtures/lazy-preload-state.test-helper';

const Parent = lazyWithPreload(() => import('./fixtures/lazy-preload-parent.test-helper'));

lazyWithPreload(() => {
  loadedLazyChunks.push('unrendered');
  return Promise.resolve({ default: () => <span>Unrendered lazy content</span> });
});

test('loads only rendered chunks after the first case begins', async () => {
  expect(loadedLazyChunks).toEqual([]);
  render(
    <Suspense fallback={<span>Loading fixture</span>}>
      <Parent />
    </Suspense>,
  );
  expect(await screen.findByText('Nested lazy content')).not.toBeNull();
  expect(loadedLazyChunks).toEqual(['parent', 'child']);
});

test('lets an async query find the fallback of a chunk the test still holds', async () => {
  const held = Promise.withResolvers<{ default: () => ReactNode }>();
  const released = { default: () => <span>Released held content</span> };
  const Lazy = lazyWithPreload(() => held.promise);
  onTestFinished(() => held.resolve(released));
  render(
    <Suspense fallback={<span>Holding the chunk</span>}>
      <Lazy />
    </Suspense>,
  );
  expect(await screen.findByText('Holding the chunk')).not.toBeNull();
  held.resolve(released);
  expect(await screen.findByText('Released held content')).not.toBeNull();
});

test('settles rendered nested chunks for concurrent queries that reach their timeout', async () => {
  const parent = Promise.withResolvers<{ default: () => ReactNode }>();
  const child = Promise.withResolvers<{ default: () => ReactNode }>();
  const childStarted = Promise.withResolvers<void>();
  const firstChecks = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const queries: Promise<unknown>[] = [];
  const Child = lazyWithPreload(() => {
    childStarted.resolve();
    return child.promise;
  });
  const Parent = lazyWithPreload(() => parent.promise);
  const parentModule = { default: () => <Child /> };
  const childModule = { default: () => <span>Released nested content</span> };
  onTestFinished(async () => {
    vi.useRealTimers();
    parent.resolve(parentModule);
    child.resolve(childModule);
    await Promise.allSettled(queries);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  render(
    <Suspense fallback={<span>Holding nested content</span>}>
      <Parent />
    </Suspense>,
  );
  let settled = 0;
  for (const firstCheck of firstChecks) {
    queries.push(
      waitFor(() => {
        firstCheck.resolve();
        return screen.getByText('Released nested content');
      }).then(
        (value) => {
          settled += 1;
          return value;
        },
        (error: unknown) => {
          settled += 1;
          return error;
        },
      ),
    );
  }
  await Promise.all(firstChecks.map((check) => check.promise));
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(getConfig().asyncUtilTimeout);
  vi.useRealTimers();
  expect(settled).toBe(0);
  parent.resolve(parentModule);
  await childStarted.promise;
  expect(settled).toBe(0);
  child.resolve(childModule);
  const results = await Promise.all(queries);
  expect(results).toEqual([
    screen.getByText('Released nested content'),
    screen.getByText('Released nested content'),
  ]);
});

test.each(['Late lazy content', 'Different lazy content'])(
  'settles a chunk that starts after the async query begins (%s)',
  async (content) => {
    const held = Promise.withResolvers<{ default: () => ReactNode }>();
    const firstCheck = Promise.withResolvers<void>();
    const queries: Promise<unknown>[] = [];
    const loaded = { default: () => <span>{content}</span> };
    let loadStarted = false;
    const Lazy = lazyWithPreload(() => {
      loadStarted = true;
      return held.promise;
    });
    onTestFinished(async () => {
      vi.useRealTimers();
      held.resolve(loaded);
      await Promise.allSettled(queries);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const view = render(<span>Before lazy content</span>);
    let settled = false;
    const query = waitFor(() => {
      firstCheck.resolve();
      return screen.getByText('Late lazy content');
    }).then(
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
    await firstCheck.promise;
    expect(loadStarted).toBe(false);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    view.rerender(
      <Suspense fallback={<span>Holding late content</span>}>
        <Lazy />
      </Suspense>,
    );
    expect(loadStarted).toBe(true);
    await vi.advanceTimersByTimeAsync(getConfig().asyncUtilTimeout);
    vi.useRealTimers();
    expect(settled).toBe(false);
    held.resolve(loaded);
    const result = await query;
    if (content === 'Late lazy content') {
      expect(result).toBe(screen.getByText('Late lazy content'));
    } else {
      expect(result).toBeInstanceOf(Error);
      expect(result).toMatchObject({ message: expect.stringContaining('Late lazy content') });
      expect(screen.getByText('Different lazy content')).not.toBeNull();
    }
  },
);

test.each([
  ['lets an async callback resolve after lazy settlement', false],
  ['reports the async callback rejection after lazy settlement', true],
])('%s', async (_name, rejectAssertion) => {
  const held = Promise.withResolvers<{ default: () => ReactNode }>();
  const firstCheck = Promise.withResolvers<void>();
  const settledCheck = Promise.withResolvers<void>();
  const assertion = Promise.withResolvers<void>();
  const queries: Promise<unknown>[] = [];
  let mounted = false;
  const loaded = {
    default: function Loaded() {
      useLayoutEffect(() => {
        mounted = true;
      }, []);
      return null;
    },
  };
  const Lazy = lazyWithPreload(() => held.promise);
  onTestFinished(async () => {
    vi.useRealTimers();
    held.resolve(loaded);
    assertion.resolve();
    await Promise.allSettled(queries);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const view = render(<span>Before held chunk</span>);
  let settled = false;
  const query = waitFor(async () => {
    firstCheck.resolve();
    if (!mounted) throw new Error('held component not mounted');
    settledCheck.resolve();
    await assertion.promise;
    if (rejectAssertion) throw new Error('async assertion failed after lazy load');
    return 'mounted';
  }).then(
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
  await firstCheck.promise;
  view.rerender(
    <Suspense fallback={null}>
      <Lazy />
    </Suspense>,
  );
  await vi.advanceTimersByTimeAsync(getConfig().asyncUtilTimeout);
  vi.useRealTimers();
  expect(settled).toBe(false);
  held.resolve(loaded);
  await settledCheck.promise;
  assertion.resolve();
  const result = await query;
  if (rejectAssertion) {
    expect(result).toBeInstanceOf(Error);
    expect(result).toMatchObject({
      message: expect.stringContaining('async assertion failed after lazy load'),
    });
  } else {
    expect(result).toBe('mounted');
  }
});
