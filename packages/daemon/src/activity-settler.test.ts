import { describe, expect, it } from 'vitest';
import {
  type ActivitySettler,
  createActivitySettler,
  type QuietEvent,
  type RelevanceToken,
} from './activity-settler.ts';
import { DETECTOR_POLICY } from './bulk-policy.ts';

interface ScheduledTimer {
  readonly at: number;
  readonly callback: () => void;
}

function manualScheduler() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, ScheduledTimer>();
  const runDue = (until: number) => {
    for (;;) {
      let dueId: number | null = null;
      let due: ScheduledTimer | null = null;
      for (const [id, timer] of timers) {
        if (timer.at <= until && (due === null || timer.at < due.at)) {
          dueId = id;
          due = timer;
        }
      }
      if (dueId === null || due === null) break;
      timers.delete(dueId);
      now = Math.max(now, due.at);
      due.callback();
    }
    now = until;
  };
  return {
    clock: { now: () => now },
    timers: {
      set(callback: () => void, delayMs: number): unknown {
        const id = nextId;
        nextId += 1;
        timers.set(id, { at: now + delayMs, callback });
        return id;
      },
      clear(handle: unknown): void {
        if (typeof handle === 'number') timers.delete(handle);
      },
    },
    advanceTo(at: number) {
      runDue(at);
    },
    advanceBy(ms: number) {
      runDue(now + ms);
    },
    now: () => now,
    liveTimers: () => timers.size,
  };
}

function rig() {
  const scheduler = manualScheduler();
  const quiet: { readonly at: number; readonly event: QuietEvent }[] = [];
  const settler = createActivitySettler({
    clock: scheduler.clock,
    timers: scheduler.timers,
    onQuiet: (event) => quiet.push({ at: scheduler.now(), event }),
  });
  return { scheduler, settler, quiet };
}

function save(settler: ActivitySettler, relPath: string): void {
  settler.signal({ scope: 'path', relPath }, 'relevant');
}

function hintsOf(event: QuietEvent | undefined): readonly string[] | 'rescan' {
  if (event === undefined) throw new Error('no quiet event');
  return event.dirty.kind === 'rescan' ? 'rescan' : event.dirty.hints.map((hint) => hint.relPath);
}

function settle(settler: ActivitySettler): void {
  const pass = settler.beginPass();
  expect(settler.completePass(pass).kind).toBe('valid');
}

