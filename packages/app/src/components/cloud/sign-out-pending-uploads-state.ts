import type {
  CloudSignOutPending,
  CloudSignOutPendingChoice,
} from '@inkeep/openknowledge-core/desktop-bridge';

export type SignOutPromptState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'counting'; readonly request: number; readonly shown: boolean }
  | { readonly kind: 'choose'; readonly pending: CloudSignOutPending }
  | {
      readonly kind: 'waiting';
      readonly pending: CloudSignOutPending;
      readonly polling: number | null;
    };

export type SignOutPromptEvent =
  | { readonly kind: 'sign-out-asked'; readonly request: number }
  | { readonly kind: 'count-slow'; readonly request: number }
  | { readonly kind: 'counted'; readonly request: number; readonly pending: CloudSignOutPending }
  | { readonly kind: 'count-failed'; readonly request: number }
  | { readonly kind: 'wait-chosen' }
  | { readonly kind: 'poll-started'; readonly request: number }
  | { readonly kind: 'polled'; readonly request: number; readonly pending: CloudSignOutPending }
  | { readonly kind: 'poll-failed'; readonly request: number }
  | { readonly kind: 'keep-chosen' }
  | { readonly kind: 'discard-chosen' }
  | { readonly kind: 'stay-chosen' };

type IdleSignOutPrompt = Extract<SignOutPromptState, { readonly kind: 'idle' }>;

export type SignOutPromptStep =
  | { readonly state: SignOutPromptState; readonly proceed: null }
  | { readonly state: IdleSignOutPrompt; readonly proceed: CloudSignOutPendingChoice };

export const IDLE_SIGN_OUT_PROMPT: IdleSignOutPrompt = { kind: 'idle' };

function stay(state: SignOutPromptState): SignOutPromptStep {
  return { state, proceed: null };
}

function signOut(choice: CloudSignOutPendingChoice): SignOutPromptStep {
  return { state: IDLE_SIGN_OUT_PROMPT, proceed: choice };
}

function counted(pending: CloudSignOutPending): SignOutPromptStep {
  return pending.pending === 0 ? signOut('keep') : stay({ kind: 'choose', pending });
}

function waitedFor(pending: CloudSignOutPending): SignOutPromptStep {
  return pending.uploading === 0
    ? signOut('keep')
    : stay({ kind: 'waiting', pending, polling: null });
}

function fromCounting(
  state: Extract<SignOutPromptState, { readonly kind: 'counting' }>,
  event: SignOutPromptEvent,
): SignOutPromptStep {
  switch (event.kind) {
    case 'count-slow':
      return event.request === state.request && !state.shown
        ? stay({ ...state, shown: true })
        : stay(state);
    case 'counted':
      return event.request === state.request ? counted(event.pending) : stay(state);
    case 'count-failed':
      return event.request === state.request ? signOut('keep') : stay(state);
    case 'keep-chosen':
      return signOut('keep');
    case 'stay-chosen':
      return stay(IDLE_SIGN_OUT_PROMPT);
    default:
      return stay(state);
  }
}

function fromChoose(
  state: Extract<SignOutPromptState, { readonly kind: 'choose' }>,
  event: SignOutPromptEvent,
): SignOutPromptStep {
  switch (event.kind) {
    case 'keep-chosen':
      return signOut('keep');
    case 'discard-chosen':
      return state.pending.online ? signOut('discard') : stay(state);
    case 'wait-chosen':
      return state.pending.online ? waitedFor(state.pending) : stay(state);
    case 'stay-chosen':
      return stay(IDLE_SIGN_OUT_PROMPT);
    default:
      return stay(state);
  }
}

function fromWaiting(
  state: Extract<SignOutPromptState, { readonly kind: 'waiting' }>,
  event: SignOutPromptEvent,
): SignOutPromptStep {
  switch (event.kind) {
    case 'poll-started':
      return state.polling === null ? stay({ ...state, polling: event.request }) : stay(state);
    case 'polled':
      return event.request === state.polling ? waitedFor(event.pending) : stay(state);
    case 'poll-failed':
      return event.request === state.polling ? stay({ ...state, polling: null }) : stay(state);
    case 'keep-chosen':
      return signOut('keep');
    case 'stay-chosen':
      return stay(IDLE_SIGN_OUT_PROMPT);
    default:
      return stay(state);
  }
}

export function stepSignOutPrompt(
  state: SignOutPromptState,
  event: SignOutPromptEvent,
): SignOutPromptStep {
  switch (state.kind) {
    case 'idle':
      return event.kind === 'sign-out-asked'
        ? stay({ kind: 'counting', request: event.request, shown: false })
        : stay(state);
    case 'counting':
      return fromCounting(state, event);
    case 'choose':
      return fromChoose(state, event);
    case 'waiting':
      return fromWaiting(state, event);
    default:
      return state satisfies never;
  }
}

export function isSignOutPromptOpen(state: SignOutPromptState): boolean {
  switch (state.kind) {
    case 'idle':
      return false;
    case 'counting':
      return state.shown;
    case 'choose':
    case 'waiting':
      return true;
    default:
      return state satisfies never;
  }
}
