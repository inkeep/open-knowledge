import { checkInviteEntry, type InviteEntryProblem } from './invite-entries';
import { type InviteBatch, type InviteResult, inviteNeedsRetry } from './setup-workspace';

export type InviteProblems =
  | readonly { readonly entry: string; readonly problem: InviteEntryProblem }[]
  | 'empty';

type InviteRefusal = 'empty' | 'entries';

export type InvitePhase =
  | { readonly kind: 'editing'; readonly offline: boolean }
  | { readonly kind: 'refused'; readonly refusal: InviteRefusal }
  | { readonly kind: 'sending' };

export interface InviteStepState {
  readonly entries: readonly string[];
  readonly results: readonly InviteResult[];
  readonly unsent: readonly string[];
  readonly phase: InvitePhase;
}

export type InviteStepEvent =
  | { readonly kind: 'entries-edited'; readonly entries: readonly string[] }
  | { readonly kind: 'send-refused'; readonly refusal: InviteRefusal }
  | { readonly kind: 'send-started' }
  | {
      readonly kind: 'batch-answered';
      readonly emails: readonly string[];
      readonly batch: InviteBatch;
    }
  | { readonly kind: 'session-ended' };

export type InviteSubmission =
  | { readonly kind: 'refused'; readonly refusal: InviteRefusal }
  | { readonly kind: 'ready'; readonly emails: readonly string[] };

const EDITING: InvitePhase = { kind: 'editing', offline: false };

export const INITIAL_INVITE_STEP: InviteStepState = {
  entries: [],
  results: [],
  unsent: [],
  phase: EDITING,
};

export function readInviteSubmission(
  entries: readonly string[],
  ownEmail: string,
): InviteSubmission {
  const checks = entries.map((entry) => checkInviteEntry(entry, ownEmail));
  if (checks.length === 0) return { kind: 'refused', refusal: 'empty' };
  if (checks.some((check) => check.problem !== null))
    return { kind: 'refused', refusal: 'entries' };
  return {
    kind: 'ready',
    emails: [...new Set(checks.flatMap((check) => (check.email === null ? [] : [check.email])))],
  };
}

export function batchEndsSession(batch: InviteBatch): boolean {
  return batch.results.some(
    ({ outcome }) => outcome.status === 'failed' && outcome.reason === 'signed-out',
  );
}

export function inviteSending(state: InviteStepState): boolean {
  return state.phase.kind === 'sending';
}

export function inviteOffline(state: InviteStepState): boolean {
  return state.phase.kind === 'editing' && state.phase.offline;
}

export function inviteProblems(state: InviteStepState, ownEmail: string): InviteProblems {
  const { phase } = state;
  if (phase.kind !== 'refused') return [];
  switch (phase.refusal) {
    case 'empty':
      return state.entries.length === 0 ? 'empty' : [];
    case 'entries':
      return state.entries.flatMap((entry) => {
        const { problem } = checkInviteEntry(entry, ownEmail);
        return problem === null ? [] : [{ entry, problem }];
      });
  }
}

export function inviteDone(state: InviteStepState): boolean {
  return (
    state.unsent.length === 0 &&
    state.results.length > 0 &&
    state.results.every(({ outcome }) => !inviteNeedsRetry(outcome))
  );
}

export function transitionInviteStep(
  state: InviteStepState,
  event: InviteStepEvent,
): InviteStepState {
  switch (event.kind) {
    case 'entries-edited':
      return { ...state, entries: event.entries };
    case 'send-refused':
      if (inviteSending(state)) return state;
      return { ...state, phase: { kind: 'refused', refusal: event.refusal } };
    case 'send-started':
      if (inviteSending(state)) return state;
      return { ...state, phase: { kind: 'sending' } };
    case 'batch-answered': {
      if (!inviteSending(state)) return state;
      const { emails, batch } = event;
      return {
        phase: { kind: 'editing', offline: batch.offline.length > 0 },
        unsent: batch.offline,
        results: [
          ...state.results.filter(({ email }) => !emails.includes(email)),
          ...batch.results,
        ],
        entries: [
          ...batch.results.flatMap(({ email, outcome }) =>
            inviteNeedsRetry(outcome) ? [email] : [],
          ),
          ...batch.offline,
        ],
      };
    }
    case 'session-ended':
      if (!inviteSending(state)) return state;
      return { ...state, phase: EDITING };
  }
}