describe('activity settler: quiet interval', () => {
  it('a single save closes admission at once and settles after exactly 1,000 ms', () => {
    const { scheduler, settler, quiet } = rig();
    expect(settler.isOutboundOpen()).toBe(true);
    save(settler, 'notes/a.md');
    expect(settler.isOutboundOpen()).toBe(false);
    scheduler.advanceTo(999);
    expect(quiet).toHaveLength(0);
    expect(settler.status().phase).toBe('settling');
    scheduler.advanceTo(1000);
    expect(quiet).toHaveLength(1);
    expect(quiet[0]?.at).toBe(1000);
    expect(hintsOf(quiet[0]?.event)).toEqual(['notes/a.md']);
    expect(settler.status().phase).toBe('quiet');
    expect(settler.isOutboundOpen()).toBe(false);
    settle(settler);
    expect(settler.isOutboundOpen()).toBe(true);
    expect(settler.status().phase).toBe('settled');
    expect(settler.status().hintCount).toBe(0);
  });

  it('renews quiet from the signal observation time, not the relevance verdict time', () => {
    const { scheduler, settler, quiet } = rig();
    const token = settler.signal({ scope: 'path', relPath: 'a.md' });
    expect(token).not.toBeNull();
    scheduler.advanceTo(400);
    if (token) settler.resolve(token, 'relevant');
    scheduler.advanceTo(999);
    expect(quiet).toHaveLength(0);
    scheduler.advanceTo(1000);
    expect(quiet.map((entry) => entry.at)).toEqual([1000]);
  });

  it('a simultaneous ten-item burst settles as one episode', () => {
    const { scheduler, settler, quiet } = rig();
    for (let index = 0; index < 10; index += 1) save(settler, `burst/${index}.md`);
    scheduler.advanceTo(5000);
    expect(quiet).toHaveLength(1);
    expect(quiet[0]?.at).toBe(1000);
    const hints = hintsOf(quiet[0]?.event);
    expect(hints).toHaveLength(10);
  });

  it('twelve items paced 150 ms apart stay in one episode with no split prefix', () => {
    const { scheduler, settler, quiet } = rig();
    const openDuringRun: boolean[] = [];
    for (let index = 0; index < 12; index += 1) {
      scheduler.advanceTo(index * 150);
      save(settler, `paced/${String(index).padStart(2, '0')}.md`);
      openDuringRun.push(settler.isOutboundOpen());
    }
    scheduler.advanceTo(1000);
    expect(quiet).toHaveLength(0);
    scheduler.advanceTo(1650 + 999);
    expect(quiet).toHaveLength(0);
    scheduler.advanceTo(1650 + 1000);
    expect(quiet).toHaveLength(1);
    expect(hintsOf(quiet[0]?.event)).toHaveLength(12);
    expect(openDuringRun.every((open) => !open)).toBe(true);
  });

  it('a continuous writer of one file keeps admission closed across many intervals', () => {
    const { scheduler, settler, quiet } = rig();
    let everOpen = false;
    for (let tick = 0; tick < 120; tick += 1) {
      scheduler.advanceTo(tick * 900);
      save(settler, 'busy.md');
      everOpen ||= settler.isOutboundOpen();
    }
    const lastWrite = 119 * 900;
    scheduler.advanceTo(lastWrite + 999);
    expect(quiet).toHaveLength(0);
    expect(everOpen).toBe(false);
    expect(scheduler.liveTimers()).toBeLessThanOrEqual(1);
    scheduler.advanceTo(lastWrite + 1000);
    expect(quiet).toHaveLength(1);
  });

  it('a stream of distinct paths just inside the quiet interval never settles while it runs', () => {
    const { scheduler, settler, quiet } = rig();
    for (let tick = 0; tick < 50; tick += 1) {
      scheduler.advanceTo(tick * 999);
      save(settler, `stream/${tick}.md`);
    }
    expect(quiet).toHaveLength(0);
    expect(settler.isOutboundOpen()).toBe(false);
    scheduler.advanceTo(49 * 999 + 1000);
    expect(quiet).toHaveLength(1);
    expect(hintsOf(quiet[0]?.event)).toHaveLength(50);
  });

  it('activity that is never signalled does not extend the wait', () => {
    const control = rig();
    save(control.settler, 'a.md');
    control.scheduler.advanceTo(500);
    save(control.settler, 'b.md');
    control.scheduler.advanceTo(1499);
    expect(control.quiet).toHaveLength(0);
    control.scheduler.advanceTo(1500);
    expect(control.quiet).toHaveLength(1);

    const excluded = rig();
    save(excluded.settler, 'a.md');
    excluded.scheduler.advanceTo(500);
    excluded.scheduler.advanceTo(1000);
    expect(excluded.quiet.map((entry) => entry.at)).toEqual([1000]);
  });

  it('another binding does not extend this binding’s wait', () => {
    const busy = rig();
    const calm = rig();
    save(calm.settler, 'calm.md');
    for (let tick = 0; tick < 5; tick += 1) {
      busy.scheduler.advanceTo(tick * 500);
      save(busy.settler, 'busy.md');
      calm.scheduler.advanceTo(tick * 500);
    }
    calm.scheduler.advanceTo(1000);
    busy.scheduler.advanceTo(1000);
    expect(calm.quiet.map((entry) => entry.at)).toEqual([1000]);
    expect(busy.quiet).toHaveLength(0);
  });
});

