import type { HocuspocusProvider } from '@hocuspocus/provider';
import { registerBrainScopeReset } from '@/lib/brain-scope';

type ActivityPublisher = () => void;

const publishers = new Map<string, ActivityPublisher>();
const presenceHolders = new Map<HocuspocusProvider, Set<symbol>>();

registerBrainScopeReset(() => presenceHolders.clear());

export function registerHumanPresenceActivityPublisher(
  documentPath: string,
  publisher: ActivityPublisher,
): () => void {
  publishers.set(documentPath, publisher);
  return () => {
    if (publishers.get(documentPath) === publisher) publishers.delete(documentPath);
  };
}

export function markHumanPresenceActivity(documentPath: string): void {
  publishers.get(documentPath)?.();
}

export function retainBrainHumanPresence(systemProvider: HocuspocusProvider): () => void {
  const holders = presenceHolders.get(systemProvider) ?? new Set<symbol>();
  presenceHolders.set(systemProvider, holders);
  const holder = Symbol();
  holders.add(holder);

  return () => {
    holders.delete(holder);
    if (holders.size !== 0) return;
    const awareness = systemProvider.awareness;
    const releasedState = awareness?.getLocalState();
    queueMicrotask(() => {
      if (holders.size !== 0 || presenceHolders.get(systemProvider) !== holders) return;
      if (awareness?.getLocalState() !== releasedState) return;
      presenceHolders.delete(systemProvider);
      if (awareness && releasedState?.humanPresence !== undefined) {
        awareness.setLocalState(null);
      }
    });
  };
}
