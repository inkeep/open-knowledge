import type {
  ThreadRefusalReason,
  ThreadStatus,
} from '@inkeep/openknowledge-core/acp/thread-protocol';

export type ThreadPhase = 'live' | 'closing' | 'archiving' | 'archived';

export type ThreadRestart = 'idle' | 'resuming' | 'retrying';

export interface ThreadCommandState {
  readonly phase: ThreadPhase;
  readonly restart: ThreadRestart;
  readonly signingIn: boolean;
  readonly status: ThreadStatus;
  readonly session: 'open' | 'none';
}

export type ThreadCommand =
  | 'prompt'
  | 'configure'
  | 'resume'
  | 'retry'
  | 'sign-in'
  | 'delete'
  | 'rename';

export interface ThreadRefusal {
  readonly reason: ThreadRefusalReason;
  readonly message: string;
}

function refusal(reason: ThreadRefusalReason, message: string): ThreadRefusal {
  return { reason, message };
}

export const NO_LIVE_SESSION: ThreadRefusal = refusal(
  'no-session',
  'thread has no live agent session',
);

export const RESTARTED_DURING_SIGN_IN: ThreadRefusal = refusal(
  'restarted-during-sign-in',
  'the thread was restarted during the sign-in',
);

export function queueFull(limit: number): ThreadRefusal {
  return refusal('queue-full', `${limit} messages are already waiting — let the agent catch up`);
}

export function closedDuring(operation: 'resume' | 'retry' | 'sign-in'): ThreadRefusal {
  return refusal('closed-during-operation', `thread closed during ${operation}`);
}

const CLOSING: ThreadRefusal = refusal('closing', 'the thread is closing');

function settling(phase: ThreadPhase): boolean {
  return phase === 'closing' || phase === 'archiving';
}

function restartRefusal(restart: Exclude<ThreadRestart, 'idle'>): ThreadRefusal {
  return restart === 'resuming'
    ? refusal('resuming', 'the thread is still resuming')
    : refusal('retrying', 'the thread is starting over — wait for the retry');
}

export function refuseThreadCommand(
  state: ThreadCommandState,
  command: ThreadCommand,
): ThreadRefusal | null {
  switch (command) {
    case 'prompt':
      if (settling(state.phase)) return CLOSING;
      if (state.phase === 'archived') {
        return refusal('archived', 'the thread is archived — resume it first');
      }
      if (state.restart !== 'idle') return restartRefusal(state.restart);
      if (state.signingIn) return refusal('signing-in', 'the thread is still signing in');
      return state.session === 'none' ? NO_LIVE_SESSION : null;
    case 'configure':
      if (state.phase === 'closing') return CLOSING;
      if (state.phase === 'archiving' || state.phase === 'archived') return null;
      if (state.restart !== 'idle') return restartRefusal(state.restart);
      return state.session === 'none' ? NO_LIVE_SESSION : null;
    case 'resume':
      if (settling(state.phase)) return CLOSING;
      if (state.phase === 'live') return refusal('not-archived', 'thread is not archived');
      if (state.restart === 'resuming') {
        return refusal('resuming', 'a resume is already in progress');
      }
      if (state.restart === 'retrying') return restartRefusal('retrying');
      return null;
    case 'retry':
      if (settling(state.phase)) return CLOSING;
      if (state.phase === 'archived') {
        return refusal('archived', 'the thread is archived — resume it instead');
      }
      if (state.status !== 'error' && state.status !== 'auth_required' && !state.signingIn) {
        return refusal('not-failed', 'this thread did not fail to start');
      }
      if (state.restart === 'retrying') {
        return refusal('retrying', 'a retry is already in progress');
      }
      if (state.restart === 'resuming') return restartRefusal('resuming');
      return null;
    case 'sign-in':
      if (settling(state.phase)) return CLOSING;
      if (state.phase === 'archived') {
        return refusal('archived', 'the thread is archived — resume it instead');
      }
      if (state.status !== 'auth_required') {
        return refusal('not-awaiting-sign-in', 'this thread is not waiting for a sign-in');
      }
      if (state.restart !== 'idle') return restartRefusal(state.restart);
      if (state.signingIn) return refusal('signing-in', 'a sign-in is already in progress');
      return null;
    case 'delete':
      if (state.phase !== 'archiving' && state.phase !== 'archived') {
        return refusal('not-archived', 'close the thread before deleting it');
      }
      if (state.restart !== 'idle') {
        return refusal(
          state.restart,
          state.restart === 'resuming' ? 'a resume is in progress' : 'a retry is in progress',
        );
      }
      return null;
    case 'rename':
      return settling(state.phase) ? CLOSING : null;
  }
}
