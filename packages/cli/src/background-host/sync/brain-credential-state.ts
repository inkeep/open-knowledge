import type { CloudCredential } from '@inkeep/openknowledge-daemon/bindings';

export type HeldCredential =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'held';
      readonly credential: CloudCredential;
      readonly principal: string | null;
    };

export type CredentialRefresh =
  | { readonly kind: 'ok' }
  | { readonly kind: 'retrying' }
  | { readonly kind: 'not-found'; readonly inMs: number }
  | { readonly kind: 'deleted' };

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
  | { readonly kind: 'refresh-failed'; readonly reason: 'sign-in-required' | 'not-found' | 'other' }
  | { readonly kind: 'reset' }
  | { readonly kind: 'deleted' };

export type BrainCredentialTimer =
  | { readonly kind: 'renew'; readonly inMs: number }
  | { readonly kind: 'retry'; readonly inMs: number }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'keep' };

export const CREDENTIAL_RENEW_LEAD_MS = 60_000;
const RETRY_MS = 30_000;
const NOT_FOUND_MAX_MS = 10 * 60_000;

const NONE: HeldCredential = Object.freeze({ kind: 'none' });
const OK: CredentialRefresh = Object.freeze({ kind: 'ok' });
const DELETED: CredentialRefresh = Object.freeze({ kind: 'deleted' });

export const BRAIN_CREDENTIAL_UNREAD: BrainCredentialState = Object.freeze({
  revision: 0,
  held: NONE,
  refresh: OK,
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
  if (state.refresh.kind === 'deleted')
    return { next: state, timer: { kind: 'keep' }, announce: false };
  switch (event.kind) {
    case 'signed-out': {
      const changed = state.held.kind === 'held';
      return {
        next: { revision: state.revision + (changed ? 1 : 0), held: NONE, refresh: OK },
        timer: state.refresh.kind === 'not-found' ? { kind: 'cancel' } : { kind: 'keep' },
        announce: true,
      };
    }
    case 'authorized': {
      const changed = state.held.kind === 'none' || state.held.principal !== event.principal;
      return {
        next: {
          revision: state.revision + (changed ? 1 : 0),
          held: { kind: 'held', credential: event.credential, principal: event.principal },
          refresh: OK,
        },
        timer: {
          kind: 'renew',
          inMs: event.credential.expiresAt - now - CREDENTIAL_RENEW_LEAD_MS,
        },
        announce: true,
      };
    }
    case 'refresh-failed': {
      if (event.reason === 'sign-in-required')
        return { next: { ...state, refresh: OK }, timer: { kind: 'cancel' }, announce: false };
      const inMs =
        event.reason === 'not-found' && state.refresh.kind === 'not-found'
          ? Math.min(state.refresh.inMs * 2, NOT_FOUND_MAX_MS)
          : RETRY_MS;
      const refresh: CredentialRefresh =
        event.reason === 'not-found' ? { kind: 'not-found', inMs } : { kind: 'retrying' };
      return {
        next: { ...state, refresh },
        timer: { kind: 'retry', inMs },
        announce: false,
      };
    }
    case 'reset':
      return {
        next: { revision: state.revision + 1, held: NONE, refresh: OK },
        timer: { kind: 'cancel' },
        announce: true,
      };
    case 'deleted':
      return {
        next: {
          revision: state.revision + (state.held.kind === 'held' ? 1 : 0),
          held: NONE,
          refresh: DELETED,
        },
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
