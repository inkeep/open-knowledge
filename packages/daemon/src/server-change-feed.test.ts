import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import {
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { createDaemonLiveness } from './collaboration-liveness.ts';
import { recordingCloudTransport } from './recording-cloud-transport.test-helper.ts';
import { openServerChangeFeed } from './server-change-feed.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

afterEach(() => {
  vi.restoreAllMocks();
});

test('the cloud change feed whose socket drops waits out the reconnect spread', async () => {
  const { transport, opened } = recordingCloudTransport(server.baseUrl);
  const reasons: string[] = [];
  const liveness = createDaemonLiveness();
  const feed = openServerChangeFeed({
    liveness,
    serverUrl: server.baseUrl,
    transport,
    onChange: (reason) => reasons.push(reason),
  });
  try {
    await pollUntil(() => reasons.includes('subscribed'), 10_000, 20);
    vi.spyOn(Math, 'random').mockReturnValue(0.1);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const before = opened.length;
    const droppedAt = Date.now();
    const socket = opened.at(-1)?.socket;
    if (socket === undefined) throw new Error('No connected socket');
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    socket.terminate();
    await closed;

    await vi.advanceTimersByTimeAsync(1_799);
    expect(opened).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(opened).toHaveLength(before + 1);
    expect((opened[before]?.at ?? 0) - droppedAt).toBe(1_800);
  } finally {
    feed.stop();
    vi.useRealTimers();
  }
});

test('the cloud change feed reports it is no longer live when the socket drops and live again once it resubscribes', async () => {
  const { transport, opened } = recordingCloudTransport(server.baseUrl);
  const liveChanges: boolean[] = [];
  const feed = openServerChangeFeed({
    liveness: createDaemonLiveness(),
    serverUrl: server.baseUrl,
    transport,
    onChange: () => {},
    onLiveChange: (live) => liveChanges.push(live),
  });
  try {
    expect(feed.live).toBe(false);
    await pollUntil(() => liveChanges.length === 1, 10_000, 20);
    expect(liveChanges).toEqual([true]);
    expect(feed.live).toBe(true);

    const socket = opened.at(-1)?.socket;
    if (socket === undefined) throw new Error('No connected socket');
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    socket.terminate();
    await closed;
    await pollUntil(() => liveChanges.length === 2, 5_000, 20);
    expect(liveChanges).toEqual([true, false]);
    expect(feed.live).toBe(false);

    await pollUntil(() => liveChanges.length === 3, 15_000, 20);
    expect(liveChanges).toEqual([true, false, true]);
    expect(feed.live).toBe(true);
    expect(opened.length).toBeGreaterThan(1);
  } finally {
    feed.stop();
  }
  expect(feed.live).toBe(false);
  expect(liveChanges).toEqual([true, false, true]);
}, 30_000);
