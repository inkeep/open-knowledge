export interface BrainAdmission {
  readonly collaboration: 'admitted' | 'held';
  readonly confirmedBrain: string | null;
}

export type BrainAdmissionEvent =
  | { readonly kind: 'hold' }
  | { readonly kind: 'release' }
  | { readonly kind: 'entry-checked'; readonly brainPath: string; readonly definitive: boolean }
  | { readonly kind: 'scope-reset' };

export const INITIAL_BRAIN_ADMISSION: BrainAdmission = {
  collaboration: 'admitted',
  confirmedBrain: null,
};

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
    case 'scope-reset':
      return admission.collaboration === 'admitted'
        ? admission
        : { ...admission, collaboration: 'admitted' };
    case 'entry-checked':
      return {
        ...admission,
        confirmedBrain: event.definitive ? event.brainPath : null,
      };
  }
}

export function passiveRecheckIsQuiet(
  admission: BrainAdmission,
  scopeBrainPath: string | null,
  answerIsFresh: boolean,
): boolean {
  return admission.confirmedBrain === scopeBrainPath && answerIsFresh;
}
