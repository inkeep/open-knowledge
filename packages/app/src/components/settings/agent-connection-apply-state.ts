import type { SatisfierId } from '@inkeep/openknowledge-core/agent-registry';
import type { ApplyAgentConnectionsResult } from '@/lib/agent-connections';

export interface SharedRemovalChoice {
  readonly peers: string;
  readonly tools: string | null;
  readonly copies: number;
  readonly path: string | null;
  readonly peerSatisfierIds: readonly SatisfierId[];
}

export type ConnectionApplyNotice =
  | { readonly kind: 'invalid'; readonly message: string }
  | { readonly kind: 'saved-not-ready'; readonly message: string }
  | { readonly kind: 'failed'; readonly result: ApplyAgentConnectionsResult }
  | { readonly kind: 'shared'; readonly choice: SharedRemovalChoice };

export type ConnectionApplyState =
  | { readonly kind: 'editing'; readonly notice: ConnectionApplyNotice | null }
  | { readonly kind: 'applying'; readonly widening: readonly SatisfierId[] };

export type ConnectionApplyOutcome =
  | { readonly kind: 'applied' }
  | Exclude<ConnectionApplyNotice, { readonly kind: 'invalid' }>;

export type ConnectionApplyEvent =
  | { readonly kind: 'edited' }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'submitted' }
  | { readonly kind: 'answered'; readonly outcome: ConnectionApplyOutcome };

export const EDITING_CONNECTION: ConnectionApplyState = { kind: 'editing', notice: null };

export function transitionConnectionApply(
  state: ConnectionApplyState,
  event: ConnectionApplyEvent,
): ConnectionApplyState {
  switch (event.kind) {
    case 'edited':
      return state.kind === 'editing' && state.notice !== null && state.notice.kind !== 'failed'
        ? EDITING_CONNECTION
        : state;
    case 'refused':
      return state.kind === 'editing'
        ? { kind: 'editing', notice: { kind: 'invalid', message: event.message } }
        : state;
    case 'submitted':
      if (state.kind !== 'editing') return state;
      if (state.notice?.kind !== 'shared') return { kind: 'applying', widening: [] };
      return state.notice.choice.peerSatisfierIds.length === 0
        ? state
        : { kind: 'applying', widening: state.notice.choice.peerSatisfierIds };
    case 'answered':
      if (state.kind !== 'applying') return state;
      return event.outcome.kind === 'applied'
        ? EDITING_CONNECTION
        : { kind: 'editing', notice: event.outcome };
  }
}

export function sharedChoiceOf(state: ConnectionApplyState): SharedRemovalChoice | null {
  return state.kind === 'editing' && state.notice?.kind === 'shared' ? state.notice.choice : null;
}

export function canWiden(choice: SharedRemovalChoice | null): boolean {
  return choice !== null && choice.peerSatisfierIds.length > 0;
}
