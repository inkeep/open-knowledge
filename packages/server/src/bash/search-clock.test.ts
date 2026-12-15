import { describe, expect, test } from 'vitest';
import { FROZEN_CLOCK_SEARCH_CHARS, SearchClock } from './search-clock.ts';

const MIB = 1024 * 1024;

function fakeClock(limitMs: number, msPerTurn = 0) {
  let now = 0;
  let turns = 0;
  const clock = new SearchClock(limitMs, {
    now: () => now,
    turn: async () => {
      turns += 1;
      now += msPerTurn;
    },
  });
  return {
    clock,
    advance: (ms: number) => {
      now += ms;
    },
    turns: () => turns,
  };
}

describe('SearchClock', () => {
  test('admits content outside a search without waiting or timing it', async () => {
    const { clock, advance, turns } = fakeClock(1000);
    advance(5000);

    expect(await clock.admit(10 * MIB)).toBe(true);
    expect(turns()).toBe(0);
  });

  test('waits a turn whenever a running search has been handed another MiB', async () => {
    const { clock, turns } = fakeClock(1000);

    await clock.time(async () => {
      for (let file = 0; file < 8; file++) await clock.admit(MIB / 4);
      expect(turns()).toBe(2);
      await clock.admit(3 * MIB);
    });

    expect(turns()).toBe(3);
  });

  test('refuses content once the running search has passed its limit', async () => {
    const { clock, advance } = fakeClock(1000);

    await clock.time(async () => {
      advance(999);
      expect(await clock.admit(1)).toBe(true);
      advance(2);
      expect(await clock.admit(1)).toBe(false);
    });
  });

  test('adds up time across searches but not the time between them', async () => {
    const { clock, advance } = fakeClock(1000);

    await clock.time(async () => advance(600));
    advance(10_000);

    await clock.time(async () => {
      advance(300);
      expect(await clock.admit(1)).toBe(true);
      advance(200);
      expect(await clock.admit(1)).toBe(false);
    });
  });

  test('reports the time its finished searches spent, without the time between them', async () => {
    const { clock, advance } = fakeClock(1000);
    expect(clock.searchedMs()).toBe(0);

    await clock.time(async () => advance(600));
    advance(10_000);
    await clock.time(async () => advance(300));

    expect(clock.searchedMs()).toBe(900);
  });

  test('reports text a search admitted while the clock stood still at the budget’s rate', async () => {
    const { clock } = fakeClock(1000);

    await clock.time(async () => {
      expect(await clock.admit(8 * MIB)).toBe(true);
    });

    expect(clock.searchedMs()).toBe(250);
  });

  test('reports the time a search ran plus the text it admitted after the clock last moved', async () => {
    const { clock, advance } = fakeClock(1000);

    await clock.time(async () => {
      advance(300);
      expect(await clock.admit(8 * MIB)).toBe(true);
    });

    expect(clock.searchedMs()).toBe(550);
  });

  test('counts overlapping pipeline stages once', async () => {
    const { clock, advance } = fakeClock(1000);
    let release = () => {};
    const upstream = clock.time(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      release = resolve;
      return promise;
    });

    await clock.time(async () => advance(800));
    release();
    await upstream;

    await clock.time(async () => {
      advance(150);
      expect(await clock.admit(1)).toBe(true);
    });
  });

  test('stops timing a search that throws', async () => {
    const { clock, advance } = fakeClock(1000);

    await expect(
      clock.time(async () => {
        advance(500);
        throw new Error('grep failed');
      }),
    ).rejects.toThrow('grep failed');
    advance(10_000);

    await clock.time(async () => {
      expect(await clock.admit(1)).toBe(true);
    });
  });

  test('reads the clock after the turn, so time spent before the turn counts', async () => {
    const { clock } = fakeClock(1000, 1500);

    await clock.time(async () => {
      expect(await clock.admit(MIB)).toBe(false);
    });
  });

  test('reports over the limit without another admit once a search has run past it', async () => {
    const { clock, advance } = fakeClock(1000);

    await clock.time(async () => {
      expect(clock.overLimit()).toBe(false);
      advance(1001);
      expect(clock.overLimit()).toBe(true);
    });
    expect(clock.overLimit()).toBe(false);
  });

  test('bounds a search by characters when the clock never moves', async () => {
    const { clock } = fakeClock(1000);

    await clock.time(async () => {
      expect(await clock.admit(FROZEN_CLOCK_SEARCH_CHARS)).toBe(true);
      expect(await clock.admit(1)).toBe(false);
      expect(clock.overLimit()).toBe(true);
    });
  });

  test('applies the character bound when the clock moves once and then freezes', async () => {
    const { clock, advance } = fakeClock(1000);

    await clock.time(async () => {
      advance(5);
      expect(await clock.admit(MIB)).toBe(true);
      expect(await clock.admit(FROZEN_CLOCK_SEARCH_CHARS)).toBe(false);
    });
  });

  test('keeps a batch counted when each read moves the clock before any of it is searched', async () => {
    const { clock, advance } = fakeClock(1000);

    await clock.time(async () => {
      const handedOver: Promise<boolean>[] = [];
      for (let file = 0; file < 50; file++) {
        advance(1);
        handedOver.push(clock.admit(MIB));
      }
      const admitted = await Promise.all(handedOver);
      expect(admitted.indexOf(false)).toBeGreaterThan(0);
      expect(admitted.indexOf(false)).toBeLessThanOrEqual(32);
    });
  });

  test('charges text searched after a clock move against what is left of the limit', async () => {
    const { clock, advance } = fakeClock(1000);

    await clock.time(async () => {
      expect(await clock.admit(FROZEN_CLOCK_SEARCH_CHARS - MIB)).toBe(true);
      advance(500);
      expect(await clock.admit(MIB)).toBe(true);
      expect(await clock.admit(16 * MIB)).toBe(false);
    });
  });

  test('lets a large search through while the clock keeps advancing', async () => {
    const { clock } = fakeClock(1000, 1);

    await clock.time(async () => {
      for (let mib = 0; mib < 64; mib++) expect(await clock.admit(MIB)).toBe(true);
    });
  });

  test('keeps text from an earlier search charged when the clock moves between searches', async () => {
    const { clock, advance } = fakeClock(1000);

    await clock.time(async () => {
      expect(await clock.admit(30 * MIB)).toBe(true);
    });
    advance(5000);

    await clock.time(async () => {
      let admitted = 0;
      while (admitted < 32 && (await clock.admit(MIB))) admitted++;
      expect(admitted).toBe(2);
    });
  });

  test('keeps text from an earlier search charged when the clock never moves', async () => {
    const { clock } = fakeClock(1000);

    await clock.time(async () => {
      expect(await clock.admit(30 * MIB)).toBe(true);
    });

    await clock.time(async () => {
      expect(await clock.admit(2 * MIB)).toBe(true);
      expect(await clock.admit(MIB)).toBe(false);
    });
  });

  test('lets the next search time text an earlier search left untimed when the clock has not moved between them', async () => {
    const { clock, advance } = fakeClock(1000);

    await clock.time(async () => {
      expect(await clock.admit(30 * MIB)).toBe(true);
    });

    await clock.time(async () => {
      advance(400);
      expect(await clock.admit(MIB)).toBe(true);
      expect(await clock.admit(16 * MIB)).toBe(true);
    });
  });

  test('releases text a clock reading inside the search covered, so moves between searches add nothing', async () => {
    const { clock, advance } = fakeClock(1000);

    await clock.time(async () => {
      expect(await clock.admit(30 * MIB)).toBe(true);
      advance(1);
    });
    advance(5000);

    await clock.time(async () => {
      expect(await clock.admit(30 * MIB)).toBe(true);
    });
  });
});
