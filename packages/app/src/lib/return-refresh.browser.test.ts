import { focusManager, QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  BRAIN_CHANGES,
  createFreshness,
  maxAge,
  RETURN_PAIR_WINDOW_MS,
  refetchOnReturn,
  refreshOnReturn,
  routeQueryFocusToReturns,
  stampFetch,
  subscribeToReturn,
} from './return-refresh';
import { bindSystemChannel, type SystemChannelBinding } from './system-channel-liveness';

let visibility: DocumentVisibilityState;
let connected = false;
let channel: SystemChannelBinding | null = null;

function connectChannel(): SystemChannelBinding {
  channel ??= bindSystemChannel(() => connected);
  connected = true;
  channel.live();
  return channel;
}

function fetchedNow() {
  return createFreshness(BRAIN_CHANGES, stampFetch());
}

function setVisibility(state: DocumentVisibilityState): void {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
}

function switchAwayAndBack(): void {
  window.dispatchEvent(new Event('blur'));
  setVisibility('hidden');
  setVisibility('visible');
  window.dispatchEvent(new Event('focus'));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  connected = false;
});

afterEach(() => {
  channel?.release();
  channel = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('project data covered by the live change channel', () => {
  test('without a system channel every return refetches, as before', () => {
    expect(createFreshness(BRAIN_CHANGES).isDue()).toBe(true);
    expect(fetchedNow().isDue()).toBe(true);
  });

  test('data fetched while the channel stayed live is current', () => {
    connectChannel();
    const stamp = stampFetch();

    expect(stamp.connection).not.toBeNull();
    expect(createFreshness(BRAIN_CHANGES, stamp).isDue()).toBe(false);
  });

  test('data never loaded, or loaded before the channel synced, is refetched once the channel is live', () => {
    channel = bindSystemChannel(() => connected);
    const loadedWhileConnecting = fetchedNow();
    connectChannel();

    expect(loadedWhileConnecting.isDue()).toBe(true);
    expect(createFreshness(BRAIN_CHANGES).isDue()).toBe(true);
  });

  test('while the channel is down nothing refetches, because its next sync resyncs every view', () => {
    connectChannel();
    const loaded = fetchedNow();
    connected = false;

    expect(stampFetch().connection).toBeNull();
    expect(loaded.isDue()).toBe(false);
    expect(createFreshness(BRAIN_CHANGES).isDue()).toBe(false);
  });

  test('a reconnect makes everything fetched on the previous connection stale', () => {
    const binding = connectChannel();
    const previousConnection = fetchedNow();
    connected = false;
    connected = true;
    binding.live();

    expect(previousConnection.isDue()).toBe(true);
    expect(fetchedNow().isDue()).toBe(false);
  });

  test('a failed or invalidated fetch is refetched on the next return although the channel is live', () => {
    connectChannel();
    const loaded = fetchedNow();
    loaded.invalidate();

    expect(loaded.isDue()).toBe(true);
    loaded.confirm(stampFetch());
    expect(loaded.isDue()).toBe(false);
  });

  test('a released channel no longer vouches for anything', () => {
    const binding = connectChannel();
    const loaded = fetchedNow();
    binding.release();
    channel = null;

    expect(loaded.isDue()).toBe(true);
  });

  test('a replaced channel ignores the old binding', () => {
    const stale = connectChannel();
    channel = bindSystemChannel(() => connected);
    channel.live();
    const loaded = fetchedNow();
    stale.live();
    stale.release();

    expect(loaded.isDue()).toBe(false);
  });

  test('a query refetches on return only when its data predates the live connection or was invalidated', () => {
    vi.setSystemTime(1_000);
    const beforeSync = { state: { dataUpdatedAt: Date.now(), isInvalidated: false } };
    vi.setSystemTime(2_000);
    const binding = connectChannel();
    vi.setSystemTime(3_000);
    const afterSync = { state: { dataUpdatedAt: Date.now(), isInvalidated: false } };

    expect(refetchOnReturn(beforeSync)).toBe(true);
    expect(refetchOnReturn(afterSync)).toBe(false);
    expect(refetchOnReturn({ state: { dataUpdatedAt: 0, isInvalidated: false } })).toBe(true);
    expect(refetchOnReturn({ state: { ...afterSync.state, isInvalidated: true } })).toBe(true);

    connected = false;
    expect(refetchOnReturn(beforeSync)).toBe(false);
    expect(refetchOnReturn({ state: { ...afterSync.state, isInvalidated: true } })).toBe(false);

    connected = true;
    vi.setSystemTime(4_000);
    binding.live();
    expect(refetchOnReturn(afterSync)).toBe(true);
  });
});

describe('data with no live change signal', () => {
  const MAX_AGE_MS = 60_000;

  test('is refetched on return only once it is older than its maximum age', () => {
    vi.setSystemTime(10_000);
    const settings = createFreshness(maxAge(MAX_AGE_MS));
    expect(settings.isDue()).toBe(true);

    settings.confirm(stampFetch());
    vi.setSystemTime(10_000 + MAX_AGE_MS - 1);
    expect(settings.isDue()).toBe(false);
    expect(settings.msUntilDue()).toBe(1);

    vi.setSystemTime(10_000 + MAX_AGE_MS);
    expect(settings.isDue()).toBe(true);
    expect(settings.msUntilDue()).toBe(0);
  });

  test('a failed fetch makes it due at once, whatever the system channel says', () => {
    connectChannel();
    const settings = createFreshness(maxAge(MAX_AGE_MS));
    settings.confirm(stampFetch());
    expect(settings.isDue()).toBe(false);

    settings.invalidate();
    expect(settings.isDue()).toBe(true);

    settings.confirm(stampFetch());
    connected = false;
    expect(settings.isDue()).toBe(false);
  });
});

describe('return events', () => {
  test('one tab switch reports one return although it fires visibilitychange and focus', ({
    onTestFinished,
  }) => {
    const returned = vi.fn();
    onTestFinished(subscribeToReturn(returned));

    switchAwayAndBack();

    expect(returned).toHaveBeenCalledTimes(1);
  });

  test('focus arriving before visibilitychange still counts once', ({ onTestFinished }) => {
    const returned = vi.fn();
    onTestFinished(subscribeToReturn(returned));
    setVisibility('hidden');
    window.dispatchEvent(new Event('focus'));
    setVisibility('visible');

    expect(returned).toHaveBeenCalledTimes(1);
  });

  test('every separate return to the tab is its own return', ({ onTestFinished }) => {
    const returned = vi.fn();
    onTestFinished(subscribeToReturn(returned));

    switchAwayAndBack();
    switchAwayAndBack();
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));

    expect(returned).toHaveBeenCalledTimes(3);
  });

  test('a focus long after the tab became visible is a separate return', ({ onTestFinished }) => {
    const returned = vi.fn();
    onTestFinished(subscribeToReturn(returned));
    setVisibility('hidden');
    setVisibility('visible');
    vi.advanceTimersByTime(RETURN_PAIR_WINDOW_MS);
    window.dispatchEvent(new Event('focus'));

    expect(returned).toHaveBeenCalledTimes(2);
  });

  test('hiding the tab is not a return, and unsubscribed listeners hear nothing', ({
    onTestFinished,
  }) => {
    const returned = vi.fn();
    const unsubscribe = subscribeToReturn(returned);
    onTestFinished(unsubscribe);
    setVisibility('hidden');
    expect(returned).not.toHaveBeenCalled();

    unsubscribe();
    switchAwayAndBack();
    expect(returned).not.toHaveBeenCalled();
  });

  test('a return refreshes only data that is due', ({ onTestFinished }) => {
    connectChannel();
    const loaded = fetchedNow();
    const refresh = vi.fn();
    onTestFinished(refreshOnReturn(loaded, refresh));

    switchAwayAndBack();
    expect(refresh).not.toHaveBeenCalled();

    loaded.invalidate();
    switchAwayAndBack();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  test('queries hear the same returns: one per tab switch, and a window focus without a tab switch', async ({
    onTestFinished,
  }) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
    client.mount();
    const queryFn = vi.fn(async () => 'data');
    const observer = new QueryObserver(client, { queryKey: ['return-probe'], queryFn });
    const unsubscribeObserver = observer.subscribe(() => {});
    onTestFinished(() => {
      focusManager.setEventListener(() => () => {});
      unsubscribeObserver();
      client.unmount();
      client.clear();
    });
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));
    routeQueryFocusToReturns(focusManager);

    switchAwayAndBack();
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));

    vi.advanceTimersByTime(RETURN_PAIR_WINDOW_MS);
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(3));
  });
});
