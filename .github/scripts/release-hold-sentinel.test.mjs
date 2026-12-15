import { lstatSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { RELEASE_HOLD_SENTINEL } from './release-hold.mjs';

const sentinel = new URL(`../../${RELEASE_HOLD_SENTINEL}`, import.meta.url);

describe('release hold sentinel', () => {
  test('the tree carries the sentinel that holds stable publication while the converged host soaks', () => {
    expect(lstatSync(sentinel).isFile()).toBe(true);
  });
});
