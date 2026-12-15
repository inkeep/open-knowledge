import type { SteadyClock } from '../host/holds.ts';

export interface ControlledClock {
  readonly clock: SteadyClock;
  advance(ms: number): void;
}

export function controlledClock(): ControlledClock {
  let now = 0;
  let timers: { readonly at: number; readonly fire: () => void }[] = [];
  return {
    clock: {
      now: () => now,
      after: (ms, fire) => {
        const timer = { at: now + ms, fire };
        timers.push(timer);
        return () => {
          timers = timers.filter((armed) => armed !== timer);
        };
      },
    },
    advance: (ms) => {
      const until = now + ms;
      for (;;) {
        const [due] = timers.filter((armed) => armed.at <= until).sort((a, b) => a.at - b.at);
        if (due === undefined) break;
        timers = timers.filter((armed) => armed !== due);
        now = due.at;
        due.fire();
      }
      now = until;
    },
  };
}
