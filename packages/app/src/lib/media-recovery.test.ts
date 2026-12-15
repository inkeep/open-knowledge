import { describe, expect, test } from 'vitest';
import { classifyMediaSignal, isTimeBuffered, type MediaSignalInput } from './media-recovery';

const YOUNG = 44 * 60_000 - 1;
const OLD = 44 * 60_000;

const settled = { seeking: false, readyState: 4, currentTimeBuffered: false };

describe('classifyMediaSignal', () => {
  test.each<[string, MediaSignalInput, string]>([
    ['young error', { ...settled, signal: 'error', sourceAgeMs: YOUNG }, 'give-up'],
    ['old error', { ...settled, signal: 'error', sourceAgeMs: OLD }, 'reload'],
    [
      'old error while seeking',
      { ...settled, signal: 'error', sourceAgeMs: OLD, seeking: true },
      'reload',
    ],
    ['young stalled', { ...settled, signal: 'stalled', sourceAgeMs: YOUNG }, 'ignore'],
    ['old stalled', { ...settled, signal: 'stalled', sourceAgeMs: OLD }, 'reload'],
    [
      'old stalled during a seek with decoded data',
      { ...settled, signal: 'stalled', sourceAgeMs: OLD, seeking: true, readyState: 2 },
      'ignore',
    ],
    [
      'old stalled during a seek with metadata only',
      { ...settled, signal: 'stalled', sourceAgeMs: OLD, seeking: true, readyState: 1 },
      'reload',
    ],
    [
      'young seeked outside buffered',
      { ...settled, signal: 'seeked', sourceAgeMs: YOUNG },
      'ignore',
    ],
    ['old seeked outside buffered', { ...settled, signal: 'seeked', sourceAgeMs: OLD }, 'reload'],
    [
      'old seeked inside buffered',
      { ...settled, signal: 'seeked', sourceAgeMs: OLD, currentTimeBuffered: true },
      'ignore',
    ],
    [
      'young error at a buffered position',
      { ...settled, signal: 'error', sourceAgeMs: YOUNG, currentTimeBuffered: true },
      'give-up',
    ],
  ])('%s', (_name, input, verdict) => {
    expect(classifyMediaSignal(input)).toBe(verdict);
  });
});

function ranges(spans: Array<[number, number]>): TimeRanges {
  return {
    length: spans.length,
    start: (index: number) => spans[index]?.[0] ?? Number.NaN,
    end: (index: number) => spans[index]?.[1] ?? Number.NaN,
  };
}

describe('isTimeBuffered', () => {
  test.each<[Array<[number, number]>, number, boolean]>([
    [[], 0, false],
    [[[0, 10]], 10, true],
    [[[0, 10]], 10.1, false],
    [
      [
        [0, 10],
        [20, 30],
      ],
      25,
      true,
    ],
    [
      [
        [0, 10],
        [20, 30],
      ],
      15,
      false,
    ],
  ])('%j at %d is %s', (spans, time, buffered) => {
    expect(isTimeBuffered(ranges(spans), time)).toBe(buffered);
  });
});
