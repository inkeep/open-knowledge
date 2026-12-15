import type { SettlerClock, SettlerTimers } from './activity-settler.ts';
import type { SyncCoordinator, SyncCoordinatorConfig } from './sync-coordinator.ts';

const IDLE_ROUNDS = 100;

type Handle = ReturnType<typeof setTimeout>;

export interface SettlerTime {
  readonly options: Required<Pick<SyncCoordinatorConfig, 'settlerClock' | 'settlerTimers'>>;
  idle(coordinator: SyncCoordinator): Promise<void>;
}

export function settlerTime(factor: number): SettlerTime {
  const origin = performance.now();
  const pending = new Set<Handle>();
  let drained: (() => void)[] = [];
  const release = (handle: Handle) => {
    pending.delete(handle);
    if (pending.size > 0) return;
    const waiters = drained;
    drained = [];
    for (const wake of waiters) wake();
  };
  const noTimers = () =>
    pending.size === 0 ? Promise.resolve() : new Promise<void>((wake) => drained.push(wake));

  return {
    options: {
      settlerClock: { now: () => (performance.now() - origin) * factor },
      settlerTimers: {
        set: (callback, delayMs) => {
          const handle = setTimeout(() => {
            release(handle);
            callback();
          }, delayMs / factor);
          handle.unref?.();
          pending.add(handle);
          return handle;
        },
        clear: (handle) => {
          clearTimeout(handle as Handle);
          release(handle as Handle);
        },
      },
    },
    async idle(coordinator) {
      for (let round = 0; round < IDLE_ROUNDS; round++) {
        await noTimers();
        await coordinator.handleBatch([]);
        await coordinator.settled;
        if (pending.size === 0) return;
      }
      throw new Error(
        `Folder sync kept arming settling timers through ${IDLE_ROUNDS} idle rounds; ${pending.size} still pending`,
      );
    },
  };
}

export interface ManualTime {
  readonly clock: SettlerClock;
  readonly timers: SettlerTimers;
  advance(ms: number): void;
}

export function manualTime(): ManualTime {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { readonly at: number; readonly callback: () => void }>();
  return {
    clock: { now: () => now },
    timers: {
      set(callback, delayMs) {
        const id = nextId;
        nextId += 1;
        timers.set(id, { at: now + delayMs, callback });
        return id;
      },
      clear(handle) {
        if (typeof handle === 'number') timers.delete(handle);
      },
    },
    advance(ms) {
      const until = now + ms;
      for (;;) {
        let dueId: number | null = null;
        let dueAt = Number.POSITIVE_INFINITY;
        for (const [id, timer] of timers) {
          if (timer.at <= until && timer.at < dueAt) {
            dueId = id;
            dueAt = timer.at;
          }
        }
        if (dueId === null) break;
        const due = timers.get(dueId);
        timers.delete(dueId);
        now = Math.max(now, dueAt);
        due?.callback();
      }
      now = until;
    },
  };
}
