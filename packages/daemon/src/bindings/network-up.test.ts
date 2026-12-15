import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DaemonEvent } from '@inkeep/openknowledge-daemon';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  CLOUD_PROBE_DELAYS_MS,
  createCloudReachabilityWatch,
  NETWORK_UP_MIN_SPACING_MS,
  probeCloudOrigin,
} from './network-up.ts';

const URL_A = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const URL_B = 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222';

const LOST: DaemonEvent = { kind: 'reachability', reachable: false, detail: 'fetch failed' };
const FOUND: DaemonEvent = { kind: 'reachability', reachable: true, detail: null };
const WAITING: DaemonEvent = {
  kind: 'upload-status',
  relPath: 'notes/photo.jpg',
  status: { kind: 'waiting-for-connection' },
};

function rig() {
  const answers = new Map<string, boolean>();
  const probes: { projectUrl: string; atMs: number }[] = [];
  const announcements: number[] = [];
  const watch = createCloudReachabilityWatch({
    probe: async (brainUrl) => {
      probes.push({ projectUrl: brainUrl, atMs: Date.now() });
      return answers.get(brainUrl) ?? false;
    },
  });
  watch.onNetworkUp(() => announcements.push(Date.now()));
  return { watch, answers, probes, announcements, startMs: Date.now() };
}

describe('the cloud reachability watch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('a daemon that loses the cloud starts probing, and the first answered probe announces the network is back', async () => {
    const r = rig();

    r.watch.observe(URL_A, LOST);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    expect(r.probes).toEqual([{ projectUrl: URL_A, atMs: r.startMs + CLOUD_PROBE_DELAYS_MS[0] }]);
    expect(r.announcements).toEqual([]);

    r.answers.set(URL_A, true);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[1]);

    expect(r.announcements).toEqual([
      r.startMs + CLOUD_PROBE_DELAYS_MS[0] + CLOUD_PROBE_DELAYS_MS[1],
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.probes).toHaveLength(2);
  });

  test('unanswered probes back off to the last delay and keep trying at it', async () => {
    const r = rig();

    r.watch.observe(URL_A, LOST);
    await vi.advanceTimersByTimeAsync(60_000);

    const gaps = r.probes.map(
      (probe, index) => probe.atMs - (index === 0 ? r.startMs : (r.probes[index - 1]?.atMs ?? 0)),
    );
    const cap = CLOUD_PROBE_DELAYS_MS.at(-1) ?? 0;
    expect(gaps.slice(0, CLOUD_PROBE_DELAYS_MS.length)).toEqual([...CLOUD_PROBE_DELAYS_MS]);
    expect(new Set(gaps.slice(CLOUD_PROBE_DELAYS_MS.length))).toEqual(new Set([cap]));
    expect(cap).toBeLessThanOrEqual(10_000);
  });

  test('main can start probing a brain with no daemon running, and the first answered probe announces the network is back', async () => {
    const r = rig();

    r.watch.watch(URL_A);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    expect(r.probes).toEqual([{ projectUrl: URL_A, atMs: r.startMs + CLOUD_PROBE_DELAYS_MS[0] }]);
    expect(r.announcements).toEqual([]);

    r.answers.set(URL_A, true);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[1]);

    expect(r.announcements).toEqual([
      r.startMs + CLOUD_PROBE_DELAYS_MS[0] + CLOUD_PROBE_DELAYS_MS[1],
    ]);
  });

  test('asking to probe a brain already being probed does not start a second round', async () => {
    const r = rig();

    r.watch.observe(URL_A, LOST);
    r.watch.watch(URL_A);
    r.watch.watch(URL_A);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);

    expect(r.probes).toHaveLength(1);
  });

  test.each([
    ['a file waiting for the connection', WAITING],
    [
      'a rename made while offline',
      {
        kind: 'upload-status',
        relPath: 'b.png',
        status: { kind: 'pending-rename', from: 'a.png' },
      },
    ],
    [
      'a delete made while offline',
      { kind: 'upload-status', relPath: 'c.png', status: { kind: 'pending-delete' } },
    ],
  ] as const)('%s starts the probe too', async (_label, event) => {
    const r = rig();

    r.watch.observe(URL_A, event);
    r.watch.observe(URL_A, event);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);

    expect(r.probes).toEqual([{ projectUrl: URL_A, atMs: r.startMs + CLOUD_PROBE_DELAYS_MS[0] }]);
  });

  test.each([
    [
      'a retrying upload',
      { kind: 'upload-status', relPath: 'a.png', status: { kind: 'retrying' } },
    ],
    [
      'a settling upload',
      { kind: 'upload-status', relPath: 'a.png', status: { kind: 'settling' } },
    ],
    [
      'a paused upload',
      {
        kind: 'upload-status',
        relPath: 'a.png',
        status: { kind: 'leg-paused', cause: 'rate-limited' },
      },
    ],
    [
      'a held file',
      { kind: 'upload-status', relPath: 'a.png', status: { kind: 'held', reason: 'permission' } },
    ],
    ['a gone file', { kind: 'upload-status', relPath: 'a.png', status: { kind: 'gone' } }],
    ['a scan', { kind: 'scan', done: 1, total: 2 }],
    ['the cloud found again with nothing waiting', FOUND],
  ] as const)('%s starts nothing and announces nothing', async (_label, event) => {
    const r = rig();

    r.watch.observe(URL_A, event as DaemonEvent);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(r.probes).toEqual([]);
    expect(r.announcements).toEqual([]);
  });

  test('the daemon finding the cloud again announces it at once and stops the probe', async () => {
    const r = rig();

    r.watch.observe(URL_A, LOST);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    r.watch.observe(URL_A, FOUND);

    expect(r.announcements).toEqual([r.startMs + CLOUD_PROBE_DELAYS_MS[0]]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.probes).toHaveLength(1);
  });

  test('two brains coming back together announce the network once', async () => {
    const r = rig();
    r.answers.set(URL_A, true);
    r.answers.set(URL_B, true);

    r.watch.observe(URL_A, LOST);
    r.watch.observe(URL_B, WAITING);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    r.watch.observe(URL_B, FOUND);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(r.announcements).toHaveLength(1);
  });

  test('a second recovery inside the spacing is announced when the spacing ends, not dropped', async () => {
    const r = rig();
    r.answers.set(URL_A, true);

    r.watch.observe(URL_A, LOST);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    const firstMs = r.startMs + CLOUD_PROBE_DELAYS_MS[0];
    expect(r.announcements).toEqual([firstMs]);

    r.watch.observe(URL_A, WAITING);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    expect(r.announcements).toEqual([firstMs]);

    await vi.advanceTimersByTimeAsync(NETWORK_UP_MIN_SPACING_MS);
    expect(r.announcements).toEqual([firstMs, firstMs + NETWORK_UP_MIN_SPACING_MS]);
  });

  test('a probe still in flight when the network is announced does not start a new round of probing', async () => {
    let settleSlowProbe: (answered: boolean) => void = () => {};
    const probes: string[] = [];
    const announcements: number[] = [];
    const watch = createCloudReachabilityWatch({
      probe: (brainUrl) => {
        probes.push(brainUrl);
        const { promise, resolve } = Promise.withResolvers<boolean>();
        settleSlowProbe = resolve;
        return promise;
      },
    });
    watch.onNetworkUp(() => announcements.push(Date.now()));

    watch.observe(URL_A, LOST);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    watch.observe(URL_A, FOUND);
    settleSlowProbe(false);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(probes).toEqual([URL_A]);
    expect(announcements).toHaveLength(1);
  });

  test('a disposed watch probes nothing more and announces nothing', async () => {
    const r = rig();
    r.answers.set(URL_A, true);

    r.watch.observe(URL_A, LOST);
    r.watch.dispose();
    r.watch.observe(URL_B, LOST);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(r.probes).toEqual([]);
    expect(r.announcements).toEqual([]);
  });
});

