import { PROTOCOL_VERSION } from '@inkeep/openknowledge-core/protocol-version';
import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from './brain-scope';

export type ProtocolDrift = 'unknown' | 'match' | 'drift';

let observed: number | null = null;
const listeners = new Set<() => void>();

export function classifyProtocolDrift(
  serverProtocolVersion: number | null,
  clientProtocolVersion: number = PROTOCOL_VERSION,
): ProtocolDrift {
  if (serverProtocolVersion === null) return 'unknown';
  return serverProtocolVersion === clientProtocolVersion ? 'match' : 'drift';
}

export function setObservedProtocolVersion(next: number | undefined): void {
  const value = typeof next === 'number' ? next : null;
  if (observed === value) return;
  observed = value;
  for (const listener of listeners) listener();
}

export function getObservedProtocolVersion(): number | null {
  return observed;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function snapshot(): ProtocolDrift {
  return classifyProtocolDrift(observed);
}

export function useProtocolDrift(): ProtocolDrift {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function resetObservedProtocolVersionForTests(): void {
  observed = null;
  for (const listener of listeners) listener();
}

registerBrainScopeReset(() => setObservedProtocolVersion(undefined));
