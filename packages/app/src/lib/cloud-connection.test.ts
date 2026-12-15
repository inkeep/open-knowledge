import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  type CloudConnection,
  createCloudConnectionMonitor,
  OFFLINE_GRACE_MS,
  RECONNECTING_GRACE_MS,
  SLOW_ANSWER_GRACE_MS,
} from './cloud-connection';
import { fakeBrowserNetwork, fakeCloudSocket } from './cloud-connection.test-helper';
import {
  beginServerExchange,
  noteServerAnswered,
  noteServerLost,
  offlineWithoutServer,
  subscribeOfflineWithoutServer,
} from './server-reachability';

function watch(initial: 'connecting' | 'connected' | 'disconnected' = 'connecting') {
  const network = fakeBrowserNetwork();
  const monitor = createCloudConnectionMonitor(network);
  onTestFinished(monitor.dispose);
  const seen: CloudConnection[] = [];
  monitor.subscribe(() => seen.push(monitor.current()));
  const socket = fakeCloudSocket(initial);
  monitor.bindSocket(socket, socket.closedOnPurpose);
  return { monitor, network, socket, seen };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('opening', () => {
  test('a page with no brain open has nothing to wait for', () => {
    const monitor = createCloudConnectionMonitor(fakeBrowserNetwork());
    onTestFinished(monitor.dispose);

    expect(monitor.current()).toBe('synced');
  });

  test('a brain opens connecting and is synced once its socket connects', () => {
    const { monitor, socket, seen } = watch();
    expect(monitor.current()).toBe('connecting');

    socket.set('connected');

    expect(seen).toEqual(['connecting', 'synced']);
  });

  test('a socket that is already connected when it is bound is synced at once', () => {
    const { monitor } = watch('connected');

    expect(monitor.current()).toBe('synced');
  });

  test('a launch that never connects stays connecting, then goes offline', async () => {
    const { monitor } = watch();
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS - 1);
    expect(monitor.current()).toBe('connecting');

    await vi.advanceTimersByTimeAsync(1);

    expect(monitor.current()).toBe('offline');
  });

  test('closing the brain leaves the page synced', () => {
    const network = fakeBrowserNetwork();
    const monitor = createCloudConnectionMonitor(network);
    onTestFinished(monitor.dispose);
    const unbind = monitor.bindSocket(fakeCloudSocket('connecting'), () => false);
    expect(monitor.current()).toBe('connecting');

    unbind();

    expect(monitor.current()).toBe('synced');
  });

  test('a second brain opens connecting even after the first one was synced', () => {
    const { monitor, socket } = watch();
    socket.set('connected');

    monitor.bindSocket(fakeCloudSocket('connecting'), () => false);

    expect(monitor.current()).toBe('connecting');
  });

  test('releasing a socket that was already replaced leaves the newer one in charge', () => {
    const network = fakeBrowserNetwork();
    const monitor = createCloudConnectionMonitor(network);
    onTestFinished(monitor.dispose);
    const unbindOld = monitor.bindSocket(fakeCloudSocket('connected'), () => false);
    const current = fakeCloudSocket('connecting');
    monitor.bindSocket(current, current.closedOnPurpose);

    unbindOld();
    expect(monitor.current()).toBe('connecting');
    current.set('connected');

    expect(monitor.current()).toBe('synced');
  });
});

