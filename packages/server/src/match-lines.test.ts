import { expect, test } from 'vitest';
import { findMatches, MATCH_LINES_LIMIT, matchLines } from './match-lines.ts';

test('each match is numbered by the line it starts on, and two matches on one line repeat it', () => {
  const source = 'alpha one\nbeta\nalpha two alpha\n';
  const matches = findMatches(source, 'alpha');
  expect(matches.count).toBe(3);
  expect(matchLines(source, matches.offsets)).toEqual([1, 3, 3]);
});

test('matching starts at the given offset and does not overlap', () => {
  expect(findMatches('aaaa', 'aa')).toEqual({ count: 2, offsets: [0, 2] });
  expect(findMatches('x\nalpha\nalpha', 'alpha', { from: 3 })).toEqual({ count: 1, offsets: [8] });
});

test('an empty find matches nothing', () => {
  expect(findMatches('some text', '')).toEqual({ count: 0, offsets: [] });
});

test('a find matching on every line of a large page counts every match and numbers only the first ones', () => {
  const source = 'a\n'.repeat(64 * 1024);
  const matches = findMatches(source, 'a');
  expect(matches.count).toBe(64 * 1024);
  expect(matches.offsets).toHaveLength(MATCH_LINES_LIMIT);
  const lines = matchLines(source, matches.offsets);
  expect(lines).toHaveLength(MATCH_LINES_LIMIT);
  expect(lines.at(-1)).toBe(MATCH_LINES_LIMIT);
});

test('a later occurrence past the numbered matches keeps its offset', () => {
  const source = 'a\n'.repeat(MATCH_LINES_LIMIT * 2);
  const occurrence = MATCH_LINES_LIMIT + 50;
  const matches = findMatches(source, 'a', { occurrence });
  expect(matches.count).toBe(MATCH_LINES_LIMIT * 2);
  expect(matches.offsets[occurrence - 1]).toBe((occurrence - 1) * 2);
});
