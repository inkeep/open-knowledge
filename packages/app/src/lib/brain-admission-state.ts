export type AccessRetry =
  | { readonly kind: 'after'; readonly ms: number }
  | { readonly kind: 'backoff' }
  | { readonly kind: 'none' };

export const RETRY_WITH_BACKOFF: AccessRetry = { kind: 'backoff' };

export const NO_AUTOMATIC_RETRY: AccessRetry = { kind: 'none' };

const LONGEST_TIMER_MS = 2_147_483_647;

export interface BrainAdmission {
  readonly collaboration: 'admitted' | 'held';
  readonly confirmedBrain: string | null;
  readonly failedBrain: string | null;
  readonly failedChecks: number;
  readonly failedRetry: AccessRetry;
}

export type AccessCheckOutcome = 'confirmed' | 'awaiting' | 'failed';

export function automaticRecheckDelayMs(retry: AccessRetry, failedChecks: number): number | null {
  switch (retry.kind) {
    case 'after':
      return Math.min(Math.max(retry.ms, 0), LONGEST_TIMER_MS);
    case 'backoff':
      return accessRecheckDelayMs(failedChecks);
    case 'none':
      return null;
  }
}

export type BrainAdmissionEvent =
  | { readonly kind: 'hold' }
  | { readonly kind: 'release' }
  | {
      readonly kind: 'entry-checked';
      readonly brainPath: string;
      readonly outcome: AccessCheckOutcome;
      readonly retry?: AccessRetry;
    }
  | { readonly kind: 'scope-reset' };

export const INITIAL_BRAIN_ADMISSION: BrainAdmission = {
  collaboration: 'admitted',
  confirmedBrain: null,
  failedBrain: null,
  failedChecks: 0,
  failedRetry: RETRY_WITH_BACKOFF,
};

function checkedFailures(
  admission: BrainAdmission,
  brainPath: string,
  outcome: AccessCheckOutcome,
  retry: AccessRetry,
): Pick<BrainAdmission, 'failedBrain' | 'failedChecks' | 'failedRetry'> {
  switch (outcome) {
    case 'confirmed':
    case 'awaiting':
      return { failedBrain: null, failedChecks: 0, failedRetry: RETRY_WITH_BACKOFF };
    case 'failed':
      return {
        failedBrain: brainPath,
        failedChecks: admission.failedBrain === brainPath ? admission.failedChecks + 1 : 1,
        failedRetry: retry,
      };
  }
}

export function transitionBrainAdmission(
  admission: BrainAdmission,
  event: BrainAdmissionEvent,
): BrainAdmission {
  switch (event.kind) {
    case 'hold':
      return admission.collaboration === 'held'
        ? admission
        : { ...admission, collaboration: 'held' };
    case 'release':
      return admission.collaboration === 'admitted' && admission.failedBrain === null
        ? admission
        : {
            ...admission,
            collaboration: 'admitted',
            failedBrain: null,
            failedChecks: 0,
            failedRetry: RETRY_WITH_BACKOFF,
          };
    case 'scope-reset':
      return admission.collaboration === 'admitted'
        ? admission
        : { ...admission, collaboration: 'admitted' };
    case 'entry-checked':
      if (
        event.outcome === 'failed' &&
        admission.collaboration === 'admitted' &&
        admission.confirmedBrain === event.brainPath
      )
        return admission;
      return {
        ...admission,
        confirmedBrain: event.outcome === 'confirmed' ? event.brainPath : null,
        ...checkedFailures(
          admission,
          event.brainPath,
          event.outcome,
          event.retry ?? NO_AUTOMATIC_RETRY,
        ),
      };
  }
}

export function pausedForAccess(admission: BrainAdmission, scopeBrainPath: string | null): boolean {
  return (
    admission.collaboration === 'held' &&
    admission.failedBrain !== null &&
    admission.failedBrain === scopeBrainPath
  );
}

export function accessRecheckDelayMs(failedChecks: number): number {
  return Math.min(2_000 * 2 ** Math.min(Math.max(failedChecks - 1, 0), 4), 30_000);
}

export function passiveRecheckIsQuiet(
  admission: BrainAdmission,
  scopeBrainPath: string | null,
  answerIsFresh: boolean,
): boolean {
  return admission.confirmedBrain === scopeBrainPath && answerIsFresh;
}