describe('activity settler: relevance', () => {
  it('a verified echo never extends the quiet interval', () => {
    const control = rig();
    save(control.settler, 'a.md');
    control.scheduler.advanceTo(900);
    const real = control.settler.signal({ scope: 'path', relPath: 'b.md' });
    control.scheduler.advanceTo(950);
    if (real) control.settler.resolve(real, 'relevant');
    control.scheduler.advanceTo(1899);
    expect(control.quiet).toHaveLength(0);
    control.scheduler.advanceTo(1900);
    expect(control.quiet.map((entry) => entry.at)).toEqual([1900]);

    const echoed = rig();
    save(echoed.settler, 'a.md');
    echoed.scheduler.advanceTo(900);
    const echo = echoed.settler.signal({ scope: 'path', relPath: 'b.md' });
    echoed.scheduler.advanceTo(950);
    if (echo) expect(echoed.settler.resolve(echo, 'echo')).toBe(true);
    echoed.scheduler.advanceTo(1000);
    expect(echoed.quiet.map((entry) => entry.at)).toEqual([1000]);
  });

  it('an unresolved relevance check keeps admission closed past the quiet interval', () => {
    const { scheduler, settler, quiet } = rig();
    save(settler, 'a.md');
    scheduler.advanceTo(100);
    const token = settler.signal({ scope: 'path', relPath: 'b.md' });
    scheduler.advanceTo(10_000);
    expect(quiet).toHaveLength(0);
    expect(settler.isOutboundOpen()).toBe(false);
    expect(settler.status().pendingRelevance).toBe(1);
    if (token) settler.resolve(token, 'irrelevant');
    scheduler.advanceBy(0);
    expect(quiet.map((entry) => entry.at)).toEqual([10_000]);
  });

  it('echo-only activity on a settled binding reopens without a classification pass', () => {
    const { scheduler, settler, quiet } = rig();
    const token = settler.signal({ scope: 'path', relPath: 'downloaded.md' });
    expect(settler.isOutboundOpen()).toBe(false);
    if (token) settler.resolve(token, 'echo');
    expect(settler.isOutboundOpen()).toBe(true);
    expect(settler.status().hintCount).toBe(0);
    scheduler.advanceTo(5000);
    expect(quiet).toHaveLength(0);

    const control = rig();
    const relevant = control.settler.signal({ scope: 'path', relPath: 'edited.md' });
    if (relevant) control.settler.resolve(relevant, 'relevant');
    expect(control.settler.isOutboundOpen()).toBe(false);
    control.scheduler.advanceTo(1000);
    expect(control.quiet).toHaveLength(1);
  });

  it('ignores a repeated or foreign resolution so admission cannot open early', () => {
    const { settler } = rig();
    const other = rig().settler;
    const first = settler.signal({ scope: 'path', relPath: 'a.md' });
    const second = settler.signal({ scope: 'path', relPath: 'b.md' });
    const foreign = other.signal({ scope: 'path', relPath: 'c.md' });
    if (!first || !second || !foreign) throw new Error('expected pending tokens');
    expect(settler.resolve(first, 'echo')).toBe(true);
    expect(settler.resolve(first, 'echo')).toBe(false);
    expect(settler.resolve(foreign, 'echo')).toBe(false);
    const forged: RelevanceToken = { generation: second.generation, observedAtMs: 0 };
    expect(settler.resolve(forged, 'echo')).toBe(false);
    expect(settler.isOutboundOpen()).toBe(false);
    expect(settler.resolve(second, 'echo')).toBe(true);
    expect(settler.isOutboundOpen()).toBe(true);
  });

  it('bumps the activity generation on every raw signal', () => {
    const { settler } = rig();
    expect(settler.generation()).toBe(0);
    save(settler, 'a.md');
    const token = settler.signal({ scope: 'path', relPath: 'b.md' });
    expect(settler.generation()).toBe(2);
    expect(token?.generation).toBe(2);
  });
});

