import { Suspense, useEffect, useSyncExternalStore } from 'react';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { mcpConsentStore } from '@/lib/mcp-consent-store';

const LazyMcpConsentDialogBody = lazyWithPreload(() => import('./McpConsentDialogBody'));

export function McpConsentDialog() {
  const hasPayload = useSyncExternalStore(
    mcpConsentStore.subscribe,
    () => mcpConsentStore.getSnapshot() !== null,
    () => false,
  );
  useEffect(() => {
    mcpConsentStore.signalReady();
  }, []);
  if (!hasPayload) return null;
  return (
    <Suspense fallback={null}>
      <LazyMcpConsentDialogBody />
    </Suspense>
  );
}
