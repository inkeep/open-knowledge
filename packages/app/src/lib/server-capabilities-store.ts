import { registerBrainScopeReset } from './brain-scope';

interface LocalFilesCapability {
  readonly localFs: boolean;
}

interface SearchCapability {
  readonly query: boolean;
}

export interface AdvertisedServerCapabilities {
  readonly brainCapabilities: LocalFilesCapability | null;
  readonly linkGraph: boolean | null;
  readonly agentThreads: boolean | null;
  readonly search: SearchCapability | null;
}

type ServerInfoFailure = 'none' | 'retryable' | 'refused';

let advertised: AdvertisedServerCapabilities | null = null;
let openingAgentThreads: boolean | null | undefined;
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

export function getServerAgentThreads(): boolean | null {
  return advertised === null ? (openingAgentThreads ?? null) : advertised.agentThreads;
}

export function isAgentThreadCapabilityPending(): boolean {
  return openingAgentThreads === undefined && advertised === null && failure === 'none';
}

export function setOpeningAgentThreads(value: boolean | null): void {
  if (advertised !== null || openingAgentThreads === value) return;
  openingAgentThreads = value;
  notifyListeners();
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
  if (isAgentThreadCapabilityPending()) return false;
  advertised = null;
  openingAgentThreads = undefined;
  failure = 'none';
  return true;
}

export function setAdvertisedServerCapabilities(next: {
  readonly brainCapabilities?: LocalFilesCapability | undefined;
  readonly linkGraph?: boolean | undefined;
  readonly agentThreads?: boolean | undefined;
  readonly search?: SearchCapability | undefined;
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
    advertised.search?.query === search?.query
  )
    return;
  failure = 'none';
  advertised = {
    brainCapabilities: brainCapabilities === null ? null : { localFs: brainCapabilities.localFs },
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
