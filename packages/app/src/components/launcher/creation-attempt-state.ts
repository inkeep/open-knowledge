import type { CreateBrainFailure, CreateBrainInput, CreationReach } from './web-launcher-data';

export type CreationAttemptState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'sending';
      readonly attempt: number;
      readonly request: CreateBrainInput;
      readonly announced: boolean;
    }
  | {
      readonly kind: 'waiting';
      readonly attempt: number;
      readonly request: CreateBrainInput;
      readonly announced: boolean;
      readonly reach: CreationReach;
    }
  | {
      readonly kind: 'failed';
      readonly attempt: number;
      readonly request: CreateBrainInput;
      readonly failure: CreateBrainFailure;
    };

export type CreationAttemptEvent =
  | { readonly kind: 'submitted'; readonly attempt: number; readonly request: CreateBrainInput }
  | { readonly kind: 'accepted'; readonly attempt: number }
  | { readonly kind: 'announce-due'; readonly attempt: number }
  | { readonly kind: 'reach-changed'; readonly attempt: number; readonly reach: CreationReach }
  | { readonly kind: 'refused'; readonly attempt: number; readonly failure: CreateBrainFailure }
  | { readonly kind: 'finished'; readonly attempt: number }
  | { readonly kind: 'abandoned'; readonly attempt: number };

type CreationInFlight = Extract<CreationAttemptState, { kind: 'sending' | 'waiting' }>;

export const NO_CREATION: CreationAttemptState = { kind: 'idle' };

export function creationInFlight(state: CreationAttemptState): CreationInFlight | null {
  return state.kind === 'sending' || state.kind === 'waiting' ? state : null;
}

export function transitionCreationAttempt(
  state: CreationAttemptState,
  event: CreationAttemptEvent,
): CreationAttemptState {
  if (event.kind === 'submitted')
    return creationInFlight(state) === null
      ? { kind: 'sending', attempt: event.attempt, request: event.request, announced: false }
      : state;
  if (state.kind === 'idle' || state.attempt !== event.attempt) return state;
  switch (event.kind) {
    case 'accepted':
      return state.kind === 'sending'
        ? {
            kind: 'waiting',
            attempt: state.attempt,
            request: state.request,
            announced: state.announced,
            reach: 'reachable',
          }
        : state;
    case 'announce-due':
      return state.kind === 'failed' || state.announced ? state : { ...state, announced: true };
    case 'reach-changed':
      return state.kind === 'waiting' && state.reach !== event.reach
        ? { ...state, reach: event.reach }
        : state;
    case 'refused':
      return state.kind === 'failed'
        ? state
        : {
            kind: 'failed',
            attempt: state.attempt,
            request: state.request,
            failure: event.failure,
          };
    case 'finished':
      return state.kind === 'failed' ? state : NO_CREATION;
    case 'abandoned':
      return NO_CREATION;
  }
}
