import { afterEach, expect, test, vi } from 'vitest';
import {
  bindSystemChannel,
  captureLiveMark,
  type SystemChannelBinding,
  subscribeSystemChannel,
  systemChannelState,
} from './system-channel-liveness';

let binding: SystemChannelBinding | null = null;

afterEach(() => {
  binding?.release();
  binding = null;
});

test('a disconnect the provider never follows with a close still reads down until the channel syncs again', () => {
  const socket = { synced: true };
  binding = bindSystemChannel(() => socket.synced);
  binding.live();
  const heard = vi.fn();
  const stop = subscribeSystemChannel(heard);

  binding.lost();

  expect(socket.synced).toBe(true);
  expect(systemChannelState()).toBe('down');
  expect(captureLiveMark()).toBeNull();
  expect(heard).toHaveBeenCalledTimes(1);

  binding.live();

  expect(systemChannelState()).toBe('live');
  expect(captureLiveMark()).not.toBeNull();
  stop();
});

test('a loss reported by a binding that was replaced changes nothing', () => {
  const old = bindSystemChannel(() => true);
  binding = bindSystemChannel(() => true);
  binding.live();

  old.lost();

  expect(systemChannelState()).toBe('live');
});
