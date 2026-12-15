export type SignOutState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'requesting' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'leaving' };

export type SignOutEvent =
  | { readonly kind: 'requested' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'answered' };

export const NOT_SIGNING_OUT: SignOutState = { kind: 'idle' };

export function signOutBusy(state: SignOutState): boolean {
  return state.kind === 'requesting' || state.kind === 'leaving';
}

export function transitionSignOut(state: SignOutState, event: SignOutEvent): SignOutState {
  switch (event.kind) {
    case 'requested':
      return signOutBusy(state) ? state : { kind: 'requesting' };
    case 'refused':
      return state.kind === 'requesting' ? { kind: 'failed' } : state;
    case 'answered':
      return state.kind === 'requesting' ? { kind: 'leaving' } : state;
  }
}
