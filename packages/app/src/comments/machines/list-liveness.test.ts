import { expect, test } from 'vitest';
import type { SystemChannelState } from '@/lib/system-channel-liveness';
import { type CommentsListLiveness, deriveCommentsListLiveness } from './list-liveness';

test.each<[SystemChannelState, boolean, CommentsListLiveness]>([
  ['live', true, 'live'],
  ['live', false, 'unconfirmed'],
  ['down', true, 'paused'],
  ['down', false, 'paused'],
  ['unbound', true, 'unconfirmed'],
  ['unbound', false, 'unconfirmed'],
])('a %s system channel with a list confirmed=%s is %s', (channel, confirmed, liveness) => {
  expect(deriveCommentsListLiveness({ channel, confirmed })).toBe(liveness);
});
