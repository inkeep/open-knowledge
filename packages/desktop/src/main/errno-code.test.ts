import { describe, expect, test } from 'vitest';
import { errnoCode } from './errno-code.ts';

describe('errnoCode', () => {
  test('reads a code when the error carries one', () => {
    expect(errnoCode(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe('ENOENT');
    expect(errnoCode({ code: 404 })).toBe('404');
    expect(errnoCode(new Error('plain'))).toBeUndefined();
    expect(errnoCode('ENOENT')).toBeUndefined();
    expect(errnoCode(null)).toBeUndefined();
  });
});
