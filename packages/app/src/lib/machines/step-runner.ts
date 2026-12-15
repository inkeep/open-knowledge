import type { TransitionTracker } from './transition-tracker';

export type RunnerStep<Refusal extends string> =
  | { readonly kind: 'move' }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: Refusal };

export interface SteppedMachine<
  State,
  Event extends { readonly kind: string },
  Refusal extends string,
  Label extends string,
> {
  readonly initial: State;
  readonly step: (
    state: State,
    event: Event,
  ) => { readonly step: RunnerStep<Refusal>; readonly next: State };
  readonly label: (state: State) => Label;
}

export class StepRunner<
  State,
  Event extends { readonly kind: string },
  Refusal extends string,
  Label extends string,
> {
  private readonly machine: SteppedMachine<State, Event, Refusal, Label>;
  private readonly tracker: TransitionTracker<Label, Event['kind'], Refusal>;
  private readonly onEnter: (next: State, event: Event) => void;
  private readonly listeners = new Set<() => void>();
  private state: State;

  constructor(
    machine: SteppedMachine<State, Event, Refusal, Label>,
    track: (
      initial: NoInfer<Label>,
    ) => TransitionTracker<NoInfer<Label>, NoInfer<Event['kind']>, NoInfer<Refusal>>,
    onEnter: (next: NoInfer<State>, event: NoInfer<Event>) => void = () => {},
  ) {
    this.machine = machine;
    this.tracker = track(machine.label(machine.initial));
    this.onEnter = onEnter;
    this.state = machine.initial;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  snapshot = (): State => this.state;

  send = (event: Event): State | null => this.stepFrom(this.state, event);

  protected stepFrom(from: State, event: Event): State | null {
    const { step, next } = this.machine.step(from, event);
    if (step.kind === 'refuse') {
      this.tracker.refused(event.kind, step.refusal);
      return null;
    }
    if (step.kind === 'stay' && (from === this.state || next === this.state)) return this.state;
    this.state = next;
    this.tracker.enter(this.machine.label(next), event.kind);
    this.onEnter(next, event);
    for (const listener of this.listeners) listener();
    return next;
  }
}
