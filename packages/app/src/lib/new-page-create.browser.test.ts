import { afterEach, describe, expect, test, vi } from 'vitest';
import { newConnectivityBackoff } from './connectivity-retry';
import { waitToResendCreate } from './new-page-create';

afterEach(() => {
  vi.useRealTimers();
});

function settled(promise: Promise<void>): () => boolean {
  let done = false;
  void promise.then(() => {
    done = true;
  });
  return () => done;
}

describe('waiting to send a new page again', () => {
  test('the connection coming back while a send was out ends the wait that follows it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const backoff = newConnectivityBackoff();
    const signal = new AbortController().signal;
    window.dispatchEvent(new Event('online'));

    const wait = settled(waitToResendCreate(backoff, signal));
    await vi.advanceTimersByTimeAsync(0);

    expect(wait()).toBe(true);
  });

  test('one recovery ends a wait early, and later waits in the same failing create keep their backoff', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const backoff = newConnectivityBackoff();
    const signal = new AbortController().signal;

    const first = settled(waitToResendCreate(backoff, signal));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(first()).toBe(true);

    const second = settled(waitToResendCreate(backoff, signal));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(3_999);
    expect(second()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(second()).toBe(true);
  });

  test('waits as long as the server asked, even when the connection comes back sooner', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const signal = new AbortController().signal;

    const wait = settled(waitToResendCreate(newConnectivityBackoff(), signal, 20_000));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(19_999);
    expect(wait()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(wait()).toBe(true);
  });

  test('ends when the brain it was made in is left', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const leaving = new AbortController();

    const wait = settled(waitToResendCreate(newConnectivityBackoff(), leaving.signal, 20_000));
    await vi.advanceTimersByTimeAsync(0);
    expect(wait()).toBe(false);
    leaving.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(wait()).toBe(true);
  });
});
