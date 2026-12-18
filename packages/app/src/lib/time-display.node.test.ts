import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  absoluteTime,
  formatDuration,
  formatSpanDuration,
  timeAgo,
  timeBefore,
} from './time-display';

const NOW = new Date(2026, 11, 6, 12, 0, 0).getTime();
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const localNoon = (year: number, monthIndex: number, day: number) =>
  new Date(year, monthIndex, day, 12, 0, 0).toISOString();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('timeAgo', () => {
  test('speaks the elapsed time in the locale’s words', () => {
    expect(timeAgo(ago(5 * MINUTE), 'en', NOW)).toBe('5 minutes ago');
    expect(timeAgo(ago(2 * HOUR), 'en', NOW)).toBe('2 hours ago');
    expect(timeAgo(ago(3 * DAY), 'en', NOW)).toBe('3 days ago');
    expect(timeAgo(ago(20_000), 'en', NOW)).toBe('now');
  });

  test('follows the locale it is given, not the runtime default', () => {
    expect(timeAgo(ago(5 * MINUTE), 'es', NOW)).toBe('hace 5 minutos');
    expect(timeAgo(ago(3 * DAY), 'es', NOW)).toBe('hace 3 días');
    expect(timeAgo(ago(5 * MINUTE), 'ja', NOW)).toBe('5 分前');
    expect(timeAgo(ago(5 * MINUTE), 'fr', NOW)).toBe('il y a 5 minutes');
  });

  test('treats a time after the clock reading as now, not as a future time', () => {
    expect(timeAgo(new Date(NOW + 90_000).toISOString(), 'en', NOW)).toBe('now');
  });

  test('gives no words for a missing or unreadable time', () => {
    for (const at of [null, undefined, '', 'not a time', '2026-12-06'])
      expect(timeAgo(at, 'en', NOW)).toBeNull();
    expect(timeAgo('1970-01-01T00:00:00Z', 'en', NOW)).toBeNull();
  });
});

describe('timeAgo units', () => {
  test.each([
    [0, 'now'],
    [MINUTE - 1, 'now'],
    [MINUTE, '1 minute ago'],
    [59 * MINUTE, '59 minutes ago'],
    [59.6 * MINUTE, '59 minutes ago'],
    [90 * MINUTE, '1 hour ago'],
    [23 * HOUR, '23 hours ago'],
    [23.6 * HOUR, '23 hours ago'],
    [36 * HOUR, 'yesterday'],
    [360 * DAY, '12 months ago'],
    [364 * DAY, '12 months ago'],
    [365 * DAY, 'last year'],
  ])('%d ms of quiet reads as %s', (elapsed, expected) => {
    expect(timeAgo(ago(elapsed), 'en', NOW)).toBe(expected);
  });

  test('a timestamp later than now reads as now', () => {
    expect(timeAgo(new Date(NOW + MINUTE).toISOString(), 'en', NOW)).toBe('now');
  });
});

describe('timeBefore', () => {
  test('speaks recent times in words and older ones as a date', () => {
    expect(timeBefore(ago(4 * HOUR), 'en', NOW, { within: DAY })).toBe('4 hours ago');
    expect(timeBefore(ago(10 * DAY), 'en', NOW, { within: DAY })).toBe('Nov 26');
    expect(timeBefore(localNoon(2025, 11, 1), 'en', NOW, { within: DAY })).toBe('Dec 1, 2025');
  });

  test('carries the requested absolute preset once the time is older', () => {
    expect(
      timeBefore(ago(10 * DAY), 'en', NOW, { within: DAY, absolute: 'shortDateTime' }),
    ).toMatch(/^Nov 26, /);
    expect(timeBefore(ago(10 * DAY), 'es', NOW, { within: DAY })).toBe('26 nov');
  });
});

describe('absoluteTime', () => {
  test('formats in the locale and preset it is given', () => {
    const at = localNoon(2026, 10, 27);
    expect(absoluteTime(at, 'en', 'shortDateTime', NOW)).toMatch(/^Nov 27, \d{1,2}:\d{2}\s?[AP]M$/);
    expect(absoluteTime(at, 'es', 'shortDateTime', NOW)).toMatch(/^27 nov, \d{1,2}:\d{2}$/);
    expect(absoluteTime(at, 'en', 'date', NOW)).toBe('Nov 27');
    expect(absoluteTime(localNoon(2025, 11, 1), 'en', 'date', NOW)).toBe('Dec 1, 2025');
    expect(absoluteTime(at, 'en', 'time', NOW)).toMatch(/^\d{1,2}:\d{2}\s?[AP]M$/);
    expect(absoluteTime(localNoon(2026, 11, 4), 'en', 'longDate', NOW)).toMatch(
      /^December 4, 2026$/,
    );
  });

  test('keeps the year when no clock reading is given', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      expect(absoluteTime(localNoon(2026, 10, 27), 'en', 'date')).toBe('Nov 27, 2026');
    } finally {
      clock.mockRestore();
    }
  });

  test('gives no text for a missing or unreadable time', () => {
    for (const at of [null, undefined, '', 'not a time'])
      expect(absoluteTime(at, 'en', 'date', NOW)).toBeNull();
    expect(absoluteTime('1970-01-01T00:00:00Z', 'en', 'date', NOW)).toBeNull();
  });
});

describe('formatDuration', () => {
  test.each([
    [0, '0s'],
    [45_000, '45s'],
    [59_999, '59s'],
    [180_000, '3m 0s'],
    [192_000, '3m 12s'],
    [3_605_000, '1h 0m 5s'],
    [3_725_000, '1h 2m 5s'],
    [-5_000, '0s'],
  ])('%d ms reads as %s', (ms, expected) => {
    expect(formatDuration(ms, 'en')).toBe(expected);
  });

  test('follows the locale it is given, not the runtime default', () => {
    expect(formatDuration(192_000, 'es')).toBe('3min 12s');
    expect(formatDuration(192_000, 'ko')).toBe('3분 12초');
  });

  test('reads the same where Intl.DurationFormat is missing', () => {
    onTestFinished(() => vi.unstubAllGlobals());
    vi.stubGlobal('Intl', Object.create(Intl, { DurationFormat: { value: undefined } }));

    expect(formatDuration(45_000, 'en')).toBe('45s');
    expect(formatDuration(192_000, 'en')).toBe('3m 12s');
    expect(formatDuration(3_605_000, 'en')).toBe('1h 0m 5s');
    expect(formatDuration(192_000, 'es')).toBe('3min 12s');
    expect(formatDuration(192_000, 'ko')).toBe('3분 12초');
  });
});

describe('formatSpanDuration', () => {
  test.each([
    [0, '0ms'],
    [340, '340ms'],
    [999, '999ms'],
    [1000, '1s'],
    [28_400, '28s'],
    [192_000, '3m 12s'],
  ])('%d ms reads as %s', (ms, expected) => {
    expect(formatSpanDuration(ms, 'en')).toBe(expected);
  });

  test('follows the locale it is given, not the runtime default', () => {
    expect(formatSpanDuration(340, 'ru')).toBe('340 мс');
    expect(formatSpanDuration(28_000, 'ko')).toBe('28초');
  });
});