describe('activity settler: bounded hints', () => {
  it('holds 4,096 distinct hints, then replaces them with one rescan marker', () => {
    const { scheduler, settler, quiet } = rig();
    for (let index = 0; index < DETECTOR_POLICY.maxDirtyPathHints; index += 1) {
      save(settler, `many/${index}.md`);
    }
    save(settler, 'many/0.md');
    expect(settler.status()).toMatchObject({ hintCount: 4096, rescanRequired: false });
    save(settler, 'many/overflow.md');
    expect(settler.status()).toMatchObject({ hintCount: 0, rescanRequired: true });
    for (let index = 0; index < 20_000; index += 1) save(settler, `more/${index}.md`);
    expect(settler.status()).toMatchObject({ hintCount: 0, rescanRequired: true });
    expect(settler.generation()).toBe(4096 + 2 + 20_000);
    expect(settler.isOutboundOpen()).toBe(false);
    scheduler.advanceTo(999);
    expect(quiet).toHaveLength(0);
    scheduler.advanceTo(1000);
    expect(hintsOf(quiet[0]?.event)).toBe('rescan');
    settle(settler);
    expect(settler.status()).toMatchObject({ rescanRequired: false, hintCount: 0 });
    save(settler, 'after.md');
    expect(settler.status().hintCount).toBe(1);
  });

  it('overflow from echoes still requires a full pass before admission reopens', () => {
    const { scheduler, settler, quiet } = rig();
    const tokens: RelevanceToken[] = [];
    for (let index = 0; index <= DETECTOR_POLICY.maxDirtyPathHints; index += 1) {
      const token = settler.signal({ scope: 'path', relPath: `echo/${index}.md` });
      if (token) tokens.push(token);
    }
    for (const token of tokens) settler.resolve(token, 'echo');
    expect(settler.isOutboundOpen()).toBe(false);
    scheduler.advanceBy(0);
    expect(hintsOf(quiet[0]?.event)).toBe('rescan');
    settle(settler);
    expect(settler.isOutboundOpen()).toBe(true);
  });

  it('a whole-binding hint requires a rescan without bypassing quiet', () => {
    const { scheduler, settler, quiet } = rig();
    settler.signal({ scope: 'binding' }, 'relevant');
    expect(settler.status().rescanRequired).toBe(true);
    scheduler.advanceTo(999);
    expect(quiet).toHaveLength(0);
    scheduler.advanceTo(1000);
    expect(hintsOf(quiet[0]?.event)).toBe('rescan');
  });

  it('widens a path hint to a subtree hint without counting it twice', () => {
    const { scheduler, settler, quiet } = rig();
    settler.signal({ scope: 'path', relPath: 'dir' }, 'relevant');
    settler.signal({ scope: 'subtree', relPath: 'dir' }, 'relevant');
    settler.signal({ scope: 'path', relPath: 'dir' }, 'relevant');
    scheduler.advanceTo(1000);
    const event = quiet[0]?.event;
    expect(event?.dirty).toEqual({ kind: 'hints', hints: [{ relPath: 'dir', scope: 'subtree' }] });
  });
});

