import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { deliverServerDiagnostics } from './server-diagnostics.ts';

test('changes received during a delivery follow its completion with the latest readable choice', async () => {
  const first = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const accepted: boolean[] = [];
  let recording: boolean | undefined = false;
  const delivery = deliverServerDiagnostics({
    findServers: async () => ['brain'],
    readRecording: async () => recording,
    send: async (_lockDir, value) => {
      if (accepted.length === 0) {
        first.resolve();
        await release.promise;
      }
      accepted.push(value);
    },
    onFailure: () => expect.unreachable('the readable choice could not be delivered'),
  });
  const finished = delivery.changed();
  await first.promise;
  recording = undefined;
  void delivery.changed();
  recording = true;
  void delivery.changed();
  release.resolve();
  await finished;
  expect(accepted).toEqual([false, true]);
  recording = undefined;
  await delivery.changed();
  expect(accepted).toEqual([false, true]);
  await delivery.close();
});

test('a choice saved while servers are being found replaces the choice read before it', async () => {
  const finding = Promise.withResolvers<void>();
  const found = Promise.withResolvers<void>();
  const accepted: boolean[] = [];
  let recording = true;
  let searches = 0;
  const delivery = deliverServerDiagnostics({
    findServers: async () => {
      searches += 1;
      if (searches === 1) {
        finding.resolve();
        await found.promise;
      }
      return ['brain'];
    },
    readRecording: async () => recording,
    send: async (_lockDir, value) => {
      accepted.push(value);
    },
    onFailure: () => expect.unreachable('the readable choice could not be delivered'),
  });
  const finished = delivery.changed();
  await finding.promise;
  recording = false;
  void delivery.changed();
  found.resolve();
  await finished;
  expect(accepted).toEqual([false]);
  await delivery.close();
});

test('a failed discovery is reported once before a queued delivery succeeds', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ok-diagnostics-discovery-'));
  const firstRead = Promise.withResolvers<void>();
  const continueRead = Promise.withResolvers<void>();
  const nextSend = Promise.withResolvers<void>();
  const finishSend = Promise.withResolvers<void>();
  const failures: string[] = [];
  let missing = true;
  const delivery = deliverServerDiagnostics({
    findServers: async () => {
      if (missing) {
        missing = false;
        firstRead.resolve();
        await continueRead.promise;
        return readdir(join(directory, 'removed'));
      }
      return [directory];
    },
    readRecording: async () => true,
    send: async () => {
      nextSend.resolve();
      await finishSend.promise;
    },
    onFailure: () => failures.push('delivery failed'),
  });
  const first = delivery.changed();
  await firstRead.promise;
  const second = delivery.changed();
  const third = delivery.changed();
  continueRead.resolve();
  await nextSend.promise;
  const reportsBeforeSuccess = [...failures];
  finishSend.resolve();
  try {
    await Promise.all([first, second, third]);
    expect(reportsBeforeSuccess).toEqual(['delivery failed']);
    expect(failures).toEqual(['delivery failed']);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await delivery.close();
  }
});

test('an unanswered server releases the next recording change for another server', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const asked = Promise.withResolvers<void>();
  const accepted: boolean[] = [];
  let record = true;
  const delivery = deliverServerDiagnostics({
    findServers: async () => (record ? ['frozen'] : ['healthy']),
    readRecording: async () => record,
    send: async (server, value, signal) => {
      if (server === 'healthy') {
        accepted.push(value);
        return;
      }
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
        asked.resolve();
      });
    },
    onFailure: () => expect.unreachable('the delivery pass failed'),
  });
  try {
    const finished = delivery.changed();
    await asked.promise;
    record = false;
    void delivery.changed();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(accepted).toEqual([false]);
    await finished;
  } finally {
    await delivery.close();
  }
});
