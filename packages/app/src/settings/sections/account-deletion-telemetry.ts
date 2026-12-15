import { type Context, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import type {
  AccountDeletionCodeOutcome,
  AccountDeletionOutcome,
} from '@/lib/data/account-deletion';
import {
  type AccountDeletionEvent,
  type AccountDeletionState,
  type AccountDeletionStateLabel,
  accountDeletionStateLabel,
  CLOSED_ACCOUNT_DELETION,
  transitionAccountDeletion,
} from './account-deletion-state';

const TRACER_NAME = 'openknowledge-app';

export const ACCOUNT_DELETION_TRANSITION_SPAN = 'ok.account_deletion.transition';
export const ACCOUNT_DELETION_OPENING_SPAN = 'ok.account_deletion.opening';

export type AccountDeletionTrigger = AccountDeletionEvent['kind'] | 'unmounted';

export type AccountDeletionOutcomeKind =
  | AccountDeletionCodeOutcome['kind']
  | AccountDeletionOutcome['kind'];

export interface AccountDeletionTransition {
  readonly trigger: AccountDeletionTrigger;
  readonly outcome: AccountDeletionOutcomeKind | null;
  readonly from: AccountDeletionStateLabel;
  readonly to: AccountDeletionStateLabel;
  readonly durationMs: number;
}

export interface TrackedAccountDeletion {
  readonly state: AccountDeletionState;
  readonly label: AccountDeletionStateLabel;
  readonly cause: AccountDeletionEvent | null;
}

export const CLOSED_TRACKED_ACCOUNT_DELETION: TrackedAccountDeletion = {
  state: CLOSED_ACCOUNT_DELETION,
  label: accountDeletionStateLabel(CLOSED_ACCOUNT_DELETION),
  cause: null,
};

export function transitionTrackedAccountDeletion(
  tracked: TrackedAccountDeletion,
  event: AccountDeletionEvent,
): TrackedAccountDeletion {
  const state = transitionAccountDeletion(tracked.state, event);
  if (state === tracked.state) return tracked;
  const label = accountDeletionStateLabel(state);
  return label === tracked.label ? { ...tracked, state } : { state, label, cause: event };
}

function outcomeOf(event: AccountDeletionEvent): AccountDeletionOutcomeKind | null {
  return event.kind === 'code-answered' || event.kind === 'deletion-answered'
    ? event.outcome.kind
    : null;
}

function openingContext(): Context {
  const opening = trace
    .getTracer(TRACER_NAME)
    .startSpan(ACCOUNT_DELETION_OPENING_SPAN, {}, ROOT_CONTEXT);
  opening.end();
  return trace.setSpan(ROOT_CONTEXT, opening);
}

function recordAccountDeletionTransition(
  transition: AccountDeletionTransition,
  parent: Context,
): void {
  const { outcome, ...fields } = transition;
  trace
    .getTracer(TRACER_NAME)
    .startSpan(
      ACCOUNT_DELETION_TRANSITION_SPAN,
      { attributes: outcome === null ? fields : { ...fields, outcome } },
      parent,
    )
    .end();
}

export interface AccountDeletionTransitionTracker {
  enter(to: AccountDeletionStateLabel, event: AccountDeletionEvent): void;
  unmounted(): void;
}

export function trackAccountDeletionTransitions(
  now: () => number = () => performance.now(),
): AccountDeletionTransitionTracker {
  let current: AccountDeletionStateLabel = 'closed';
  let since = now();
  let parent: Context | null = null;
  const move = (
    to: AccountDeletionStateLabel,
    trigger: AccountDeletionTrigger,
    outcome: AccountDeletionOutcomeKind | null,
  ) => {
    if (to === current) return;
    const at = now();
    try {
      parent ??= openingContext();
      recordAccountDeletionTransition(
        { trigger, outcome, from: current, to, durationMs: Math.round(at - since) },
        parent,
      );
    } catch (err) {
      console.warn(
        '[account-deletion-telemetry] span emit failed:',
        err instanceof Error ? err : String(err),
      );
    }
    current = to;
    since = at;
    if (to === 'closed') parent = null;
  };
  return {
    enter: (to, event) => move(to, event.kind, outcomeOf(event)),
    unmounted: () => move('closed', 'unmounted', null),
  };
}
