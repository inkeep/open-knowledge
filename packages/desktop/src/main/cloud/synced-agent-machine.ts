import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';

type DownStatus = Exclude<BackgroundHostStatus, 'running'>;

export type SyncedAgentState =
  | { readonly kind: 'no-host' }
  | { readonly kind: 'host-down'; readonly connection: number; readonly status: DownStatus }
  | { readonly kind: 'answering'; readonly connection: number }
  | { readonly kind: 'unsupported'; readonly connection: number };

export type SyncedAgentStateKind = SyncedAgentState['kind'];

export type SyncedAgentEvent =
  | { readonly kind: 'host-running' }
  | { readonly kind: 'host-not-running'; readonly status: DownStatus }
  | { readonly kind: 'query-unsupported' };

export type SyncedAgentEventKind = SyncedAgentEvent['kind'];

export type SyncedAgentRefusal = 'no-host' | 'not-answering';

export type SyncedAgentStep =
  | { readonly kind: 'move'; readonly to: SyncedAgentStateKind }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: SyncedAgentRefusal };

const stay: SyncedAgentStep = { kind: 'stay' };
const move = (to: SyncedAgentStateKind): SyncedAgentStep => ({ kind: 'move', to });
const noHost: SyncedAgentStep = { kind: 'refuse', refusal: 'no-host' };

export const SYNCED_AGENT_TRANSITIONS: Readonly<
  Record<SyncedAgentEventKind, Readonly<Record<SyncedAgentStateKind, SyncedAgentStep>>>
> = {
  'host-running': {
    'no-host': noHost,
    'host-down': move('answering'),
    answering: move('answering'),
    unsupported: move('answering'),
  },
  'host-not-running': {
    'no-host': noHost,
    'host-down': move('host-down'),
    answering: move('host-down'),
    unsupported: move('host-down'),
  },
  'query-unsupported': {
    'no-host': noHost,
    'host-down': { kind: 'refuse', refusal: 'not-answering' },
    answering: move('unsupported'),
    unsupported: stay,
  },
};

export const NO_SYNCED_AGENT_HOST: SyncedAgentState = Object.freeze({ kind: 'no-host' });

function connectionOf(state: SyncedAgentState): number {
  return state.kind === 'no-host' ? 0 : state.connection;
}

function enter(state: SyncedAgentState, event: SyncedAgentEvent): SyncedAgentState {
  switch (event.kind) {
    case 'host-running':
      return { kind: 'answering', connection: connectionOf(state) + 1 };
    case 'host-not-running':
      return { kind: 'host-down', connection: connectionOf(state) + 1, status: event.status };
    case 'query-unsupported':
      return { kind: 'unsupported', connection: connectionOf(state) };
  }
}

export function stepSyncedAgent(
  state: SyncedAgentState,
  event: SyncedAgentEvent,
): { readonly step: SyncedAgentStep; readonly next: SyncedAgentState } {
  const step = SYNCED_AGENT_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event) : state };
}

export function syncedAgentStatusEvent(status: BackgroundHostStatus): SyncedAgentEvent {
  return status === 'running' ? { kind: 'host-running' } : { kind: 'host-not-running', status };
}

export function syncedAgentStateOf(status: BackgroundHostStatus | null): SyncedAgentState {
  if (status === null) return NO_SYNCED_AGENT_HOST;
  return status === 'running'
    ? { kind: 'answering', connection: 0 }
    : { kind: 'host-down', connection: 0, status };
}
