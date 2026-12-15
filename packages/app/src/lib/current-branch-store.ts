import { hasBrainServer, isDesktopPage } from './brain-capabilities';
import { getShownBrain, registerBrainScopeReset } from './brain-scope';
import { presentedPendingBrain } from './pending-brain-presentation';
import { readOpeningServerInfo } from './server-info-read';

export interface BranchStore {
  getSnapshot(): string | null;
  subscribe(listener: () => void): () => void;
  reset(): void;
}

export function createBranchStore(fetchBranch: () => Promise<string | null>): BranchStore {
  let currentBranch: string | null = null;
  let bootstrapStarted = false;
  let bootstrapEpoch = 0;
  const listeners = new Set<() => void>();

  function setBranch(next: string | null): void {
    if (next === currentBranch) return;
    currentBranch = next;
    for (const listener of listeners) listener();
  }

  async function bootstrap(): Promise<void> {
    if (bootstrapStarted) return;
    bootstrapStarted = true;
    const epoch = bootstrapEpoch;
    try {
      const next = await fetchBranch();
      if (epoch === bootstrapEpoch) setBranch(next);
    } catch {}
  }

  return {
    getSnapshot: () => currentBranch,
    subscribe(listener) {
      listeners.add(listener);
      void bootstrap();
      return () => {
        listeners.delete(listener);
      };
    },
    reset() {
      bootstrapEpoch += 1;
      bootstrapStarted = false;
      setBranch(null);
    },
  };
}

function shownBrainHasNoBranch(): boolean {
  return isDesktopPage() && getShownBrain()?.kind === 'cloud';
}

async function fetchCurrentBranch(): Promise<string | null> {
  if (!hasBrainServer() || presentedPendingBrain() !== null || shownBrainHasNoBranch()) return null;
  const read = await readOpeningServerInfo();
  return read.outcome === 'answered' ? (read.info.currentBranch ?? null) : null;
}

const productionStore: BranchStore =
  typeof window === 'undefined'
    ? {
        getSnapshot: () => null,
        subscribe: () => () => {},
        reset: () => {},
      }
    : createBranchStore(fetchCurrentBranch);

registerBrainScopeReset(productionStore.reset);

export const subscribeToBranch = productionStore.subscribe;
export const getBranchSnapshot = productionStore.getSnapshot;
