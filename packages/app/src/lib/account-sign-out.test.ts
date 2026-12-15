import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { isolateBroadcastChannels } from '@/test-utils/broadcast-channels.test-helper';
import { broadcastAccountSignOut, subscribeAccountSignOut } from './account-sign-out';

const cleanup: Array<() => void> = [];

beforeEach(isolateBroadcastChannels);

afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
  vi.unstubAllGlobals();
});

test('delivers sign-out to every active subscriber through the real broadcast channel', async () => {
  const first = vi.fn();
  const second = vi.fn();
  cleanup.push(subscribeAccountSignOut(first), subscribeAccountSignOut(second));
  broadcastAccountSignOut();
  await expect.poll(() => [first.mock.calls.length, second.mock.calls.length]).toEqual([1, 1]);
  expect(first).toHaveBeenCalledWith(expect.any(Function));
});

test('a closed subscription cannot end a later signed-in session', async () => {
  const ended = vi.fn();
  const stop = subscribeAccountSignOut(ended);
  cleanup.push(stop);
  broadcastAccountSignOut();
  stop();
  const active = vi.fn();
  cleanup.push(subscribeAccountSignOut(active));
  broadcastAccountSignOut();
  await expect.poll(() => active.mock.calls.length).toBe(1);
  expect(ended).not.toHaveBeenCalled();
});

test('does not replay an earlier sign-out to a newly opened session', async () => {
  broadcastAccountSignOut();
  const openedLater = vi.fn();
  cleanup.push(subscribeAccountSignOut(openedLater));
  broadcastAccountSignOut();
  await expect.poll(() => openedLater.mock.calls.length).toBe(1);
});
