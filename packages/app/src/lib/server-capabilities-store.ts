import type {
  ServerInfoBrainCapabilities,
  ServerInfoSearchCapability,
} from '@inkeep/openknowledge-core/schemas/api';
import { registerBrainScopeReset } from './brain-scope';

export interface AdvertisedServerCapabilities {
  readonly brainCapabilities: ServerInfoBrainCapabilities | null;
  readonly linkGraph: boolean | null;
  readonly agentThreads: boolean | null;
  readonly search: ServerInfoSearchCapability | null;
}

type ServerInfoFailure = 'none' | 'retryable' | 'refused';

let advertised: AdvertisedServerCapabilities | null = null;
let failure: ServerInfoFailure = 'none';
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.warn('[server-capabilities-store] subscriber threw:', error);
    }
  }
}

export function getAdvertisedServerCapabilities(): AdvertisedServerCapabilities | null {
  return advertised;
}

export function isServerInfoFailed(): boolean {
  return failure !== 'none';
}

export function isServerInfoRefused(): boolean {
  return failure === 'refused';
}

export function markServerInfoFailed(): void {
  if (advertised !== null || failure !== 'none') return;
  failure = 'retryable';
  notifyListeners();
}

export function markServerInfoRefused(): void {
  if (advertised !== null || failure === 'refused') return;
  failure = 'refused';
  notifyListeners();
}

function forgetServerInfo(): boolean {
  if (advertised === null && failure === 'none') return false;
  advertised = null;
  failure = 'none';
  return true;
}

export function setAdvertisedServerCapabilities(next: {
  readonly brainCapabilities?: ServerInfoBrainCapabilities | undefined;
  readonly linkGraph?: boolean | undefined;
  readonly agentThreads?: boolean | undefined;
  readonly search?: ServerInfoSearchCapability | undefined;
}): void {
  const brainCapabilities = next.brainCapabilities ?? null;
  const linkGraph = next.linkGraph ?? null;
  const agentThreads = next.agentThreads ?? null;
  const search = next.search ?? null;
  if (
    advertised !== null &&
    advertised.linkGraph === linkGraph &&
    advertised.agentThreads === agentThreads &&
    advertised.brainCapabilities?.localFs === brainCapabilities?.localFs &&
    advertised.brainCapabilities?.localGit === brainCapabilities?.localGit &&
    advertised.search?.query === search?.query
  )
    return;
  failure = 'none';
  advertised = {
    brainCapabilities:
      brainCapabilities === null
        ? null
        : { localFs: brainCapabilities.localFs, localGit: brainCapabilities.localGit },
    linkGraph,
    agentThreads,
    search: search === null ? null : { query: search.query },
  };
  notifyListeners();
}

export function subscribeToServerCapabilities(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function __resetServerCapabilitiesStoreForTests(): void {
  forgetServerInfo();
  listeners.clear();
}

registerBrainScopeReset(() => {
  if (forgetServerInfo()) notifyListeners();
});
