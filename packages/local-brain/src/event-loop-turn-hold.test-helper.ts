import type * as EventLoopTurn from './event-loop-turn.ts';

interface HeldTurn {
  readonly released: PromiseWithResolvers<void>;
  taken: boolean;
}

let held: HeldTurn | undefined;
let turnChecks = 0;

export function holdableEventLoopTurn(actual: typeof EventLoopTurn): typeof EventLoopTurn {
  return {
    ...actual,
    eventLoopTurnDue: () => {
      turnChecks += 1;
      return (held !== undefined && !held.taken) || actual.eventLoopTurnDue();
    },
    nextEventLoopTurn: () => {
      if (held === undefined || held.taken) return actual.nextEventLoopTurn();
      held.taken = true;
      return held.released.promise;
    },
  };
}

export function holdNextEventLoopTurn(): { readonly taken: () => boolean } {
  releaseHeldEventLoopTurn();
  const turn: HeldTurn = { released: Promise.withResolvers<void>(), taken: false };
  held = turn;
  return { taken: () => turn.taken };
}

export function releaseHeldEventLoopTurn(): void {
  held?.released.resolve();
  held = undefined;
}

export function eventLoopTurnChecks(): number {
  return turnChecks;
}
