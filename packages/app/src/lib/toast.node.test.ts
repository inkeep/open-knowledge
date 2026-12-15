import { expect, test } from 'vitest';
import { toast } from './toast';

test('a timed notice requires a positive finite duration', () => {
  for (const ms of [0, -1, Infinity, -Infinity, NaN]) {
    expect(() => toast.show({ title: 'Saved', lifetime: { kind: 'timed', ms } })).toThrow(
      RangeError,
    );
  }
});
