import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { isCloudNetworkError } from './cloud-network-error';
import { createConnectivityRetry, newConnectivityBackoff } from './connectivity-retry';

export function useCloudOfflineRetry(error: unknown, retry: () => void, resetKey?: unknown): void {
  const [attempt, setAttempt] = useState(0);
  const backoff = useRef(newConnectivityBackoff());
  const retryLatest = useEffectEvent(retry);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new resetKey starts the backoff over.
  useEffect(() => {
    backoff.current = newConnectivityBackoff();
  }, [resetKey]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt restarts retries; resetKey replaces the pending timer for a new request.
  useEffect(() => {
    if (!isCloudNetworkError(error)) return;
    const recovery = createConnectivityRetry(() => {
      retryLatest();
      setAttempt((value) => value + 1);
    }, backoff.current);
    recovery.failed();
    return () => recovery.dispose();
  }, [error, attempt, resetKey]);
}
