import { expect, test, vi } from 'vitest';
import { createHostCount } from './host-count';

test('a key stays hosted until every host of it is released', () => {
  const hosts = createHostCount<string>();
  const first = hosts.host('brain-a');
  const second = hosts.host('brain-a');

  first();
  expect(hosts.hosted('brain-a')).toBe(true);
  second();
  expect(hosts.hosted('brain-a')).toBe(false);
});

test('releasing a host twice counts once, and other keys are unaffected', () => {
  const hosts = createHostCount<string>();
  const brainA = hosts.host('brain-a');
  hosts.host('brain-b');
  const kept = hosts.host('brain-a');

  brainA();
  brainA();

  expect(hosts.hosted('brain-a')).toBe(true);
  expect(hosts.hosted('brain-b')).toBe(true);
  kept();
  expect(hosts.hosted('brain-a')).toBe(false);
});

test('subscribers hear every host and release until they unsubscribe', () => {
  const hosts = createHostCount<null>();
  const listener = vi.fn();
  const unsubscribe = hosts.subscribe(listener);

  const release = hosts.host(null);
  release();
  release();
  unsubscribe();
  hosts.host(null);

  expect(listener).toHaveBeenCalledTimes(2);
});
