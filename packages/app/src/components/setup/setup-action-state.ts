export type SetupAction =
  | { readonly kind: 'joining'; readonly workspaceId: string }
  | { readonly kind: 'declining'; readonly workspaceId: string }
  | { readonly kind: 'opening-file'; readonly invitationId: string }
  | { readonly kind: 'creating' };

type PageLeavingAction = Extract<
  SetupAction,
  { readonly kind: 'joining' | 'opening-file' | 'creating' }
>;

export type SetupActionState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'leaving'; readonly after: PageLeavingAction }
  | SetupAction;

export type SetupActionEvent =
  | { readonly kind: 'action-started'; readonly action: SetupAction }
  | { readonly kind: 'leaving-page' }
  | { readonly kind: 'page-restored' }
  | { readonly kind: 'action-settled' };

export const SETUP_ACTION_IDLE: SetupActionState = { kind: 'idle' };

export function transitionSetupAction(
  state: SetupActionState,
  event: SetupActionEvent,
): SetupActionState {
  switch (event.kind) {
    case 'action-started':
      return state.kind === 'idle' ? event.action : state;
    case 'leaving-page':
      return state.kind === 'joining' || state.kind === 'opening-file' || state.kind === 'creating'
        ? { kind: 'leaving', after: state }
        : state;
    case 'page-restored':
      return state.kind === 'leaving' ? SETUP_ACTION_IDLE : state;
    case 'action-settled':
      return SETUP_ACTION_IDLE;
  }
}

function currentAction(state: SetupActionState): SetupAction | null {
  switch (state.kind) {
    case 'idle':
      return null;
    case 'leaving':
      return state.after;
    case 'joining':
    case 'declining':
    case 'opening-file':
    case 'creating':
      return state;
  }
}

export function actionWorkspaceId(state: SetupActionState): string | null {
  const action = currentAction(state);
  return action?.kind === 'joining' || action?.kind === 'declining' ? action.workspaceId : null;
}

export function joiningWorkspaceId(state: SetupActionState): string | null {
  const action = currentAction(state);
  return action?.kind === 'joining' ? action.workspaceId : null;
}

export function openingInvitationId(state: SetupActionState): string | null {
  const action = currentAction(state);
  return action?.kind === 'opening-file' ? action.invitationId : null;
}

export function isCreating(state: SetupActionState): boolean {
  return currentAction(state)?.kind === 'creating';
}
