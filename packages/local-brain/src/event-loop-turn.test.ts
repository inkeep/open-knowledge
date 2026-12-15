import { readFile } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { setImmediate, setTimeout } from 'node:timers';
import { describe, expect, test } from 'vitest';
import { yieldIfEventLoopStarved } from './event-loop-turn.ts';

function busyFor(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {}
}

describe('yieldIfEventLoopStarved', () => {
  test('lets a due timer fire during a long run of awaited work', async () => {
    let fired = false;
    setTimeout(() => {
      fired = true;
    }, 0);
    const until = performance.now() + 1000;
    while (!fired && performance.now() < until) {
      busyFor(2);
      await yieldIfEventLoopStarved();
    }
    expect(fired).toBe(true);
  });

  test('lets a due timer fire at the first turn handed over from an I/O callback', async () => {
    const firedAtTurn = await new Promise<boolean>((resolve, reject) => {
      readFile(import.meta.filename, (error) => {
        if (error) {
          reject(error);
          return;
        }
        let fired = false;
        setTimeout(() => {
          fired = true;
        }, 0);
        void (async () => {
          await yieldIfEventLoopStarved();
          busyFor(20);
          await yieldIfEventLoopStarved();
          resolve(fired);
        })();
      });
    });
    expect(firedAtTurn).toBe(true);
  });

  test('does not count idle time as starvation', async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    let turned = false;
    setImmediate(() => {
      turned = true;
    });
    await yieldIfEventLoopStarved();
    expect(turned).toBe(false);
  });
});
