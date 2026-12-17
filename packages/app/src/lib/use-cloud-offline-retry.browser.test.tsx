import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cloudUnavailableOfflineCopy } from './cloud-connection-copy';
import { cloudLoadErrorMessage } from './cloud-network-error';
import { notifyConnectionRecovered } from './connectivity-retry';
import { useCloudOfflineRetry } from './use-cloud-offline-retry';

function FailedPanel({
  error,
  retry,
  resetKey,
}: {
  error: unknown;
  retry: () => void;
  resetKey?: unknown;
}) {
  useCloudOfflineRetry(error, retry, resetKey);
  return <p>{cloudLoadErrorMessage(error, 'Other error')}</p>;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.useRealTimers();
});

describe('cloud offline retry lifecycle', () => {
  test.each(['project request', 'browser online'])(
    'reconciles %s recovery received while the failed load is still in flight',
    (source) => {
      const retry = vi.fn();
      const panel = render(<FailedPanel error={null} retry={retry} />);
      act(() => {
        if (source === 'project request') notifyConnectionRecovered();
        else window.dispatchEvent(new window.Event('online'));
      });
      expect(retry).not.toHaveBeenCalled();
      panel.rerender(<FailedPanel error={new TypeError('Failed to fetch')} retry={retry} />);
      expect(retry).toHaveBeenCalledOnce();
      act(() => vi.advanceTimersByTime(999));
      expect(retry).toHaveBeenCalledOnce();
    },
  );
  test('repeated identical messages retry with capped backoff', () => {
    const retry = vi.fn();
    render(<FailedPanel error={cloudUnavailableOfflineCopy()} retry={retry} />);
    expect(screen.getByText(cloudUnavailableOfflineCopy())).toBeTruthy();
    for (const [index, delay] of [2000, 4000, 8000, 16000, 30000, 30000].entries()) {
      act(() => vi.advanceTimersByTime(delay - 1));
      expect(retry).toHaveBeenCalledTimes(index);
      act(() => vi.advanceTimersByTime(1));
      expect(retry).toHaveBeenCalledTimes(index + 1);
    }
  });
  test('a new reset key starts the backoff over at its first step', () => {
    const retry = vi.fn();
    const offline = cloudUnavailableOfflineCopy();
    const panel = render(<FailedPanel error={offline} retry={retry} resetKey="first" />);
    for (const delay of [2000, 4000, 8000]) act(() => vi.advanceTimersByTime(delay));
    expect(retry).toHaveBeenCalledTimes(3);

    panel.rerender(<FailedPanel error={null} retry={retry} resetKey="second" />);
    panel.rerender(<FailedPanel error={offline} retry={retry} resetKey="second" />);

    act(() => vi.advanceTimersByTime(1999));
    expect(retry).toHaveBeenCalledTimes(3);
    act(() => vi.advanceTimersByTime(1));
    expect(retry).toHaveBeenCalledTimes(4);
  });
  test('a new request with the same error restarts retries and cancels the old deadline', () => {
    const retryA = vi.fn();
    const retryB = vi.fn();
    const offline = cloudUnavailableOfflineCopy();
    const panel = render(<FailedPanel error={offline} retry={retryA} resetKey="A" />);
    for (const delay of [2000, 4000, 8000]) act(() => vi.advanceTimersByTime(delay));
    expect(retryA).toHaveBeenCalledTimes(3);
    panel.rerender(<FailedPanel error={offline} retry={retryB} resetKey="B" />);
    act(() => vi.advanceTimersByTime(1999));
    expect(retryB).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(retryB).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(4000));
    act(() => vi.advanceTimersByTime(8000));
    expect(retryB).toHaveBeenCalledTimes(3);
    act(() => vi.advanceTimersByTime(2000));
    expect(retryB).toHaveBeenCalledTimes(3);
    expect(retryA).toHaveBeenCalledTimes(3);
  });

  test('the same key preserves the pending deadline across renders', () => {
    const retry = vi.fn();
    const offline = cloudUnavailableOfflineCopy();
    const panel = render(<FailedPanel error={offline} retry={retry} resetKey="A" />);
    act(() => vi.advanceTimersByTime(1000));
    panel.rerender(<FailedPanel error={offline} retry={retry} resetKey="A" />);
    act(() => vi.advanceTimersByTime(1000));
    expect(retry).toHaveBeenCalledOnce();
  });

  test('recovery wakes the replacement request only once and unmount disposes it', () => {
    const retry = vi.fn();
    const offline = cloudUnavailableOfflineCopy();
    const panel = render(<FailedPanel error={offline} retry={retry} resetKey="A" />);
    panel.rerender(<FailedPanel error={offline} retry={retry} resetKey="B" />);
    act(() => notifyConnectionRecovered());
    expect(retry).toHaveBeenCalledOnce();
    panel.unmount();
    act(() => {
      notifyConnectionRecovered();
      vi.advanceTimersByTime(60000);
    });
    expect(retry).toHaveBeenCalledOnce();
  });
  test('a cleared error under the same reset key keeps the backoff climbing', () => {
    const retry = vi.fn();
    const offline = cloudUnavailableOfflineCopy();
    const panel = render(<FailedPanel error={offline} retry={retry} resetKey="same" />);
    act(() => vi.advanceTimersByTime(2000));
    expect(retry).toHaveBeenCalledOnce();

    panel.rerender(<FailedPanel error={null} retry={retry} resetKey="same" />);
    panel.rerender(<FailedPanel error={offline} retry={retry} resetKey="same" />);

    act(() => vi.advanceTimersByTime(2000));
    expect(retry).toHaveBeenCalledOnce();
  });
  test('unmount cancels timers and connectivity listeners', () => {
    const retry = vi.fn();
    const mounted = render(<FailedPanel error={new TypeError('Failed to fetch')} retry={retry} />);
    mounted.unmount();
    act(() => {
      notifyConnectionRecovered();
      vi.advanceTimersByTime(60000);
    });
    expect(retry).not.toHaveBeenCalled();
  });
  test('non-network TypeErrors remain visible without retry', () => {
    const retry = vi.fn();
    render(
      <FailedPanel error={new TypeError('Cannot read properties of undefined')} retry={retry} />,
    );
    expect(screen.getByText('Cannot read properties of undefined')).toBeTruthy();
    act(() => {
      notifyConnectionRecovered();
      vi.advanceTimersByTime(60000);
    });
    expect(retry).not.toHaveBeenCalled();
  });
  test.each(['Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.'])(
    'recognizes browser network errors: %s',
    (message) => {
      const retry = vi.fn();
      render(<FailedPanel error={new TypeError(message)} retry={retry} />);
      expect(screen.getByText(cloudUnavailableOfflineCopy())).toBeTruthy();
      act(() => notifyConnectionRecovered());
      expect(retry).toHaveBeenCalledOnce();
    },
  );
});
