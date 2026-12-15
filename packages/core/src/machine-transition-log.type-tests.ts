import { createMachineTransitionLog } from './machine-transition-log.ts';

type ExampleStep =
  | { readonly kind: 'move'; readonly to: 'idle' | 'busy' }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: 'not-busy' };

const EXAMPLE_TRANSITIONS: Readonly<
  Record<'start' | 'finish', Readonly<Record<'idle' | 'busy', ExampleStep>>>
> = {
  start: { idle: { kind: 'move', to: 'busy' }, busy: { kind: 'stay' } },
  finish: { idle: { kind: 'refuse', refusal: 'not-busy' }, busy: { kind: 'move', to: 'idle' } },
};

const log = createMachineTransitionLog({
  machine: 'example',
  transitions: EXAMPLE_TRANSITIONS,
  logger: { info: () => undefined, warn: () => undefined },
});

log.moved('start', 'idle', 'busy');
log.refused('finish', 'idle', 'not-busy');
// @ts-expect-error a state that is not in the table is not a label
log.moved('start', 'idle', 'brain-1234');
// @ts-expect-error an event that is not in the table is not a trigger
log.moved('restart', 'idle', 'busy');
// @ts-expect-error a refusal that is not in the table is not a label
log.refused('finish', 'idle', 'some free text');