describe('losing the socket', () => {
  test('a brief drop never shows anything', async () => {
    const { socket, seen } = watch('connected');
    seen.length = 0;
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(RECONNECTING_GRACE_MS - 1);
    socket.set('connected');
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS);

    expect(seen).toEqual([]);
  });

  test('a longer drop shows reconnecting, then offline, then synced again', async () => {
    const { socket, seen } = watch('connected');
    seen.length = 0;
    socket.set('disconnected');
    socket.set('connecting');
    await vi.advanceTimersByTimeAsync(RECONNECTING_GRACE_MS);
    expect(seen).toEqual(['reconnecting']);
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS - RECONNECTING_GRACE_MS);
    expect(seen).toEqual(['reconnecting', 'offline']);
    socket.set('connecting');
    expect(seen).toEqual(['reconnecting', 'offline']);

    socket.set('connected');

    expect(seen).toEqual(['reconnecting', 'offline', 'synced']);
  });

  test('a reconnect inside the offline grace returns to synced from reconnecting', async () => {
    const { monitor, socket } = watch('connected');
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(RECONNECTING_GRACE_MS);
    expect(monitor.current()).toBe('reconnecting');

    socket.set('connected');
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS);

    expect(monitor.current()).toBe('synced');
  });

  test('a socket that reconnects before its open page answers keeps the offline clock running', async () => {
    const { monitor, socket } = watch('connected');
    const pageAnswered = monitor.awaitAnswer('page');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      socket.set('disconnected');
      await vi.advanceTimersByTimeAsync(6_000);
      socket.set('connected');
      await vi.advanceTimersByTimeAsync(500);
    }
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(600);
    expect(monitor.current()).toBe('offline');

    socket.set('connected');
    pageAnswered();

    expect(monitor.current()).toBe('synced');
  });

  test('a reconnect whose open page answers restarts the offline clock', async () => {
    const { monitor, socket } = watch('connected');
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS - 1_000);
    const pageAnswered = monitor.awaitAnswer('page');
    socket.set('connected');
    pageAnswered();
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS - 1);

    expect(monitor.current()).toBe('reconnecting');
  });

  test('a drop after the offline grace ran out while connected with an answer outstanding is offline at once', async () => {
    const { monitor, socket } = watch('connected');
    monitor.awaitAnswer('page');
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(15_000);
    socket.set('connected');
    await vi.advanceTimersByTimeAsync(6_000);
    expect(monitor.current()).toBe('slow');

    socket.set('disconnected');

    expect(monitor.current()).toBe('offline');
  });

  test('a drop after the outstanding answer arrived starts a fresh offline clock', async () => {
    const { monitor, socket } = watch('connected');
    const pageAnswered = monitor.awaitAnswer('page');
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(15_000);
    socket.set('connected');
    await vi.advanceTimersByTimeAsync(6_000);
    pageAnswered();
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS - 1);

    expect(monitor.current()).toBe('reconnecting');
  });

  test('the offline clock never fires while the socket is connected', async () => {
    const { monitor, socket } = watch('connected');
    monitor.awaitAnswer('page');
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(1_000);
    socket.set('connected');
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS);

    expect(monitor.current()).toBe('slow');
  });

  test('a socket that flaps without connecting keeps the clock it started with', async () => {
    const { monitor, socket } = watch('connected');
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS - 1_000);
    socket.set('connecting');
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(monitor.current()).toBe('offline');
  });
});

describe('a socket closed on purpose', () => {
  test('a socket the session closes on purpose, as for a hidden tab, keeps the state it had', async () => {
    const { socket, seen } = watch('connected');
    seen.length = 0;

    socket.closeOnPurpose();
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS * 6);

    expect(seen).toEqual([]);
  });

  test('a reopened socket that connects within the reconnect grace never shows a loss', async () => {
    const { socket, seen } = watch('connected');
    socket.closeOnPurpose();
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS * 6);
    seen.length = 0;

    socket.reopen();
    await vi.advanceTimersByTimeAsync(RECONNECTING_GRACE_MS - 1);
    socket.set('connected');
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS);

    expect(seen).toEqual([]);
  });

  test('a reopened socket that cannot connect starts a fresh reconnect and offline clock', async () => {
    const { monitor, socket } = watch('connected');
    socket.closeOnPurpose();
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS * 6);

    socket.reopen();
    await vi.advanceTimersByTimeAsync(RECONNECTING_GRACE_MS - 1);
    expect(monitor.current()).toBe('synced');
    await vi.advanceTimersByTimeAsync(1);
    expect(monitor.current()).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS - RECONNECTING_GRACE_MS);

    expect(monitor.current()).toBe('offline');
  });

  test('a session parked with its socket kept open follows the browser coming back online', () => {
    const { monitor, network, socket } = watch('connected');
    socket.keepOpenWhileClosedOnPurpose(true);
    network.set(false);
    expect(monitor.current()).toBe('offline');

    network.set(true);

    expect(monitor.current()).toBe('synced');
  });

  test('a session parked with its socket kept open still reports a slow answer', async () => {
    const { monitor, socket } = watch('connected');
    socket.keepOpenWhileClosedOnPurpose(true);
    socket.set('connected');
    monitor.awaitAnswer('page');

    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);

    expect(monitor.snapshot()).toEqual({ kind: 'slow', on: 'page' });
  });

  test('the browser going offline still shows offline while the socket is closed on purpose', () => {
    const { monitor, network, socket } = watch('connected');
    socket.closeOnPurpose();

    network.set(false);

    expect(monitor.current()).toBe('offline');
  });
});

