import type { OkAgentHostEndpoint } from '@inkeep/openknowledge-core/desktop-bridge';
import type { LocalApiClient, LocalApiClientOptions } from '@inkeep/openknowledge-core/local-api';
import { homeKey, type PlaceRef, placeKey } from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { useSyncExternalStore } from 'react';
import { appliedWindowView } from '@/lib/applied-window-report';
import { serverServesAgentThreads, useServerServesAgentThreads } from '@/lib/brain-capabilities';
import {
  getShownBrain,
  registerBrainScopeReset,
  type ShownBrain,
  useShownBrain,
} from '@/lib/brain-scope';
import { hasBrainRuntime } from '@/lib/runtime-profile';

let unavailable = false;

let pending: {
  readonly brain: string | null;
  readonly endpoint: Promise<OkAgentHostEndpoint | null | undefined>;
} | null = null;

const windowReportListeners = new Set<() => void>();
const unavailableListeners = new Set<() => void>();

function setUnavailable(next: boolean): void {
  if (unavailable === next) return;
  unavailable = next;
  for (const listener of unavailableListeners) listener();
}

registerBrainScopeReset(() => {
  pending = null;
  setUnavailable(false);
});

export function windowReportTaken(): void {
  pending = null;
  for (const listener of windowReportListeners) listener();
}

export function subscribeWindowReportTaken(listener: () => void): () => void {
  windowReportListeners.add(listener);
  return () => {
    windowReportListeners.delete(listener);
  };
}

export function shownHome(
  brain: ShownBrain | null,
  view: WindowView | null = appliedWindowView(),
): PlaceRef | undefined {
  return brain === null && view?.kind === 'home' ? view.place : undefined;
}

function homePlaceOf(brain: ShownBrain | null) {
  const home = shownHome(brain);
  return home === undefined ? undefined : placeKey(home);
}

function brainKeyOf(brain: ShownBrain | null): string | null {
  if (brain === null) {
    const home = shownHome(null);
    return home === undefined ? null : homeKey(home);
  }
  if (brain.kind === 'lone-file') return `lone-file:${brain.server}:${brain.documentName}`;
  return `${brain.kind}:${brain.brain.brainId}`;
}

function brainIdOf(brain: ShownBrain | null): string | null {
  return brain === null || brain.kind === 'lone-file' ? null : brain.brain.brainId;
}

export function desktopRunsAgents(): boolean {
  return globalThis.window?.okDesktop?.agents !== undefined;
}

export function desktopHostsAgents(): boolean {
  return (
    desktopRunsAgents() &&
    (hasBrainRuntime() || globalThis.window?.okDesktop?.windowKind === 'main') &&
    getShownBrain()?.kind !== 'lone-file'
  );
}

function hostsAgentChatsIn(brain: ShownBrain | null, serverServesThreads: boolean): boolean {
  return brain?.kind !== 'lone-file' && (serverServesThreads || desktopHostsAgents());
}

export function hostsAgentChats(): boolean {
  return hostsAgentChatsIn(getShownBrain(), serverServesAgentThreads());
}

export function useHostsAgentChats(): boolean {
  return hostsAgentChatsIn(useShownBrain(), useServerServesAgentThreads());
}

function requestAgentHostEndpoint(
  brain: ShownBrain | null,
): Promise<OkAgentHostEndpoint | null | undefined> {
  const agents = globalThis.window?.okDesktop?.agents;
  if (agents === undefined || !desktopHostsAgents()) return Promise.resolve(null);
  const key = brainKeyOf(brain);
  if (pending?.brain === key) return pending.endpoint;
  const request = {
    brain: key,
    endpoint: agents.endpoint().then(
      (answer) => {
        if (answer.brainId === brainIdOf(brain) && answer.homePlace === homePlaceOf(brain))
          return answer.endpoint;
        if (pending === request) pending = null;
        return undefined;
      },
      (error: unknown) => {
        if (pending === request) pending = null;
        throw error;
      },
    ),
  };
  pending = request;
  return request.endpoint;
}

export function agentHostUnavailable(): boolean {
  return unavailable;
}

function subscribeAgentHostUnavailable(listener: () => void): () => void {
  unavailableListeners.add(listener);
  return () => {
    unavailableListeners.delete(listener);
  };
}

export function useAgentHostUnavailable(): boolean {
  return useSyncExternalStore(
    subscribeAgentHostUnavailable,
    agentHostUnavailable,
    agentHostUnavailable,
  );
}

export function noteAgentHostAnswer(endpoint: OkAgentHostEndpoint | null): void {
  if (endpoint === null && !unavailable)
    console.warn(JSON.stringify({ event: 'agent-host-unavailable' }));
  setUnavailable(endpoint === null);
}

export function retryAgentHost(): void {
  windowReportTaken();
}

export function agentThreadEndpoint(
  brain: ShownBrain | null,
): Promise<OkAgentHostEndpoint | null | undefined> {
  return requestAgentHostEndpoint(brain).catch((error: unknown) => {
    console.warn('[agent-host] endpoint request failed', error);
    return null;
  });
}

export async function agentHostEndpoint(
  brain: ShownBrain | null,
): Promise<OkAgentHostEndpoint | null> {
  return (await agentThreadEndpoint(brain)) ?? null;
}

export async function connectAgentHostApi({
  observe,
  ...options
}: Pick<LocalApiClientOptions, 'validation' | 'timeoutMs'> & {
  readonly observe?: (response: Response) => void;
}): Promise<LocalApiClient | undefined> {
  const endpoint = await requestAgentHostEndpoint(getShownBrain());
  if (endpoint == null) return undefined;
  const { createLocalApiClient } = await import('@inkeep/openknowledge-core/local-api');
  return createLocalApiClient({
    ...options,
    origin: endpoint.apiBase,
    headers: { authorization: `Bearer ${endpoint.token}` },
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      observe?.(response);
      return response;
    },
  });
}