describe('activity settler: classification passes', () => {
  it('discards a pass invalidated by new relevant activity and fires again after quiet', () => {
    const { scheduler, settler, quiet } = rig();
    save(settler, 'a.md');
    scheduler.advanceTo(1000);
    expect(quiet).toHaveLength(1);
    const pass = settler.beginPass();
    expect(pass.quietAtBegin).toBe(true);
    expect(settler.status().phase).toBe('classifying');
    scheduler.advanceTo(1200);
    save(settler, 'b.md');
    expect(settler.checkPass(pass)).toEqual({ kind: 'invalidated', reason: 'relevant-activity' });
    scheduler.advanceTo(1500);
    expect(settler.completePass(pass)).toEqual({
      kind: 'invalidated',
      reason: 'relevant-activity',
    });
    expect(settler.isOutboundOpen()).toBe(false);
    scheduler.advanceTo(2199);
    expect(quiet).toHaveLength(1);
    scheduler.advanceTo(2200);
    expect(quiet).toHaveLength(2);
    expect(hintsOf(quiet[1]?.event)).toEqual(['a.md', 'b.md']);
    settle(settler);
    expect(settler.isOutboundOpen()).toBe(true);
  });

  it('refires at once when the invalidating activity is already a full interval old', () => {
    const { scheduler, settler, quiet } = rig();
    save(settler, 'a.md');
    scheduler.advanceTo(1000);
    const pass = settler.beginPass();
    scheduler.advanceTo(1100);
    save(settler, 'b.md');
    scheduler.advanceTo(5000);
    expect(quiet).toHaveLength(1);
    expect(settler.completePass(pass).kind).toBe('invalidated');
    scheduler.advanceBy(0);
    expect(quiet).toHaveLength(2);
  });

  it('treats a pass completed while relevance is pending as invalid and reschedules', () => {
    const { scheduler, settler, quiet } = rig();
    save(settler, 'a.md');
    scheduler.advanceTo(1000);
    const pass = settler.beginPass();
    const token = settler.signal({ scope: 'path', relPath: 'b.md' });
    expect(settler.completePass(pass)).toEqual({
      kind: 'invalidated',
      reason: 'relevance-pending',
    });
    if (token) settler.resolve(token, 'echo');
    scheduler.advanceBy(0);
    expect(quiet).toHaveLength(2);
    settle(settler);
    expect(settler.isOutboundOpen()).toBe(true);
  });

  it('accepts a pass across irrelevant activity that resolved before completion', () => {
    const { scheduler, settler } = rig();
    save(settler, 'a.md');
    scheduler.advanceTo(1000);
    const pass = settler.beginPass();
    const token = settler.signal({ scope: 'path', relPath: 'echo.md' });
    if (token) settler.resolve(token, 'echo');
    expect(settler.completePass(pass).kind).toBe('valid');
    expect(settler.isOutboundOpen()).toBe(true);
  });

  it('refuses a pass begun before quiet even if nothing changed afterwards', () => {
    const { scheduler, settler, quiet } = rig();
    save(settler, 'a.md');
    scheduler.advanceTo(500);
    const early = settler.beginPass();
    expect(early.quietAtBegin).toBe(false);
    scheduler.advanceTo(3000);
    expect(quiet).toHaveLength(0);
    expect(settler.completePass(early)).toEqual({
      kind: 'invalidated',
      reason: 'not-quiet-at-begin',
    });
    scheduler.advanceBy(0);
    expect(quiet).toHaveLength(1);
  });

  it('refuses a pass begun while a relevance check was pending, even once it resolves', () => {
    const { scheduler, settler } = rig();
    save(settler, 'a.md');
    scheduler.advanceTo(1000);
    const token = settler.signal({ scope: 'path', relPath: 'b.md' });
    const pass = settler.beginPass();
    expect(pass.quietAtBegin).toBe(false);
    if (token) settler.resolve(token, 'relevant');
    expect(settler.completePass(pass)).toEqual({
      kind: 'invalidated',
      reason: 'not-quiet-at-begin',
    });
    scheduler.advanceTo(2000);
    settle(settler);
    expect(settler.isOutboundOpen()).toBe(true);
  });

  it('supersedes an older pass when a newer one begins', () => {
    const { scheduler, settler } = rig();
    save(settler, 'a.md');
    scheduler.advanceTo(1000);
    const older = settler.beginPass();
    const newer = settler.beginPass();
    expect(settler.completePass(older)).toEqual({ kind: 'invalidated', reason: 'superseded' });
    expect(settler.isOutboundOpen()).toBe(false);
    expect(settler.completePass(newer).kind).toBe('valid');
    expect(settler.completePass(newer)).toEqual({ kind: 'invalidated', reason: 'superseded' });
  });

  it('captures the dirty set at the start of a pass', () => {
    const { scheduler, settler } = rig();
    save(settler, 'b.md');
    save(settler, 'a.md');
    scheduler.advanceTo(1000);
    const pass = settler.beginPass();
    expect(pass.dirty).toEqual({
      kind: 'hints',
      hints: [
        { relPath: 'a.md', scope: 'path' },
        { relPath: 'b.md', scope: 'path' },
      ],
    });
  });
});

describe('activity settler: disposal', () => {
  it('stops firing after dispose', () => {
    const { scheduler, settler, quiet } = rig();
    save(settler, 'a.md');
    settler.dispose();
    scheduler.advanceTo(5000);
    expect(quiet).toHaveLength(0);
    expect(scheduler.liveTimers()).toBe(0);
  });
});