describe('probing the cloud origin', () => {
  let server: Server | null = null;

  afterEach(async () => {
    const open = server;
    server = null;
    if (open !== null) await new Promise<void>((resolve) => open.close(() => resolve()));
  });

  async function listen(status: number): Promise<number> {
    const started = createServer((_req, res) => {
      res.writeHead(status);
      res.end();
    });
    server = started;
    await new Promise<void>((resolve) => started.listen(0, '127.0.0.1', () => resolve()));
    return (started.address() as AddressInfo).port;
  }

  test.each([200, 302, 404, 503])(
    'any answer from the host, here %i, counts as reachable',
    async (status) => {
      const port = await listen(status);

      await expect(probeCloudOrigin(fetch)(`http://127.0.0.1:${port}/projects/p1`)).resolves.toBe(
        true,
      );
    },
  );

  test('a host that refuses the connection is not reachable', async () => {
    const port = await listen(200);
    const open = server;
    server = null;
    await new Promise<void>((resolve) => open?.close(() => resolve()));

    await expect(probeCloudOrigin(fetch)(`http://127.0.0.1:${port}/projects/p1`)).resolves.toBe(
      false,
    );
  });

  test('a brain address that is not a URL is not reachable', async () => {
    await expect(probeCloudOrigin(fetch)('not a url')).resolves.toBe(false);
  });
});
