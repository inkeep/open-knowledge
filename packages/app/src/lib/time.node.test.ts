import { describe, expect, test } from 'vitest';
import { compareTimes, httpDateMs, msSince, msUntil, toDate, toIsoString } from './time';

describe('compareTimes', () => {
  test('orders times by instant when their fractional seconds differ in length', () => {
    const times = [
      '2026-12-04T19:00:44.5Z',
      '2026-12-04T19:00:44Z',
      '2026-12-04T19:00:44.123456Z',
      '2026-12-04T19:00:44.25Z',
    ];

    expect(times.toSorted(compareTimes)).toEqual([
      '2026-12-04T19:00:44Z',
      '2026-12-04T19:00:44.123456Z',
      '2026-12-04T19:00:44.25Z',
      '2026-12-04T19:00:44.5Z',
    ]);
  });

  test('orders times written with different offsets by instant', () => {
    expect(compareTimes('2026-12-04T19:30:00+02:00', '2026-12-04T18:00:00Z')).toBeLessThan(0);
    expect(compareTimes('2026-12-04T18:00:00Z', '2026-12-04T13:30:00-05:00')).toBeLessThan(0);
  });

  test('treats one instant written in different forms as equal', () => {
    expect(compareTimes('2026-12-04T19:00:44Z', '2026-12-04T19:00:44.000Z')).toBe(0);
    expect(compareTimes('2026-12-04T19:00:44.25Z', '2026-12-04T19:00:44.250000000Z')).toBe(0);
    expect(compareTimes('2026-12-04T21:00:44+02:00', '2026-12-04t19:00:44z')).toBe(0);
  });

  test('puts a missing or unreadable time before every readable one', () => {
    const times = [
      '2026-12-04T19:00:44Z',
      null,
      'not a time',
      '',
      '2026-12-04',
      '2026-12-04 19:00:44Z',
      '1970-01-01T00:00:00Z',
    ];

    expect(times.toSorted(compareTimes).slice(-2)).toEqual([
      '1970-01-01T00:00:00Z',
      '2026-12-04T19:00:44Z',
    ]);
    expect(compareTimes(null, undefined)).toBe(0);
    expect(compareTimes('not a time', null)).toBe(0);
    expect(compareTimes(undefined, '1970-01-01T00:00:00Z')).toBeLessThan(0);
  });
});

describe('toDate', () => {
  test('reads an RFC 3339 time as the instant it names', () => {
    expect(toDate('2026-12-04T19:00:44Z')?.getTime()).toBe(Date.UTC(2026, 11, 4, 19, 0, 44));
    expect(toDate('2026-12-04T21:30:00+02:30')?.toISOString()).toBe('2026-12-04T19:00:00.000Z');
    expect(toDate('2026-12-04T19:00:44.123456789Z')?.toISOString()).toBe(
      '2026-12-04T19:00:44.123Z',
    );
    expect(toDate('1970-01-01T00:00:00Z')?.getTime()).toBe(0);
  });

  test('gives no date for a missing or unreadable time', () => {
    for (const at of [null, undefined, '', 'not a time', '2026-12-04', '2026-12-04 19:00:44Z'])
      expect(toDate(at)).toBeNull();
  });
});

describe('msSince and msUntil', () => {
  const now = Date.UTC(2026, 11, 4, 19, 0, 0);

  test('measure from a time to a clock reading in milliseconds', () => {
    expect(msSince('2026-12-04T18:59:00Z', now)).toBe(60_000);
    expect(msUntil('2026-12-04T19:00:30.5Z', now)).toBe(30_500);
    expect(msSince('2026-12-04T19:00:30Z', now)).toBe(-30_000);
    expect(msUntil('2026-12-04T19:00:00.000Z', now)).toBe(0);
  });

  test('give no duration for a missing or unreadable time', () => {
    for (const at of [null, undefined, '', 'not a time', '2026-12-04']) {
      expect(msSince(at, now)).toBeNull();
      expect(msUntil(at, now)).toBeNull();
    }
  });
});

describe('httpDateMs', () => {
  test('reads a response date as the instant it names', () => {
    expect(httpDateMs('Fri, 04 Dec 2026 19:00:00 GMT')).toBe(Date.UTC(2026, 11, 4, 19, 0, 0));
  });

  test('gives no instant for a missing or unreadable response date', () => {
    for (const value of [null, undefined, '', 'not a time']) expect(httpDateMs(value)).toBeNull();
  });
});

describe('toIsoString', () => {
  test('writes a readable time as RFC 3339, from a string or an epoch reading', () => {
    expect(toIsoString('2026-12-04T19:00:44Z')).toBe('2026-12-04T19:00:44.000Z');
    expect(toIsoString('2026-12-04T21:00:44+02:00')).toBe('2026-12-04T19:00:44.000Z');
    expect(toIsoString(Date.UTC(2026, 11, 4, 19, 0, 44))).toBe('2026-12-04T19:00:44.000Z');
  });

  test('keeps the four-digit years RFC 3339 admits', () => {
    expect(toIsoString(Date.UTC(9999, 11, 31, 23, 59, 59))).toBe('9999-12-31T23:59:59.000Z');
    expect(toIsoString('0000-01-01T00:00:00Z')).toBe('0000-01-01T00:00:00.000Z');
  });

  test('gives no string for a missing, unreadable or out-of-range time', () => {
    for (const at of [null, undefined, '', 'not a time', '2026-12-04', '2026-12-04 19:00:44Z'])
      expect(toIsoString(at)).toBeNull();
    for (const at of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      8.64e15 + 1,
      -8.64e15 - 1,
      8.64e15,
      -8.64e15,
    ])
      expect(toIsoString(at)).toBeNull();
  });
});
