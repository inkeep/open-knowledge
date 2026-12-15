import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers';

const STARVED_AFTER_MS = 8;

let turnRequestedAt: number | undefined;

export function eventLoopTurnDue(): boolean {
  if (turnRequestedAt === undefined) {
    turnRequestedAt = performance.now();
    setImmediate(() => {
      turnRequestedAt = undefined;
    });
    return false;
  }
  return performance.now() - turnRequestedAt >= STARVED_AFTER_MS;
}

export function nextEventLoopTurn(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
}

export async function yieldIfEventLoopStarved(): Promise<void> {
  if (eventLoopTurnDue()) await nextEventLoopTurn();
}
