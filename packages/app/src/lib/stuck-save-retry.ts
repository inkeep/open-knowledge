import { t } from '@lingui/core/macro';
import { useSyncExternalStore } from 'react';
import type { ProviderPool } from '@/editor/provider-pool';
import { getSyncTimeoutMs } from '@/editor/sync-promise';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { toast, toastId } from '@/lib/toast';

export type StuckSaveRetryPool = Pick<
  ProviderPool,
  | 'resyncUnsavedWork'
  | 'documentPathsUncommitted'
  | 'addCommitListener'
  | 'addUnsyncedWorkListener'
  | 'isDisposed'
>;

export type StuckSaveRetry =
  | { readonly kind: 'idle' }
  | { readonly kind: 'trying'; readonly pool: StuckSaveRetryPool }
  | { readonly kind: 'still-waiting' };

const IDLE: StuckSaveRetry = { kind: 'idle' };
const STILL_WAITING: StuckSaveRetry = { kind: 'still-waiting' };
const SAVED_TOAST_ID = toastId('stuck-save-retry-saved');

let retry: StuckSaveRetry = IDLE;
let attempts = 0;
let episodes = 0;
let stopWatching: () => void = () => {};
const listeners = new Set<() => void>();

function publish(next: StuckSaveRetry): void {
  if (retry === next) return;
  retry = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function snapshot(): StuckSaveRetry {
  return retry;
}

export function useStuckSaveRetry(): StuckSaveRetry {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function isRetryingStuckSave(state: StuckSaveRetry, pool: StuckSaveRetryPool | null) {
  return state.kind === 'trying' && state.pool === pool;
}

type Outcome = 'saved' | 'still-waiting' | 'pool-closed';

export function retryStuckSave(pool: StuckSaveRetryPool, pages: readonly string[]): void {
  if (isRetryingStuckSave(retry, pool)) return;
  stopWatching();
  attempts += 1;
  const attempt = attempts;
  const episode = episodes;
  const startedAt = Date.now();
  const waiting = () => {
    const uncommitted = new Set(pool.documentPathsUncommitted());
    return pages.filter((page) => uncommitted.has(page));
  };
  const finish = () => {
    if (attempt !== attempts) return;
    stopWatching();
    const left = pool.isDisposed ? pages : waiting();
    const outcome: Outcome = pool.isDisposed
      ? 'pool-closed'
      : left.length === 0
        ? 'saved'
        : 'still-waiting';
    const line = JSON.stringify({
      event: 'ok-sync-resync',
      outcome,
      pageCount: pages.length,
      stillWaiting: left.length,
      elapsedMs: Date.now() - startedAt,
    });
    if (outcome === 'saved') {
      console.info(line);
      publish(IDLE);
      toast.show({
        id: SAVED_TOAST_ID,
        scope: 'brain',
        title: t`Your edits are saved`,
        tone: 'success',
        lifetime: { kind: 'until-closed' },
      });
      return;
    }
    console.warn(line);
    publish(outcome === 'still-waiting' && episode === episodes ? STILL_WAITING : IDLE);
  };
  const settleIfSaved = () => {
    if (pool.isDisposed || waiting().length === 0) finish();
  };
  const stopCommits = pool.addCommitListener(settleIfSaved);
  const stopUnsynced = pool.addUnsyncedWorkListener(settleIfSaved);
  const timer = setTimeout(finish, getSyncTimeoutMs());
  stopWatching = () => {
    stopCommits();
    stopUnsynced();
    clearTimeout(timer);
    stopWatching = () => {};
  };
  toast.clear(SAVED_TOAST_ID);
  publish({ kind: 'trying', pool });
  pool.resyncUnsavedWork();
  settleIfSaved();
}

export function noteStuckSaveEnded(): void {
  episodes += 1;
  if (retry.kind === 'still-waiting') publish(IDLE);
}

registerBrainScopeReset(() => {
  attempts += 1;
  episodes += 1;
  stopWatching();
  stopWatching = () => {};
  publish(IDLE);
});
