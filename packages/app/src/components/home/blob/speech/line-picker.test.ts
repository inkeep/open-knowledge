import { describe, expect, test } from 'vitest';
import { createLinePicker } from './line-picker';

const HOP = ['a', 'b', 'c', 'd'];
const HOME = ['bye'];
const RULES = { cooldownMs: 1000, urgent: new Set(['home']) };

describe('the blob line picker', () => {
  test('uses every line once before any line comes back', () => {
    const pick = createLinePicker({ ...RULES, cooldownMs: 0 });
    const first = [0, 1, 2, 3].map((now) => pick('hop', HOP, now));
    expect(new Set(first)).toEqual(new Set(HOP));
    expect(HOP).toContain(pick('hop', HOP, 4));
  });

  test('stays quiet during the cooldown unless the line is urgent', () => {
    const pick = createLinePicker(RULES);
    expect(pick('hop', HOP, 0)).not.toBeNull();
    expect(pick('hop', HOP, 500)).toBeNull();
    expect(pick('home', HOME, 600)).toBe('bye');
    expect(pick('hop', HOP, 1500)).toBeNull();
    expect(pick('hop', HOP, 1700)).not.toBeNull();
  });

  test('skips a line when the dice say no, without using up the cooldown', () => {
    const pick = createLinePicker(RULES, () => 0.9);
    expect(pick('hop', HOP, 0, 0.5)).toBeNull();
    expect(pick('hop', HOP, 1, 1)).not.toBeNull();
  });
});
