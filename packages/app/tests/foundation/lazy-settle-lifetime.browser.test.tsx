import {
  act,
  cleanup,
  configure,
  getConfig,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { Suspense } from 'react';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import { lazyWithPreload } from '@/lib/lazy-with-preload';

test.each(['before timeout', 'during drain'] as const)(
  'a completed query permits a fresh render when its result arrives %s',
  async (delivery) => {
    const chunk = Promise.withResolvers<{ default: typeof Content }>();
    const response = Promise.withResolvers<string>();
    const beforeTimeout = getConfig().asyncUtilBeforeTimeout;
    assert(beforeTimeout, 'The shared lazy settlement hook must be installed');
    const drains: Promise<void>[] = [];
    const queries: Promise<unknown>[] = [];
    let loadStarted = false;
    let loadSettled = false;
    let querySettled = false;

    function Content() {
      return <span>Loaded content</span>;
    }

    const Lazy = lazyWithPreload(() => {
      loadStarted = true;
      return chunk.promise;
    });
    void chunk.promise.then(() => {
      loadSettled = true;
    });
    onTestFinished(async () => {
      vi.useRealTimers();
      response.resolve('Request complete');
      chunk.resolve({ default: Content });
      await Promise.allSettled(queries);
      await Promise.allSettled(drains);
      await beforeTimeout();
      cleanup();
      configure({ asyncUtilBeforeTimeout: beforeTimeout });
    });
    configure({
      asyncUtilBeforeTimeout: () => {
        const drain = beforeTimeout();
        assert(drain, 'The rendered held chunk must reach the real helper');
        drains.push(drain);
        return drain;
      },
    });
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    render(
      <Suspense fallback={<span>Chunk pending</span>}>
        <Lazy />
      </Suspense>,
    );
    expect(loadStarted).toBe(true);
    expect(screen.getByText('Chunk pending')).not.toBeNull();
    const query = waitFor(() => response.promise).then((value) => {
      querySettled = true;
      return value;
    });
    queries.push(query);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    if (delivery === 'during drain') {
      await vi.advanceTimersByTimeAsync(getConfig().asyncUtilTimeout);
      expect(drains).toHaveLength(1);
      expect(querySettled).toBe(false);
    } else {
      expect(drains).toHaveLength(0);
    }
    response.resolve('Request complete');
    await vi.advanceTimersByTimeAsync(0);
    expect(await query).toBe('Request complete');
    expect(querySettled).toBe(true);
    expect(loadSettled).toBe(false);
    cleanup();
    await act(async () => {
      render(<section aria-label="Subsequent render">Subsequent content</section>);
    });
    expect(screen.getByRole('region', { name: 'Subsequent render' }).textContent).toBe(
      'Subsequent content',
    );
  },
);

test('renders after the held-load diagnostic releases its resources', async () => {
  await act(async () => {
    render(<section aria-label="Clean following case">Following content</section>);
  });
  expect(screen.getByRole('region', { name: 'Clean following case' }).textContent).toBe(
    'Following content',
  );
});
