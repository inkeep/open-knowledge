import type { FailureReason } from './protocol';

type FailureNotice = 'unavailable' | 'timeout' | 'limit' | 'load';

interface FailurePolicy {
  notice: FailureNotice;
  log: 'error' | 'warn' | null;
  retryable: boolean;
  reload: boolean;
  sourceFallback: boolean;
}

export const FAILURE_POLICY = {
  parse: {
    notice: 'unavailable',
    log: 'error',
    retryable: false,
    reload: false,
    sourceFallback: true,
  },
  schema: {
    notice: 'unavailable',
    log: 'error',
    retryable: false,
    reload: false,
    sourceFallback: true,
  },
  compute: {
    notice: 'unavailable',
    log: 'error',
    retryable: false,
    reload: false,
    sourceFallback: true,
  },
  ceiling: { notice: 'limit', log: null, retryable: false, reload: false, sourceFallback: true },
  budget: { notice: 'timeout', log: 'warn', retryable: true, reload: false, sourceFallback: true },
  startup: {
    notice: 'timeout',
    log: 'warn',
    retryable: true,
    reload: false,
    sourceFallback: false,
  },
  load: { notice: 'load', log: 'error', retryable: true, reload: true, sourceFallback: false },
  initialization: {
    notice: 'unavailable',
    log: 'error',
    retryable: false,
    reload: false,
    sourceFallback: false,
  },
  worker: {
    notice: 'unavailable',
    log: 'error',
    retryable: true,
    reload: false,
    sourceFallback: true,
  },
} satisfies Record<FailureReason, FailurePolicy>;

export function getRetryReason(
  reason: FailureReason | null,
  requestedReason: FailureReason | null = null,
): FailureReason | null {
  if (requestedReason !== null && FAILURE_POLICY[requestedReason].retryable) return requestedReason;
  return reason !== null && FAILURE_POLICY[reason].retryable ? reason : null;
}
