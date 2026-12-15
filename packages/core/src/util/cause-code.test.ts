import { describe, expect, test } from 'vitest';
import { boundedCauseCode, errnoCodeOrUnknown } from './cause-code.ts';

describe('boundedCauseCode', () => {
  test.each(['23505', '40001', '55P03', '57P01', 'P0001', 'SQLITE_BUSY', 'ENOENT'])(
    'preserves bounded database and operating-system codes %s',
    (code) => {
      expect(
        boundedCauseCode(Object.assign(new Error('sensitive database detail'), { code })),
      ).toBe(code);
    },
  );
  test.each([
    '2350',
    '235050',
    '55p03',
    '55P03 secret',
    '23505\n',
    'postgres://secret',
    'A'.repeat(33),
  ])('omits unbounded or malformed codes %j', (code) => {
    expect(boundedCauseCode({ code })).toBeUndefined();
  });
});

test('an errno code reads as itself, and any other code or none reads as unknown', () => {
  expect(errnoCodeOrUnknown(Object.assign(new Error('gone'), { code: 'ENOENT' }))).toBe('ENOENT');
  for (const cause of [
    Object.assign(new Error('exit'), { code: 1 }),
    Object.assign(new Error('prose'), { code: 'file is gone; path=/Users/someone/taxes.pdf' }),
    new Error('no code'),
    'ENOENT',
    undefined,
  ])
    expect(errnoCodeOrUnknown(cause)).toBe('unknown');
});
