export type ArrivalWaitState =
  | { readonly kind: 'waiting'; readonly retried: boolean }
  | { readonly kind: 'slow' }
  | { readonly kind: 'retrying'; readonly deadline: 'running' | 'passed' };

export type ArrivalWaitEvent =
  | { readonly kind: 'deadline-passed' }
  | { readonly kind: 'retry-started' }
  | { readonly kind: 'retry-settled' };

export const INITIAL_ARRIVAL_WAIT: ArrivalWaitState = { kind: 'waiting', retried: false };

export function transitionArrivalWait(
  state: ArrivalWaitState,
  event: ArrivalWaitEvent,
): ArrivalWaitState {
  switch (event.kind) {
    case 'deadline-passed':
      if (state.kind === 'waiting') return { kind: 'slow' };
      if (state.kind === 'retrying') return { kind: 'retrying', deadline: 'passed' };
      return state;
    case 'retry-started':
      return state.kind === 'retrying' ? state : { kind: 'retrying', deadline: 'running' };
    case 'retry-settled':
      if (state.kind !== 'retrying') return state;
      return state.deadline === 'running' ? { kind: 'waiting', retried: true } : { kind: 'slow' };
  }
}

export function arrivalDeadlineRunning(state: ArrivalWaitState): boolean {
  switch (state.kind) {
    case 'waiting':
      return true;
    case 'slow':
      return false;
    case 'retrying':
      return state.deadline === 'running';
  }
}

export type ArrivalView =
  | { readonly kind: 'waiting'; readonly retry: 'hidden' | 'offered' | 'pending' }
  | { readonly kind: 'slow'; readonly retry: 'offered' | 'pending' }
  | { readonly kind: 'read-failed'; readonly retry: 'offered' | 'pending' };

export function deriveArrivalView(wait: ArrivalWaitState, readFailed: boolean): ArrivalView {
  if (readFailed)
    return { kind: 'read-failed', retry: wait.kind === 'retrying' ? 'pending' : 'offered' };
  switch (wait.kind) {
    case 'waiting':
      return { kind: 'waiting', retry: wait.retried ? 'offered' : 'hidden' };
    case 'slow':
      return { kind: 'slow', retry: 'offered' };
    case 'retrying':
      return { kind: wait.deadline === 'running' ? 'waiting' : 'slow', retry: 'pending' };
  }
}

export type ArrivalExit =
  | { readonly kind: 'staying' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'session-ended' };

export function deriveArrivalExit(facts: {
  readonly listed: boolean;
  readonly sessionEnded: boolean;
}): ArrivalExit {
  if (facts.sessionEnded) return { kind: 'session-ended' };
  if (facts.listed) return { kind: 'ready' };
  return { kind: 'staying' };
}
