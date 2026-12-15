import { ResourceError } from './data/resource-error';

const RECOVERED_EVENT = 'openknowledge:connection-recovered';
const generations = new WeakMap<Window, { value: number }>();

function connectivityGeneration(): number {
  if (typeof window === 'undefined') return 0;
  let state = generations.get(window);
  if (!state) {
    state = { value: 0 };
    generations.set(window, state);
    const current = state;
    window.addEventListener('online', () => {
      current.value += 1;
    });
    window.addEventListener(RECOVERED_EVENT, () => {
      current.value += 1;
    });
  }
  return state.value;
}

export interface ConnectivityBackoff {
  attempts: number;
  lastAttemptAt: number;
  generation: number;
  reconciledRecovery: boolean;
}

export function newConnectivityBackoff(): ConnectivityBackoff {
  return {
    attempts: 0,
    lastAttemptAt: Number.NEGATIVE_INFINITY,
    generation: connectivityGeneration(),
    reconciledRecovery: false,
  };
}

export function notifyConnectionRecovered(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new window.Event(RECOVERED_EVENT));
}

export function isNetworkFailure(error: unknown): boolean {
  return (
    error instanceof TypeError || (error instanceof ResourceError && error.source === 'transport')
  );
}

export function createConnectivityRetry(retry: () => void, backoff = newConnectivityBackoff()) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let waiting = false;
  let disposed = false;
  function clearTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }
  function attempt() {
    clearTimer();
    if (disposed || !waiting) return;
    waiting = false;
    backoff.lastAttemptAt = Date.now();
    backoff.generation = connectivityGeneration();
    retry();
  }
  function recovered() {
    if (disposed || !waiting || backoff.reconciledRecovery) return;
    backoff.reconciledRecovery = true;
    clearTimer();
    const remaining = 1_000 - (Date.now() - backoff.lastAttemptAt);
    if (remaining > 0) timer = setTimeout(attempt, remaining);
    else attempt();
  }
  function reached() {
    waiting = false;
    clearTimer();
    backoff.generation = connectivityGeneration();
    backoff.reconciledRecovery = false;
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('online', recovered);
    window.addEventListener(RECOVERED_EVENT, recovered);
  }
  return {
    failed() {
      if (disposed) return;
      waiting = true;
      clearTimer();
      const delay = Math.min(2_000 * 2 ** Math.min(backoff.attempts++, 4), 30_000);
      timer = setTimeout(attempt, delay);
      if (!backoff.reconciledRecovery && backoff.generation !== connectivityGeneration())
        recovered();
    },
    reached,
    succeeded() {
      reached();
      backoff.attempts = 0;
    },
    dispose() {
      disposed = true;
      clearTimer();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', recovered);
        window.removeEventListener(RECOVERED_EVENT, recovered);
      }
    },
  };
}
