import { describe, expect, test } from 'vitest';
import { decideCustomName } from './account-name';

describe('decideCustomName', () => {
  const longEmail = `${'a'.repeat(60)}@${'b'.repeat(60)}.example.com`;

  test('clears the custom name when the sign-in name is written back, even one too long to be a custom name', () => {
    expect(decideCustomName(longEmail, longEmail)).toEqual({ kind: 'set', customName: null });
    expect(decideCustomName(` ${longEmail} `, longEmail)).toEqual({
      kind: 'set',
      customName: null,
    });
  });

  test('still refuses that same text as a custom name for another account', () => {
    expect(decideCustomName(longEmail, 'Sam Rivera')).toEqual({ kind: 'too_long' });
    expect(decideCustomName('Line\nBreak', 'Sam Rivera')).toEqual({ kind: 'invalid' });
  });

  test('clears on null or blank and keeps a valid name', () => {
    expect(decideCustomName(null, 'Sam Rivera')).toEqual({ kind: 'set', customName: null });
    expect(decideCustomName('   ', 'Sam Rivera')).toEqual({ kind: 'set', customName: null });
    expect(decideCustomName(' Sammy ', 'Sam Rivera')).toEqual({ kind: 'set', customName: 'Sammy' });
  });

  test('keeps a name of exactly 120 characters and refuses one of 121', () => {
    const longest = 'x'.repeat(120);
    expect(decideCustomName(` ${longest} `, 'Sam Rivera')).toEqual({
      kind: 'set',
      customName: longest,
    });
    expect(decideCustomName(`${longest}x`, 'Sam Rivera')).toEqual({ kind: 'too_long' });
  });
});
