export interface Transition<Label extends string, Trigger extends string> {
  readonly trigger: Trigger;
  readonly from: Label;
  readonly to: Label;
  readonly durationMs: number;
}

export interface TransitionRefusal<
  Label extends string,
  Trigger extends string,
  Refusal extends string,
> {
  readonly trigger: Trigger;
  readonly state: Label;
  readonly refusal: Refusal;
}

export interface TransitionSink<
  Label extends string,
  Trigger extends string,
  Refusal extends string,
> {
  readonly transition: (transition: Transition<Label, Trigger>) => void;
  readonly refusal: (refusal: TransitionRefusal<Label, Trigger, Refusal>) => void;
}

export interface TransitionTracker<
  Label extends string,
  Trigger extends string,
  Refusal extends string = never,
> {
  readonly enter: (to: Label, trigger: Trigger) => void;
  readonly refused: (trigger: Trigger, refusal: Refusal) => void;
}

export function trackTransitions<
  Label extends string,
  Trigger extends string,
  Refusal extends string,
>(
  sink: TransitionSink<Label, Trigger, Refusal>,
  initial: NoInfer<Label>,
  now: () => number = () => performance.now(),
): TransitionTracker<Label, Trigger, Refusal> {
  let current = initial;
  let since = now();
  return {
    enter: (to, trigger) => {
      if (to === current) return;
      const at = now();
      sink.transition({ trigger, from: current, to, durationMs: Math.round(at - since) });
      current = to;
      since = at;
    },
    refused: (trigger, refusal) => {
      sink.refusal({ trigger, state: current, refusal });
    },
  };
}
