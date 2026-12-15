import type {
  CloudSignInMethods,
  CloudSocialProvider,
} from '@inkeep/openknowledge-core/cloud-constants';
import type { SocialSignInResult, WelcomeError, WelcomeQuery } from './welcome';

interface WelcomeFailure {
  readonly error: WelcomeError;
  readonly provider: CloudSocialProvider | null;
}

type WelcomeStart =
  | { readonly kind: 'idle' }
  | { readonly kind: 'starting'; readonly provider: CloudSocialProvider }
  | { readonly kind: 'leaving'; readonly provider: CloudSocialProvider };

type WelcomeFocus =
  | { readonly target: 'first-option' }
  | { readonly target: 'retry' }
  | { readonly target: 'provider'; readonly provider: CloudSocialProvider };

export type WelcomeState = {
  readonly attempt: number;
  readonly failure: WelcomeFailure | null;
  readonly focus: WelcomeFocus | null;
} & (
  | { readonly status: 'loading' }
  | { readonly status: 'unavailable' }
  | {
      readonly status: 'ready';
      readonly methods: CloudSignInMethods;
      readonly start: WelcomeStart;
    }
);

export type WelcomeEvent =
  | {
      readonly kind: 'methods-answered';
      readonly attempt: number;
      readonly methods: CloudSignInMethods | null;
    }
  | { readonly kind: 'retry-chosen' }
  | { readonly kind: 'method-changed'; readonly query: WelcomeQuery }
  | { readonly kind: 'start-chosen'; readonly provider: CloudSocialProvider }
  | {
      readonly kind: 'start-answered';
      readonly provider: CloudSocialProvider;
      readonly outcome: SocialSignInResult['status'];
    }
  | { readonly kind: 'page-restored' };

const IDLE: WelcomeStart = { kind: 'idle' };

export function initialWelcomeState(query: WelcomeQuery): WelcomeState {
  return {
    status: 'loading',
    attempt: 0,
    failure: query.error === null ? null : { error: query.error, provider: query.provider },
    focus: null,
  };
}

export function transitionWelcome(state: WelcomeState, event: WelcomeEvent): WelcomeState {
  switch (event.kind) {
    case 'methods-answered': {
      if (state.status !== 'loading' || event.attempt !== state.attempt) return state;
      const retried = state.attempt > 0;
      return event.methods === null
        ? { ...state, status: 'unavailable', focus: retried ? { target: 'retry' } : null }
        : {
            ...state,
            status: 'ready',
            methods: event.methods,
            start: IDLE,
            focus: retried ? { target: 'first-option' } : null,
          };
    }
    case 'retry-chosen':
      if (state.status !== 'unavailable') return state;
      return { ...state, status: 'loading', attempt: state.attempt + 1, focus: null };
    case 'method-changed':
      if (state.status !== 'ready') return state;
      return {
        ...state,
        start: IDLE,
        failure:
          event.query.error === null
            ? null
            : { error: event.query.error, provider: event.query.provider },
        focus: event.query.emailCode ? null : { target: 'first-option' },
      };
    case 'start-chosen':
      if (state.status !== 'ready' || state.start.kind !== 'idle') return state;
      return {
        ...state,
        start: { kind: 'starting', provider: event.provider },
        failure: null,
        focus: null,
      };
    case 'start-answered':
      if (
        state.status !== 'ready' ||
        state.start.kind !== 'starting' ||
        state.start.provider !== event.provider
      )
        return state;
      return event.outcome === 'started'
        ? { ...state, start: { kind: 'leaving', provider: event.provider }, focus: null }
        : {
            ...state,
            start: IDLE,
            failure: {
              error: event.outcome === 'failed' ? 'provider-unavailable' : event.outcome,
              provider: event.provider,
            },
            focus: { target: 'provider', provider: event.provider },
          };
    case 'page-restored':
      if (state.status !== 'ready' || state.start.kind === 'idle') return state;
      return { ...state, start: IDLE, focus: null };
  }
}

export function startingProvider(state: WelcomeState): CloudSocialProvider | null {
  if (state.status !== 'ready') return null;
  switch (state.start.kind) {
    case 'idle':
      return null;
    case 'starting':
    case 'leaving':
      return state.start.provider;
  }
}
