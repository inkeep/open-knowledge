import type { CloudCredential } from '@inkeep/openknowledge-daemon/bindings';

export type HeldCredential =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'held';
      readonly credential: CloudCredential;
      readonly principal: string | null;
    };

export type CredentialRefresh = 'ok' | 'retrying';

export interface BrainCredentialState {
  readonly revision: number;
  readonly held: HeldCredential;
  readonly refresh: CredentialRefresh;
}

export type BrainCredentialEvent =
  | { readonly kind: 'signed-out' }
  | {
      readonly kind: 'authorized';
      readonly credential: CloudCredential;
      readonly principal: string | null;
    }
  | { readonly kind: 'refresh-failed'; readonly signInRequired: boolean }
  | { readonly kind: 'reset' };

export type BrainCredentialTimer =
  | { readonly kind: 'renew'; readonly inMs: number }
  | { readonly kind: 'retry' }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'keep' };

export const CREDENTIAL_RENEW_LEAD_MS = 60_000;

const NONE: HeldCredential = Object.freeze({ kind: 'none' });

export const BRAIN_CREDENTIAL_UNREAD: BrainCredentialState = Object.freeze({
  revision: 0,
  held: NONE,
  refresh: 'ok',
});

export function stepBrainCredential(
  state: BrainCredentialState,
  event: BrainCredentialEvent,
  now: number,
): {
  readonly next: BrainCredentialState;
  readonly timer: BrainCredentialTimer;
  readonly announce: boolean;
} {
  switch (event.kind) {
    case 'signed-out': {
      const changed = state.held.kind === 'held';
      return {
        next: { revision: state.revision + (changed ? 1 : 0), held: NONE, refresh: 'ok' },
        timer: { kind: 'keep' },
        announce: true,
      };
    }
    case 'authorized': {
      const changed = state.held.kind === 'none' || state.held.principal !== event.principal;
      return {
        next: {
          revision: state.revision + (changed ? 1 : 0),
          held: { kind: 'held', credential: event.credential, principal: event.principal },
          refresh: 'ok',
        },
        timer: {
          kind: 'renew',
          inMs: event.credential.expiresAt - now - CREDENTIAL_RENEW_LEAD_MS,
        },
        announce: true,
      };
    }
    case 'refresh-failed':
      return {
        next: { ...state, refresh: event.signInRequired ? 'ok' : 'retrying' },
        timer: event.signInRequired ? { kind: 'cancel' } : { kind: 'retry' },
        announce: false,
      };
    case 'reset':
      return {
        next: { revision: state.revision + 1, held: NONE, refresh: 'ok' },
        timer: { kind: 'cancel' },
        announce: true,
      };
  }
}

export function usableCredential(state: BrainCredentialState, now: number): CloudCredential | null {
  return state.held.kind === 'held' && state.held.credential.expiresAt > now
    ? state.held.credential
    : null;
}
