import { useSyncExternalStore } from 'react';
import type { LocalDiagnosticRecording } from './local-diagnostics/recorder';

// precedent #project-scope-as-one-unit app-wide: the on-device recorder registers once per page while its switch is on, and scopes its own entries per project and account.
let provider: LocalDiagnosticRecording | null = null;
const listeners = new Set<() => void>();

export function registerDetailedDiagnosticsProvider(next: LocalDiagnosticRecording): () => void {
  provider = next;
  for (const listener of listeners) listener();
  return () => {
    if (provider !== next) return;
    provider = null;
    for (const listener of listeners) listener();
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useDetailedDiagnosticsProvider(): LocalDiagnosticRecording | null {
  return useSyncExternalStore(
    subscribe,
    () => provider,
    () => null,
  );
}
