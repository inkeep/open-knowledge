import { type SteppedMachine, StepRunner } from './step-runner';
import type { TransitionTracker } from './transition-tracker';

type Light = { readonly kind: 'on' } | { readonly kind: 'off' };
type Flip = { readonly kind: 'flip' };

declare const LIGHT: SteppedMachine<Light, Flip, 'stuck', 'on' | 'off'>;
declare const exact: TransitionTracker<'on' | 'off', 'flip', 'stuck'>;
declare const wider: TransitionTracker<'on' | 'off' | 'opened' | 'closed', 'flip', string>;
declare const fewerLabels: TransitionTracker<'on', 'flip', 'stuck'>;
declare const noRefusals: TransitionTracker<'on' | 'off', 'flip'>;

export const onExact = new StepRunner(LIGHT, () => exact);
export const onWider = new StepRunner(LIGHT, () => wider);

// @ts-expect-error -- a tracker that knows fewer labels than the machine cannot report all of its moves.
export const onFewerLabels = new StepRunner(LIGHT, () => fewerLabels);

// @ts-expect-error -- a tracker that takes no refusals cannot report the machine's refusals.
export const onNoRefusals = new StepRunner(LIGHT, () => noRefusals);

// @ts-expect-error -- only a subclass may step from a state other than the stored one.
onExact.stepFrom({ kind: 'on' }, { kind: 'flip' });
