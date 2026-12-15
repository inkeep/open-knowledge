import type { ThreadStatus } from '@inkeep/openknowledge-core/acp/thread-protocol';

export type ThreadStartOutcome = 'ready' | 'failed';

export interface ThreadStartState {
  readonly seen: ThreadStatus;
  readonly outcome: ThreadStartOutcome | null;
}

export function isSignInWaitingStatus(status: ThreadStatus): boolean {
  return status === 'auth_required' || status === 'authenticating';
}

export function isStartingStatus(status: ThreadStatus): boolean {
  return status === 'installing' || status === 'spawning' || isSignInWaitingStatus(status);
}

export function threadStartState(status: ThreadStatus): ThreadStartState {
  return { seen: status, outcome: null };
}

function nextStartOutcome(
  status: ThreadStatus,
  previous: ThreadStatus,
  announced: ThreadStartOutcome | null,
): ThreadStartOutcome | null {
  if (isStartingStatus(previous)) {
    if (status === 'ready') return 'ready';
    if (status === 'error' || status === 'exited') return 'failed';
  }
  switch (status) {
    case 'installing':
    case 'spawning':
    case 'auth_required':
    case 'authenticating':
    case 'running':
    case 'awaiting_permission':
      return null;
    case 'ready':
      return announced;
    case 'error':
    case 'exited':
      return announced === 'failed' ? 'failed' : null;
    default:
      return status satisfies never;
  }
}

export function transitionThreadStart(
  state: ThreadStartState,
  status: ThreadStatus,
): ThreadStartState {
  return state.seen === status
    ? state
    : { seen: status, outcome: nextStartOutcome(status, state.seen, state.outcome) };
}
