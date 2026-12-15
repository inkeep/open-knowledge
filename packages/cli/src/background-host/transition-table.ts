type Kinded = { readonly kind: string };

export type TransitionStep<State, Refusal, Effect> =
  | { readonly kind: 'move'; readonly next: State; readonly effects: readonly Effect[] }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: Refusal };

export interface TransitionOutcome<State, Refusal, Effect> {
  readonly step: TransitionStep<State, Refusal, Effect>;
  readonly next: State;
  readonly effects: readonly Effect[];
}

export type TransitionCell<
  State extends Kinded,
  Event extends Kinded,
  Refusal,
  Effect,
  E extends Event['kind'],
  S extends State['kind'],
> =
  | TransitionStep<State, Refusal, Effect>
  | ((
      state: Extract<State, { readonly kind: S }>,
      event: Extract<Event, { readonly kind: E }>,
    ) => TransitionStep<State, Refusal, Effect>);

export type TransitionTable<State extends Kinded, Event extends Kinded, Refusal, Effect = never> = {
  readonly [E in Event['kind']]: {
    readonly [S in State['kind']]: TransitionCell<State, Event, Refusal, Effect, E, S>;
  };
};

const NO_EFFECTS: readonly never[] = [];

export function stepTransitionTable<State extends Kinded, Event extends Kinded, Refusal, Effect>(
  table: TransitionTable<State, Event, Refusal, Effect>,
  state: State,
  event: Event,
): TransitionOutcome<State, Refusal, Effect> {
  const row: Readonly<Record<string, unknown>> = table[event.kind as Event['kind']];
  const cell = row[state.kind];
  const step =
    typeof cell === 'function'
      ? (cell as (state: State, event: Event) => TransitionStep<State, Refusal, Effect>)(
          state,
          event,
        )
      : (cell as TransitionStep<State, Refusal, Effect>);
  return step.kind === 'move'
    ? { step, next: step.next, effects: step.effects }
    : { step, next: state, effects: NO_EFFECTS };
}