describe('the browser network', () => {
  test('the browser going offline shows offline at once and stays until the cloud answers', async () => {
    const { monitor, network, socket, seen } = watch('connected');
    seen.length = 0;
    network.set(false);
    expect(seen).toEqual(['offline']);
    socket.set('disconnected');
    network.set(true);
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS);
    expect(monitor.current()).toBe('offline');

    socket.set('connected');

    expect(seen).toEqual(['offline', 'synced']);
  });

  test.each(['connecting', 'reconnecting'] as const)(
    'the browser going offline while %s is offline at once',
    async (from) => {
      const { monitor, network, socket } = watch();
      if (from === 'reconnecting') {
        socket.set('connected');
        socket.set('disconnected');
        await vi.advanceTimersByTimeAsync(RECONNECTING_GRACE_MS);
      }
      expect(monitor.current()).toBe(from);

      network.set(false);

      expect(monitor.current()).toBe('offline');
    },
  );

  test('a page with no brain open follows the browser alone', () => {
    const network = fakeBrowserNetwork();
    const monitor = createCloudConnectionMonitor(network);
    onTestFinished(monitor.dispose);
    network.set(false);
    expect(monitor.current()).toBe('offline');

    network.set(true);

    expect(monitor.current()).toBe('synced');
  });

  test('a browser that reads offline while its server answers counts as online', () => {
    noteServerLost();
    vi.stubGlobal('navigator', { onLine: false });
    onTestFinished(() => {
      vi.unstubAllGlobals();
      noteServerLost();
    });
    const monitor = createCloudConnectionMonitor({
      isOnline: () => !offlineWithoutServer(),
      subscribe: subscribeOfflineWithoutServer,
    });
    onTestFinished(monitor.dispose);
    monitor.bindSocket(fakeCloudSocket('connected'), () => false);
    expect(monitor.current()).toBe('offline');

    noteServerAnswered(beginServerExchange());

    expect(monitor.current()).toBe('synced');
  });
});

