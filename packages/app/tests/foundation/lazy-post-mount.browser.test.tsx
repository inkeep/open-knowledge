import { act, cleanup, configure, getConfig, render, screen } from '@testing-library/react';
import { Suspense, useEffect, useState } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { lazyWithPreload } from '@/lib/lazy-with-preload';

test.each(['after drain', 'before mount'] as const)(
  'finds post-mount content when its data resolves %s',
  async (delivery) => {
    const chunk = Promise.withResolvers<{ default: typeof Content }>();
    const data = Promise.withResolvers<string>();
    const drainFinished = Promise.withResolvers<void>();
    const queries: Promise<unknown>[] = [];
    const beforeTimeout = getConfig().asyncUtilBeforeTimeout;
    if (beforeTimeout === undefined) throw new Error('The lazy-settlement hook is absent');
    let mounted = false;
    let querySettled = false;

    function Content() {
      const [text, setText] = useState('Waiting for ordinary data');
      useEffect(() => {
        mounted = true;
        void data.promise.then(setText);
      }, []);
      return <span>{text}</span>;
    }

    const module = { default: Content };
    const Lazy = lazyWithPreload(() => chunk.promise);
    onTestFinished(async () => {
      vi.useRealTimers();
      await act(async () => {
        chunk.resolve(module);
        data.resolve('Start writing.');
      });
      await Promise.allSettled(queries);
      cleanup();
      configure({ asyncUtilBeforeTimeout: beforeTimeout });
    });
    vi.useFakeTimers({
      now: 0,
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    configure({
      asyncUtilBeforeTimeout: () => {
        const pending = beforeTimeout();
        if (pending === undefined) throw new Error('The held lazy chunk was not tracked');
        void pending.then(() => {
          drainFinished.resolve();
        });
        return pending;
      },
    });
    render(
      <Suspense fallback={<span>Waiting for the chunk</span>}>
        <Lazy />
      </Suspense>,
    );
    expect(screen.getByText('Waiting for the chunk')).not.toBeNull();
    const result = screen.findByText('Start writing.').then(
      (value) => {
        querySettled = true;
        return value;
      },
      (error: unknown) => {
        querySettled = true;
        return error;
      },
    );
    queries.push(result);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(getConfig().asyncUtilTimeout);
    expect(mounted).toBe(false);
    expect(querySettled).toBe(false);
    if (delivery === 'before mount') data.resolve('Start writing.');
    chunk.resolve(module);
    await drainFinished.promise;
    expect(mounted).toBe(true);
    if (delivery === 'after drain') {
      expect(screen.getByText('Waiting for ordinary data')).not.toBeNull();
      await act(async () => {
        data.resolve('Start writing.');
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    const target = screen.getByText('Start writing.');
    expect(target).not.toBeNull();
    expect(await result).toBe(target);
  },
);

test('rejects missing post-mount content after the normal query budget', async () => {
  const chunk = Promise.withResolvers<{ default: typeof Content }>();
  const data = Promise.withResolvers<string>();
  const drainFinished = Promise.withResolvers<void>();
  const queries: Promise<unknown>[] = [];
  const beforeTimeout = getConfig().asyncUtilBeforeTimeout;
  if (beforeTimeout === undefined) throw new Error('The lazy-settlement hook is absent');
  let querySettled = false;

  function Content() {
    const [text, setText] = useState('Waiting for ordinary data');
    useEffect(() => {
      void data.promise.then(setText);
    }, []);
    return <span>{text}</span>;
  }

  const module = { default: Content };
  const Lazy = lazyWithPreload(() => chunk.promise);
  onTestFinished(async () => {
    vi.useRealTimers();
    await act(async () => {
      chunk.resolve(module);
      data.resolve('Start writing.');
    });
    await Promise.allSettled(queries);
    cleanup();
    configure({ asyncUtilBeforeTimeout: beforeTimeout });
  });
  vi.useFakeTimers({
    now: 0,
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  configure({
    asyncUtilBeforeTimeout: () => {
      const pending = beforeTimeout();
      if (pending !== undefined) void pending.then(() => drainFinished.resolve());
      return pending;
    },
  });
  render(
    <Suspense fallback={<span>Waiting for the chunk</span>}>
      <Lazy />
    </Suspense>,
  );
  expect(screen.getByText('Waiting for the chunk')).not.toBeNull();
  const result = screen.findByText('Start writing.').then(
    (value) => {
      querySettled = true;
      return value;
    },
    (error: unknown) => {
      querySettled = true;
      return error;
    },
  );
  queries.push(result);
  const budget = getConfig().asyncUtilTimeout;
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(budget);
  expect(querySettled).toBe(false);
  chunk.resolve(module);
  await drainFinished.promise;
  expect(screen.getByText('Waiting for ordinary data')).not.toBeNull();
  await vi.advanceTimersByTimeAsync(budget - 1);
  expect(querySettled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(querySettled).toBe(true);
  expect(await result).toMatchObject({
    message: expect.stringContaining('Start writing.'),
  });
});

test('settles a chunk that post-mount content starts during a restarted budget', async () => {
  const outer = Promise.withResolvers<{ default: typeof Content }>();
  const nested = Promise.withResolvers<{ default: typeof Nested }>();
  const data = Promise.withResolvers<void>();
  const firstDrainFinished = Promise.withResolvers<void>();
  const secondDrainFinished = Promise.withResolvers<void>();
  const queries: Promise<unknown>[] = [];
  const beforeTimeout = getConfig().asyncUtilBeforeTimeout;
  if (beforeTimeout === undefined) throw new Error('The lazy-settlement hook is absent');
  let drains = 0;
  let querySettled = false;

  function Nested() {
    return <span>Nested lazy content</span>;
  }

  const LazyNested = lazyWithPreload(() => nested.promise);

  function Content() {
    const [ready, setReady] = useState(false);
    useEffect(() => {
      void data.promise.then(() => setReady(true));
    }, []);
    if (!ready) return <span>Waiting for ordinary data</span>;
    return (
      <Suspense fallback={<span>Waiting for the nested chunk</span>}>
        <LazyNested />
      </Suspense>
    );
  }

  const Lazy = lazyWithPreload(() => outer.promise);
  onTestFinished(async () => {
    vi.useRealTimers();
    await act(async () => {
      outer.resolve({ default: Content });
      data.resolve();
      nested.resolve({ default: Nested });
    });
    await Promise.allSettled(queries);
    cleanup();
    configure({ asyncUtilBeforeTimeout: beforeTimeout });
  });
  vi.useFakeTimers({
    now: 0,
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  configure({
    asyncUtilBeforeTimeout: () => {
      const pending = beforeTimeout();
      if (pending === undefined) return undefined;
      drains += 1;
      const finished = drains === 1 ? firstDrainFinished : secondDrainFinished;
      void pending.then(() => finished.resolve());
      return pending;
    },
  });
  render(
    <Suspense fallback={<span>Waiting for the chunk</span>}>
      <Lazy />
    </Suspense>,
  );
  expect(screen.getByText('Waiting for the chunk')).not.toBeNull();
  const result = screen.findByText('Nested lazy content').then(
    (value) => {
      querySettled = true;
      return value;
    },
    (error: unknown) => {
      querySettled = true;
      return error;
    },
  );
  queries.push(result);
  const budget = getConfig().asyncUtilTimeout;
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(budget);
  expect(drains).toBe(1);
  expect(querySettled).toBe(false);
  outer.resolve({ default: Content });
  await firstDrainFinished.promise;
  expect(screen.getByText('Waiting for ordinary data')).not.toBeNull();
  await act(async () => {
    data.resolve();
  });
  expect(screen.getByText('Waiting for the nested chunk')).not.toBeNull();
  await vi.advanceTimersByTimeAsync(budget);
  expect(drains).toBe(2);
  expect(querySettled).toBe(false);
  nested.resolve({ default: Nested });
  await secondDrainFinished.promise;
  await vi.advanceTimersByTimeAsync(budget - 1);
  expect(querySettled).toBe(true);
  expect(await result).toBe(screen.getByText('Nested lazy content'));
});
