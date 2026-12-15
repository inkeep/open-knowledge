export type ConsentEnding = 'finish' | 'skip';

export type ConsentSubmissionState =
  | { readonly kind: 'choosing' }
  | { readonly kind: 'saving'; readonly ending: ConsentEnding };

export type ConsentSubmissionEvent =
  | { readonly kind: 'ended'; readonly ending: ConsentEnding }
  | { readonly kind: 'save-refused' };

export const CHOOSING: ConsentSubmissionState = { kind: 'choosing' };

export function transitionConsentSubmission(
  state: ConsentSubmissionState,
  event: ConsentSubmissionEvent,
): ConsentSubmissionState {
  switch (event.kind) {
    case 'ended':
      return state.kind === 'choosing' ? { kind: 'saving', ending: event.ending } : state;
    case 'save-refused':
      return state.kind === 'saving' ? CHOOSING : state;
  }
}

export function consentEndingInFlight(state: ConsentSubmissionState): ConsentEnding | null {
  return state.kind === 'choosing' ? null : state.ending;
}
