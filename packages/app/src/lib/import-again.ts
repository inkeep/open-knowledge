import { useSyncExternalStore } from 'react';
import {
  type BrainOpenState,
  getBrainOpenState,
  subscribeBrainOpenState,
} from './brain-open-store';
import { registerBrainScopeReset } from './brain-scope';
import { connectLocalApi, localServerOrigin } from './local-api-client';

type ImportAgainState = 'idle' | 'starting' | 'running' | 'failed' | 'stopped';

export const IMPORT_AGAIN_PROBE_INTERVAL_MS = 2_000;
const IMPORT_AGAIN_PROBE_TIMEOUT_MS = 5_000;

interface ImportAgainAttempt {
  readonly failure: BrainOpenState;
  readonly outcome: Exclude<ImportAgainState, 'idle'>;
  readonly ended: AbortController;
}

let attempt: ImportAgainAttempt | null = null;
const listeners = new Set<() => void>();

function settle(next: ImportAgainAttempt | null): void {
  if (next?.outcome !== 'running') attempt?.ended.abort();
  attempt = next;
  for (const listener of listeners) listener();
}

function getImportAgainState(): ImportAgainState {
  return attempt !== null && attempt.failure === getBrainOpenState() ? attempt.outcome : 'idle';
}

function subscribeImportAgain(listener: () => void): () => void {
  listeners.add(listener);
  const offBrainOpen = subscribeBrainOpenState(listener);
  return () => {
    listeners.delete(listener);
    offBrainOpen();
  };
}

export function useImportAgainState(): ImportAgainState {
  return useSyncExternalStore(subscribeImportAgain, getImportAgainState, getImportAgainState);
}

async function retryBrainOpen(): Promise<boolean> {
  const api = await connectLocalApi({ validation: 'full' });
  if (api === undefined) return false;
  return (await api.brainOpen.retry()).started;
}

function nextProbe(ended: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (ended.aborted) {
      resolve(false);
      return;
    }
    const onEnded = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      ended.removeEventListener('abort', onEnded);
      resolve(true);
    }, IMPORT_AGAIN_PROBE_INTERVAL_MS);
    ended.addEventListener('abort', onEnded, { once: true });
  });
}

async function serverStopped(origin: string, ended: AbortSignal): Promise<boolean> {
  try {
    const answer = await fetch(new URL('/healthz', origin), {
      cache: 'no-store',
      signal: AbortSignal.any([ended, AbortSignal.timeout(IMPORT_AGAIN_PROBE_TIMEOUT_MS)]),
    });
    await answer.body?.cancel();
    return false;
  } catch (error) {
    return error instanceof TypeError;
  }
}

async function watchServer(current: ImportAgainAttempt): Promise<void> {
  const origin = localServerOrigin();
  if (origin === undefined) return;
  const { signal } = current.ended;
  while (await nextProbe(signal)) {
    if (!(await serverStopped(origin, signal))) continue;
    if (attempt === current) settle({ ...current, outcome: 'stopped' });
    return;
  }
}

export async function importBrainAgain(failure: BrainOpenState): Promise<void> {
  const state = getImportAgainState();
  if (state === 'starting' || state === 'running') return;
  settle(null);
  const current: ImportAgainAttempt = {
    failure,
    outcome: 'starting',
    ended: new AbortController(),
  };
  settle(current);
  let started = false;
  let unreachable = false;
  try {
    started = await retryBrainOpen();
  } catch (err) {
    console.error('[brain-open] import again failed', { err });
    const origin = localServerOrigin();
    unreachable = origin !== undefined && (await serverStopped(origin, current.ended.signal));
  }
  if (attempt !== current) return;
  if (!started) {
    settle({ ...current, outcome: unreachable ? 'stopped' : 'failed' });
    return;
  }
  const running: ImportAgainAttempt = { ...current, outcome: 'running' };
  settle(running);
  await watchServer(running);
}

subscribeBrainOpenState(() => {
  if (attempt !== null && attempt.failure !== getBrainOpenState()) settle(null);
});

registerBrainScopeReset(() => settle(null));
