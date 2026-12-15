import type { ThreadErrorCode } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { type MachineStep, move, refuse, STAY, type ThreadMachine } from '@/lib/acp/thread-machine';
import type { ThreadAuthActionKind } from './thread-auth-offer';

export type RecoveryFailureCode =
  | ThreadErrorCode
  | 'timeout'
  | 'channel-unavailable'
  | 'channel-dropped';

export interface ResumeFailure {
  readonly code: RecoveryFailureCode;
  readonly message: string;
  readonly prompt: string | null;
}

export type ThreadRecoveryState =
  | { readonly kind: 'idle'; readonly attempt: number }
  | { readonly kind: 'resuming'; readonly attempt: number; readonly prompt: string | null }
  | { readonly kind: 'resume-failed'; readonly attempt: number; readonly failure: ResumeFailure }
  | { readonly kind: 'retrying'; readonly attempt: number }
  | {
      readonly kind: 'retry-failed';
      readonly attempt: number;
      readonly code: RecoveryFailureCode;
      readonly detail: string;
    }
  | {
      readonly kind: 'starting-new-chat';
      readonly attempt: number;
      readonly fallback: ResumeFailure | null;
    };

export type ThreadRecoveryStateKind = ThreadRecoveryState['kind'];

export type ThreadRecoveryEvent =
  | { readonly kind: 'resume-requested'; readonly prompt: string | null }
  | { readonly kind: 'resume-succeeded' }
  | { readonly kind: 'resume-failed'; readonly code: RecoveryFailureCode; readonly message: string }
  | { readonly kind: 'retry-requested' }
  | { readonly kind: 'retry-settled'; readonly attempt: number }
  | {
      readonly kind: 'retry-failed';
      readonly attempt: number;
      readonly code: RecoveryFailureCode;
      readonly detail: string;
    }
  | { readonly kind: 'retry-withdrawn' }
  | { readonly kind: 'new-chat-requested' }
  | { readonly kind: 'new-chat-settled'; readonly started: boolean };

export type ThreadRecoveryEventKind = ThreadRecoveryEvent['kind'];

export type ThreadRecoveryRefusal =
  | 'recovery-in-flight'
  | 'stale-attempt'
  | 'not-resuming'
  | 'not-retrying'
  | 'not-starting-new-chat';

export type ThreadRecoveryLabel =
  | Exclude<ThreadRecoveryStateKind, 'resume-failed' | 'retry-failed'>
  | `resume-failed:${RecoveryFailureCode}`
  | `retry-failed:${RecoveryFailureCode}`;

export const RECOVERY_IDLE: ThreadRecoveryState = Object.freeze({ kind: 'idle', attempt: 0 });

export function runningRecoveryAction(state: ThreadRecoveryState): ThreadAuthActionKind | null {
  switch (state.kind) {
    case 'resuming':
      return 'resume';
    case 'retrying':
      return 'retry';
    case 'starting-new-chat':
      return 'new-chat';
    case 'idle':
    case 'resume-failed':
    case 'retry-failed':
      return null;
    default:
      return state satisfies never;
  }
}

export function recoveryInFlight(state: ThreadRecoveryState): boolean {
  return runningRecoveryAction(state) !== null;
}

export function stepThreadRecovery(
  state: ThreadRecoveryState,
  event: ThreadRecoveryEvent,
): MachineStep<ThreadRecoveryState, ThreadRecoveryRefusal> {
  const nextAttempt = state.attempt + 1;
  switch (event.kind) {
    case 'resume-requested':
      return recoveryInFlight(state)
        ? refuse('recovery-in-flight')
        : move({ kind: 'resuming', attempt: nextAttempt, prompt: event.prompt });
    case 'retry-requested':
      return recoveryInFlight(state)
        ? refuse('recovery-in-flight')
        : move({ kind: 'retrying', attempt: nextAttempt });
    case 'new-chat-requested':
      return recoveryInFlight(state)
        ? refuse('recovery-in-flight')
        : move({
            kind: 'starting-new-chat',
            attempt: nextAttempt,
            fallback: state.kind === 'resume-failed' ? state.failure : null,
          });
    case 'resume-succeeded':
      return state.kind === 'resuming'
        ? move({ kind: 'idle', attempt: state.attempt })
        : refuse('not-resuming');
    case 'resume-failed':
      return state.kind === 'resuming'
        ? move({
            kind: 'resume-failed',
            attempt: state.attempt,
            failure: { code: event.code, message: event.message, prompt: state.prompt },
          })
        : refuse('not-resuming');
    case 'retry-settled':
    case 'retry-failed':
      if (state.kind !== 'retrying') return refuse('not-retrying');
      if (state.attempt !== event.attempt) return refuse('stale-attempt');
      return event.kind === 'retry-settled'
        ? move({ kind: 'idle', attempt: state.attempt })
        : move({
            kind: 'retry-failed',
            attempt: state.attempt,
            code: event.code,
            detail: event.detail,
          });
    case 'retry-withdrawn':
      return state.kind === 'retrying' || state.kind === 'retry-failed'
        ? move({ kind: 'idle', attempt: state.attempt })
        : STAY;
    case 'new-chat-settled':
      if (state.kind !== 'starting-new-chat') return refuse('not-starting-new-chat');
      return move(
        event.started || state.fallback === null
          ? { kind: 'idle', attempt: state.attempt }
          : { kind: 'resume-failed', attempt: state.attempt, failure: state.fallback },
      );
    default:
      return event satisfies never;
  }
}

export function threadRecoveryLabel(state: ThreadRecoveryState): ThreadRecoveryLabel {
  switch (state.kind) {
    case 'resume-failed':
      return `resume-failed:${state.failure.code}`;
    case 'retry-failed':
      return `retry-failed:${state.code}`;
    default:
      return state.kind;
  }
}

export const THREAD_RECOVERY_MACHINE: ThreadMachine<
  ThreadRecoveryState,
  ThreadRecoveryEvent,
  ThreadRecoveryRefusal,
  ThreadRecoveryLabel
> = {
  name: 'recovery',
  initial: RECOVERY_IDLE,
  step: stepThreadRecovery,
  label: threadRecoveryLabel,
};
