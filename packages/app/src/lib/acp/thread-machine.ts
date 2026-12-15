import { type SteppedMachine, StepRunner } from '../machines/step-runner';
import { type TransitionTracker, trackTransitions } from '../machines/transition-tracker';
import {
  THREAD_CHANNEL_MACHINE,
  type ThreadChannelEvent,
  type ThreadChannelRefusal,
  type ThreadChannelState,
  type ThreadChannelStateKind,
} from './thread-channel-machine';
import type { ThreadMachineName, ThreadMachineTelemetry } from './thread-machine-telemetry';

export type MachineStep<State, Refusal extends string> =
  | { readonly kind: 'move'; readonly next: State }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: Refusal };

export const STAY = Object.freeze({ kind: 'stay' } as const);

export function move<State>(next: State): MachineStep<State, never> {
  return { kind: 'move', next };
}

export function refuse<Refusal extends string>(refusal: Refusal): MachineStep<never, Refusal> {
  return { kind: 'refuse', refusal };
}

export interface ThreadMachine<
  State,
  Event extends { readonly kind: string },
  Refusal extends string,
  Label extends string,
> {
  readonly name: ThreadMachineName;
  readonly initial: State;
  readonly step: (state: State, event: Event) => MachineStep<State, Refusal>;
  readonly label: (state: State) => Label;
}

export function trackThreadMachineTransitions<
  Label extends string,
  Trigger extends string,
  Refusal extends string,
>(
  machine: ThreadMachineName,
  telemetry: ThreadMachineTelemetry,
  initial: Label,
  now: () => number = () => performance.now(),
): TransitionTracker<Label, Trigger, Refusal> {
  return trackTransitions<Label, Trigger, Refusal>(
    {
      transition: (transition) => telemetry.transition(machine, transition),
      refusal: (refusal) => telemetry.refusal(machine, refusal),
    },
    initial,
    now,
  );
}

function steppedThreadMachine<
  State,
  Event extends { readonly kind: string },
  Refusal extends string,
  Label extends string,
>(
  machine: ThreadMachine<State, Event, Refusal, Label>,
): SteppedMachine<State, Event, Refusal, Label> {
  return {
    initial: machine.initial,
    label: machine.label,
    step: (state, event) => {
      const step = machine.step(state, event);
      return step.kind === 'move' ? { step, next: step.next } : { step, next: state };
    },
  };
}

export class ThreadMachineRunner<
  State,
  Event extends { readonly kind: string },
  Refusal extends string,
  Label extends string,
> extends StepRunner<State, Event, Refusal, Label> {
  constructor(
    machine: ThreadMachine<State, Event, Refusal, Label>,
    telemetry: ThreadMachineTelemetry,
    now: () => number = () => performance.now(),
  ) {
    super(steppedThreadMachine(machine), (initial) =>
      trackThreadMachineTransitions<Label, Event['kind'], Refusal>(
        machine.name,
        telemetry,
        initial,
        now,
      ),
    );
  }
}

export function threadChannelRunner(
  telemetry: ThreadMachineTelemetry,
  now: () => number = () => performance.now(),
): StepRunner<
  ThreadChannelState,
  ThreadChannelEvent,
  ThreadChannelRefusal,
  ThreadChannelStateKind
> {
  return new StepRunner(THREAD_CHANNEL_MACHINE, (initial) =>
    trackThreadMachineTransitions<
      ThreadChannelStateKind,
      ThreadChannelEvent['kind'],
      ThreadChannelRefusal
    >('channel', telemetry, initial, now),
  );
}
