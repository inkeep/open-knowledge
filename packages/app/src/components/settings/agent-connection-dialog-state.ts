import type { AgentId } from '@inkeep/openknowledge-core/agent-registry';

export type ConnectionDialogState =
  | { readonly kind: 'closed' }
  | {
      readonly kind: 'configuring';
      readonly agentId: AgentId;
    };

export type ConnectionDialogEvent =
  | { readonly kind: 'configure-chosen'; readonly agentId: AgentId }
  | { readonly kind: 'saved' }
  | { readonly kind: 'dismissed' };

export const NO_CONNECTION_DIALOG: ConnectionDialogState = { kind: 'closed' };

export function transitionConnectionDialog(
  state: ConnectionDialogState,
  event: ConnectionDialogEvent,
): ConnectionDialogState {
  switch (event.kind) {
    case 'configure-chosen':
      return state.kind === 'closed' ? { kind: 'configuring', agentId: event.agentId } : state;
    case 'saved':
      return state.kind === 'configuring' ? NO_CONNECTION_DIALOG : state;
    case 'dismissed':
      return state.kind === 'closed' ? state : NO_CONNECTION_DIALOG;
  }
}

export function configuringAgent(state: ConnectionDialogState): AgentId | null {
  return state.kind === 'configuring' ? state.agentId : null;
}
