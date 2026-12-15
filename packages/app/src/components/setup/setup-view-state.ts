import type { SetupStep } from './setup-workspace';

export interface SetupViewInputs {
  readonly step: SetupStep;
  readonly checkFailed: boolean;
  readonly joinHasContent: boolean;
  readonly sharedFilesShown: boolean;
  readonly stayOnCreate: boolean;
}

export interface SetupView {
  readonly kind: 'both' | 'join' | 'join-details' | 'create' | 'details';
  readonly heading: 'join' | 'join-details' | 'create' | 'setup';
}

export function viewHoldsCreate(inputs: SetupViewInputs): boolean {
  return (
    !inputs.checkFailed && inputs.step === 'join' && !inputs.joinHasContent && !inputs.stayOnCreate
  );
}

export function deriveSetupView(inputs: SetupViewInputs): SetupView {
  if (inputs.step === 'details') return { kind: 'details', heading: 'setup' };
  if (inputs.step === 'join-details') return { kind: 'join-details', heading: 'join-details' };
  const kind = inputs.checkFailed
    ? 'both'
    : inputs.step === 'join' && inputs.joinHasContent && !inputs.stayOnCreate
      ? 'join'
      : 'create';
  if (inputs.sharedFilesShown || kind === 'both') return { kind, heading: 'setup' };
  return { kind, heading: kind };
}
