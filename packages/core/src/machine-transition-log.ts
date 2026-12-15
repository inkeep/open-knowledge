export interface MachineTransitionLogger {
  info(fields: object, message?: string): void;
  warn(fields: object, message?: string): void;
}

export interface MachineTransitionLog<
  Kind extends string,
  Trigger extends string,
  Refusal extends string,
> {
  moved(trigger: Trigger, from: Kind, to: Kind): void;
  refused(trigger: Trigger, state: Kind, refusal: Refusal): void;
}

type TransitionTable = Readonly<
  Record<string, Readonly<Record<string, { readonly kind: string }>>>
>;

type StateKindOf<Table extends TransitionTable> = keyof Table[keyof Table] & string;

type EventKindOf<Table extends TransitionTable> = keyof Table & string;

type RefusalOf<Table extends TransitionTable> =
  Extract<Table[keyof Table][keyof Table[keyof Table]], { readonly kind: 'refuse' }> extends {
    readonly refusal: infer Refusal extends string;
  }
    ? Refusal
    : never;

export function createMachineTransitionLog<Table extends TransitionTable>(options: {
  readonly machine: string;
  readonly transitions: Table;
  readonly logger: MachineTransitionLogger;
  readonly now?: () => number;
}): MachineTransitionLog<StateKindOf<Table>, EventKindOf<Table>, RefusalOf<Table>> {
  const { machine, logger } = options;
  const now = options.now ?? (() => performance.now());
  let enteredAt = now();
  return {
    moved(trigger, from, to) {
      if (from === to) return;
      const at = now();
      const durationMs = Math.round(at - enteredAt);
      enteredAt = at;
      logger.info(
        { event: `${machine}.transition`, trigger, from, to, durationMs },
        `${machine} moved from ${from} to ${to}`,
      );
    },
    refused(trigger, state, refusal) {
      logger.warn(
        { event: `${machine}.refused`, trigger, state, refusal },
        `${machine} refused ${trigger} while ${state}: ${refusal}`,
      );
    },
  };
}
