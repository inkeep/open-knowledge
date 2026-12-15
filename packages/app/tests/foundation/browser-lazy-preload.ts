import { act, configure, getConfig } from '@testing-library/react';
import { beforeEach } from 'vitest';
import { setLazyLoadObserverForTest } from '@/lib/lazy-with-preload';

interface LazySettlement {
  pending: Set<Promise<unknown>>;
  settling: Promise<void> | undefined;
  stop: AbortController;
  testSignal: AbortSignal;
  deadline: number;
  timeoutError: Error;
}

const inFlight = new Set<Promise<unknown>>();
let current: LazySettlement | undefined;

beforeEach(({ task, signal, onTestFinished }) => {
  const allowance = task.timeout - getConfig().asyncUtilTimeout;
  const state: LazySettlement = {
    pending: new Set(inFlight),
    settling: undefined,
    stop: new AbortController(),
    testSignal: signal,
    deadline: performance.now() + allowance,
    timeoutError: new Error(
      `Lazy component loads did not settle within ${allowance}ms of test setup for "${task.fullTestName}". The remaining query budget is reserved inside the ${task.timeout}ms test deadline.`,
    ),
  };
  current = state;
  const cancel = () => {
    state.stop.abort(new Error('Lazy component settlement cancelled because its test ended.'));
  };
  signal.addEventListener('abort', cancel, { once: true });
  onTestFinished(async () => {
    cancel();
    signal.removeEventListener('abort', cancel);
    state.pending.clear();
    if (current === state) current = undefined;
    await state.settling?.catch(() => {});
  });
});

setLazyLoadObserverForTest((load) => {
  inFlight.add(load);
  current?.pending.add(load);
  const forget = () => inFlight.delete(load);
  void load.then(forget, forget);
});

async function waitForLazyBatch(state: LazySettlement, batch: Promise<unknown>[]): Promise<void> {
  const interrupted = Promise.withResolvers<never>();
  const cancel = () => interrupted.reject(state.stop.signal.reason);
  const clearTimer = clearTimeout;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    state.stop.signal.throwIfAborted();
    const remaining = state.deadline - performance.now();
    if (!Number.isFinite(remaining) || remaining <= 0) throw state.timeoutError;
    state.stop.signal.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => interrupted.reject(state.timeoutError), remaining);
    await Promise.race([Promise.allSettled(batch), interrupted.promise]);
  } catch (error) {
    if (error === state.timeoutError || state.testSignal.aborted) {
      for (const load of batch) inFlight.delete(load);
    }
    throw error;
  } finally {
    clearTimer(timer);
    state.stop.signal.removeEventListener('abort', cancel);
  }
}

async function drainLazyLoads(state: LazySettlement): Promise<void> {
  do {
    const batch = [...state.pending];
    state.pending.clear();
    await waitForLazyBatch(state, batch);
    state.stop.signal.throwIfAborted();
    await act(async () => {});
  } while (state.pending.size > 0);
}

function settleLazyLoads(state: LazySettlement): Promise<void> {
  state.settling ??= drainLazyLoads(state).finally(() => {
    state.settling = undefined;
  });
  return state.settling;
}

configure({
  asyncUtilBeforeTimeout: () => {
    const state = current;
    return state !== undefined && (state.pending.size > 0 || state.settling !== undefined)
      ? settleLazyLoads(state)
      : undefined;
  },
});
