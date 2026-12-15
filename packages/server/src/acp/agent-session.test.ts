import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  HandshakeTimeoutError,
  HandshakeWindowSpentError,
  SessionPrepWindowSpentError,
  settleWithin,
} from './agent-session.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('HandshakeTimeoutError', () => {
  test('formats seconds and whole minutes cleanly', () => {
    expect(new HandshakeTimeoutError(500).message).toBe("the agent didn't answer within 1 second");
    expect(new HandshakeTimeoutError(90_000).message).toBe(
      "the agent didn't answer within 90 seconds",
    );
    expect(new HandshakeTimeoutError(120_000).message).toBe(
      "the agent didn't answer within 2 minutes",
    );
    expect(new HandshakeTimeoutError(30 * 60 * 1000).message).toBe(
      "the agent didn't answer within 30 minutes",
    );
  });

  test('HandshakeWindowSpentError and SessionPrepWindowSpentError describe their failure', () => {
    expect(new HandshakeWindowSpentError().message).toBe(
      "the agent didn't answer before this attempt ran out of time",
    );
    expect(new SessionPrepWindowSpentError().message).toBe(
      'this attempt ran out of time while preparing the session',
    );
  });
});

describe('settleWithin', () => {
  test('resolves with the promise value before the deadline and clears its timer', async () => {
    vi.useFakeTimers();
    const pending = new Promise<string>((resolve) => {
      setTimeout(() => resolve('ok'), 950);
    });
    const settled = settleWithin(pending, 1_000, () => new HandshakeTimeoutError(1_000));
    await vi.advanceTimersByTimeAsync(950);
    await expect(settled).resolves.toBe('ok');
    expect(vi.getTimerCount()).toBe(0);
  });

  test('stays pending until the full deadline, then rejects with the timeout error', async () => {
    vi.useFakeTimers();
    let settled = false;
    const never = new Promise<string>(() => {});
    const outcome = settleWithin(never, 200, () => new HandshakeTimeoutError(200)).then(
      () => {
        settled = true;
        return null;
      },
      (err: unknown) => {
        settled = true;
        return err;
      },
    );
    await vi.advanceTimersByTimeAsync(199);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const err = await outcome;
    expect(settled).toBe(true);
    expect(err).toBeInstanceOf(HandshakeTimeoutError);
    expect(err).toMatchObject({ message: "the agent didn't answer within 1 second" });
    expect(vi.getTimerCount()).toBe(0);
  });
});
