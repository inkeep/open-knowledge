import { describe, expect, test } from 'vitest';
import type { StatHints } from './asset-model.ts';
import { observeSettling, type SettlingState } from './asset-stability.ts';

const STABILITY_MS = 100;

function stat(size: number, mtimeMs: number, ino = 7): StatHints {
  return { ino, size, mtimeMs };
}

class FakeClock {
  nowMs = 1_000;

  advance(ms: number): number {
    this.nowMs += ms;
    return this.nowMs;
  }
}

describe('observeSettling', () => {
  test('the first stat is settling and names the trailing edge to look again at', () => {
    expect(observeSettling(null, stat(10, 500), 1_000, STABILITY_MS)).toEqual({
      kind: 'settling',
      state: { signature: stat(10, 500), sinceMs: 1_000 },
      lookAgainAtMs: 1_100,
    });
  });

  test('two agreeing stats stabilityMs apart are stable', () => {
    const clock = new FakeClock();
    const first = observeSettling(null, stat(10, 500), clock.nowMs, STABILITY_MS);

    expect(observeSettling(first.state, stat(10, 500), clock.advance(100), STABILITY_MS)).toEqual({
      kind: 'stable',
      hints: stat(10, 500),
      state: { signature: stat(10, 500), sinceMs: 1_000 },
    });
  });

  test('two agreeing stats closer than stabilityMs keep settling from the first sighting', () => {
    const clock = new FakeClock();
    const first = observeSettling(null, stat(10, 500), clock.nowMs, STABILITY_MS);

    expect(observeSettling(first.state, stat(10, 500), clock.advance(60), STABILITY_MS)).toEqual({
      kind: 'settling',
      state: { signature: stat(10, 500), sinceMs: 1_000 },
      lookAgainAtMs: 1_100,
    });
  });

  test.each([
    ['size', stat(11, 500)],
    ['mtime', stat(10, 501)],
    ['inode', stat(10, 500, 8)],
  ])('a stat that disagrees on %s restarts the window from now', (_field, next) => {
    const clock = new FakeClock();
    const first = observeSettling(null, stat(10, 500), clock.nowMs, STABILITY_MS);

    expect(observeSettling(first.state, next, clock.advance(300), STABILITY_MS)).toEqual({
      kind: 'settling',
      state: { signature: next, sinceMs: 1_300 },
      lookAgainAtMs: 1_400,
    });
  });

  test('a chunked writer whose size keeps changing is never stable until it stops', () => {
    const clock = new FakeClock();
    let state: SettlingState | null = null;
    const verdicts: string[] = [];
    for (let chunk = 1; chunk <= 5; chunk += 1) {
      const verdict = observeSettling(
        state,
        stat(chunk * 1_024, 500 + chunk),
        clock.advance(150),
        STABILITY_MS,
      );
      verdicts.push(verdict.kind);
      state = verdict.state;
    }
    const settled = observeSettling(state, stat(5 * 1_024, 505), clock.advance(150), STABILITY_MS);

    expect(verdicts).toEqual(['settling', 'settling', 'settling', 'settling', 'settling']);
    expect(settled).toEqual({
      kind: 'stable',
      hints: stat(5 * 1_024, 505),
      state: { signature: stat(5 * 1_024, 505), sinceMs: 1_750 },
    });
  });

  test('a re-stat after the read that disagrees means settling again', () => {
    const clock = new FakeClock();
    const first = observeSettling(null, stat(10, 500), clock.nowMs, STABILITY_MS);
    const stable = observeSettling(first.state, stat(10, 500), clock.advance(100), STABILITY_MS);

    expect(stable.kind).toBe('stable');
    expect(observeSettling(stable.state, stat(12, 600), clock.advance(5), STABILITY_MS)).toEqual({
      kind: 'settling',
      state: { signature: stat(12, 600), sinceMs: 1_105 },
      lookAgainAtMs: 1_205,
    });
  });

  test('a re-stat after the read that agrees stays stable', () => {
    const clock = new FakeClock();
    const first = observeSettling(null, stat(10, 500), clock.nowMs, STABILITY_MS);
    const stable = observeSettling(first.state, stat(10, 500), clock.advance(100), STABILITY_MS);

    expect(observeSettling(stable.state, stat(10, 500), clock.advance(5), STABILITY_MS).kind).toBe(
      'stable',
    );
  });
});
