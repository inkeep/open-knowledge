import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { CreatedWorkspace, ExistingWorkspaces, SetupAccountState } from './setup-workspace';

export type SignedInSetupAccount = Extract<SetupAccountState, { status: 'signed-in' }>;

export type SetupPageState =
  | { readonly kind: 'loading'; readonly attempt: number }
  | { readonly kind: 'unreachable'; readonly attempt: number }
  | { readonly kind: 'signing-in' }
  | {
      readonly kind: 'choosing';
      readonly api: PublicApiClient;
      readonly account: SignedInSetupAccount;
    }
  | {
      readonly kind: 'inviting';
      readonly api: PublicApiClient;
      readonly account: SignedInSetupAccount;
      readonly workspace: CreatedWorkspace;
    };

export type SetupPageEvent =
  | { readonly kind: 'client-missing' }
  | {
      readonly kind: 'account-answered';
      readonly api: PublicApiClient;
      readonly account: SetupAccountState;
    }
  | { readonly kind: 'retry-chosen' }
  | { readonly kind: 'team-created'; readonly workspace: CreatedWorkspace }
  | { readonly kind: 'workspaces-rechecked'; readonly workspaces: ExistingWorkspaces };

export const INITIAL_SETUP_PAGE: SetupPageState = { kind: 'loading', attempt: 0 };

function answeredPage(
  attempt: number,
  api: PublicApiClient,
  account: SetupAccountState,
): SetupPageState {
  switch (account.status) {
    case 'signed-in':
      return { kind: 'choosing', api, account };
    case 'signed-out':
      return { kind: 'signing-in' };
    case 'unavailable':
      return { kind: 'unreachable', attempt };
  }
}

export function transitionSetupPage(state: SetupPageState, event: SetupPageEvent): SetupPageState {
  switch (event.kind) {
    case 'client-missing':
      return state.kind === 'loading' ? { kind: 'unreachable', attempt: state.attempt } : state;
    case 'account-answered':
      return state.kind === 'loading'
        ? answeredPage(state.attempt, event.api, event.account)
        : state;
    case 'retry-chosen':
      return state.kind === 'unreachable' ? { kind: 'loading', attempt: state.attempt + 1 } : state;
    case 'team-created':
      return state.kind === 'choosing'
        ? { kind: 'inviting', api: state.api, account: state.account, workspace: event.workspace }
        : state;
    case 'workspaces-rechecked':
      return state.kind === 'choosing' &&
        event.workspaces !== 'unknown' &&
        event.workspaces !== state.account.workspaces
        ? { ...state, account: { ...state.account, workspaces: event.workspaces } }
        : state;
  }
}