describe('a slow answer', () => {
  test('a page that has not answered within the grace is slow, then synced once it answers', async () => {
    const { monitor, socket, seen } = watch('connected');
    seen.length = 0;
    const answered = monitor.awaitAnswer('page');
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS - 1);
    expect(monitor.current()).toBe('synced');
    await vi.advanceTimersByTimeAsync(1);
    expect(monitor.current()).toBe('slow');

    answered();

    expect(seen).toEqual(['slow', 'synced']);
    expect(socket.status).toBe('connected');
  });

  test('an answer inside the grace never shows slow', async () => {
    const { monitor, seen } = watch('connected');
    seen.length = 0;
    const answered = monitor.awaitAnswer('page');
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS - 1);
    answered();
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);

    expect(seen).toEqual([]);
  });

  test('slow waits for every outstanding answer, naming the one still overdue', async () => {
    const { monitor } = watch('connected');
    const listing = monitor.awaitAnswer('listing');
    await vi.advanceTimersByTimeAsync(1_000);
    const page = monitor.awaitAnswer('page');
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);
    expect(monitor.snapshot()).toEqual({ kind: 'slow', on: 'listing' });

    listing();
    expect(monitor.snapshot()).toEqual({ kind: 'slow', on: 'page' });
    page();

    expect(monitor.current()).toBe('synced');
  });

  test('a slow answer that arrives while another is still inside the grace leaves slow', async () => {
    const { monitor } = watch('connected');
    const listing = monitor.awaitAnswer('listing');
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);
    const page = monitor.awaitAnswer('page');
    expect(monitor.snapshot()).toEqual({ kind: 'slow', on: 'listing' });

    listing();
    expect(monitor.current()).toBe('synced');
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);

    expect(monitor.snapshot()).toEqual({ kind: 'slow', on: 'page' });
    page();
  });

  test('a brain whose socket connects stays connecting until its open page answers', async () => {
    const { monitor, socket, seen } = watch();
    const pageAnswered = monitor.awaitAnswer('page');
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS * 2);
    expect(monitor.current()).toBe('connecting');

    socket.set('connected');
    expect(monitor.current()).toBe('connecting');
    pageAnswered();

    expect(seen).toEqual(['connecting', 'synced']);
  });

  test('a socket that connects but whose page does not answer within the grace is slow', async () => {
    const { monitor, socket } = watch();
    monitor.awaitAnswer('page');
    socket.set('connected');
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS - 1);
    expect(monitor.current()).toBe('connecting');

    await vi.advanceTimersByTimeAsync(1);

    expect(monitor.current()).toBe('slow');
  });

  test('after a drop the grace restarts when the socket reconnects', async () => {
    const { monitor, socket } = watch('connected');
    const pageAnswered = monitor.awaitAnswer('page');
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(RECONNECTING_GRACE_MS);
    expect(monitor.current()).toBe('reconnecting');

    socket.set('connected');
    expect(monitor.current()).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);
    expect(monitor.current()).toBe('slow');
    pageAnswered();

    expect(monitor.current()).toBe('synced');
  });

  test('an offline brain whose socket comes back is reconnecting until its page answers', async () => {
    const { monitor, socket } = watch('connected');
    const pageAnswered = monitor.awaitAnswer('page');
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS);
    expect(monitor.current()).toBe('offline');

    socket.set('connected');
    expect(monitor.current()).toBe('reconnecting');
    pageAnswered();

    expect(monitor.current()).toBe('synced');
  });

  test('an offline brain whose socket comes back but whose page stays silent is slow after the grace', async () => {
    const { monitor, socket } = watch('connected');
    monitor.awaitAnswer('page');
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS);
    socket.set('connected');

    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);

    expect(monitor.current()).toBe('slow');
  });

  test('a slow connection reports which answer it waits on', async () => {
    const network = fakeBrowserNetwork();
    const monitor = createCloudConnectionMonitor(network);
    onTestFinished(monitor.dispose);
    const socket = fakeCloudSocket('connected');
    monitor.bindSocket(socket, socket.closedOnPurpose);
    monitor.awaitAnswer('listing');
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);

    expect(monitor.snapshot()).toEqual({ kind: 'slow', on: 'listing' });
  });

  test('a slow connection that drops goes reconnecting, then offline', async () => {
    const { monitor, socket } = watch('connected');
    monitor.awaitAnswer('page');
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);
    expect(monitor.current()).toBe('slow');

    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(RECONNECTING_GRACE_MS);
    expect(monitor.current()).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS);

    expect(monitor.current()).toBe('offline');
  });

  test('ending a wait twice is harmless', async () => {
    const { monitor } = watch('connected');
    const answered = monitor.awaitAnswer('page');
    const other = monitor.awaitAnswer('page');
    answered();
    answered();
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);

    expect(monitor.current()).toBe('slow');
    other();
  });
});

test('disposing cancels pending changes', async () => {
  const { monitor, socket, seen } = watch('connected');
  seen.length = 0;
  socket.set('disconnected');
  monitor.dispose();
  await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS);

  expect(seen).toEqual([]);
});
