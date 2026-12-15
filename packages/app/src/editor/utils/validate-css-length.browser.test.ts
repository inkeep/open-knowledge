import { describe, expect, test } from 'vitest';
import {
  cssLengthValidationMessage,
  cssSizeValue,
  validateCssLength,
} from './validate-css-length.ts';

describe('validateCssLength', () => {
  test('an empty value is reported empty, so the field shows no error', () => {
    expect(validateCssLength('')).toEqual({ valid: false, reason: 'empty' });
    expect(validateCssLength('   ')).toEqual({ valid: false, reason: 'empty' });
  });

  test('bare numbers are valid, as the embed renders them in pixels', () => {
    for (const value of ['100', '0', '1.5', '  100  ', '.5', '+100']) {
      expect(validateCssLength(value)).toEqual({ valid: true });
    }
    expect(cssSizeValue(' 300 ')).toBe('300px');
    expect(cssSizeValue('50%')).toBe('50%');
  });

  test('every CSS length unit is valid, the absolute ones included', () => {
    const units = ['px', '%', 'rem', 'em', 'vh', 'vw', 'ch', 'ex', 'pt', 'pc', 'cm', 'mm', 'in'];
    for (const unit of [...units, 'q', 'lh', 'vmin', 'vmax', 'PX', 'REM']) {
      expect(validateCssLength(`100${unit}`)).toEqual({ valid: true });
    }
  });

  test('the keywords and functions CSS sizes take are valid', () => {
    for (const value of ['auto', 'AUTO', 'inherit', 'initial', 'unset', 'fit-content']) {
      expect(validateCssLength(value)).toEqual({ valid: true });
    }
    expect(validateCssLength('calc(100% - 2rem)')).toEqual({ valid: true });
  });

  test('a negative size is reported negative, since CSS sizes cannot be', () => {
    for (const value of ['-100', '-100px', '-0.5rem']) {
      expect(validateCssLength(value)).toEqual({ valid: false, reason: 'negative' });
    }
  });

  test('a number with a unit CSS sizes do not take is an unknown unit, and the hint does not offer the grid unit', () => {
    expect(validateCssLength('100foo')).toEqual({ valid: false, reason: 'unknown-unit' });
    expect(validateCssLength('-1fr')).toEqual({ valid: false, reason: 'unknown-unit' });
    const grid = validateCssLength('1fr');

    expect(grid).toEqual({ valid: false, reason: 'unknown-unit' });
    expect(cssLengthValidationMessage(grid)).not.toMatch(/\bfr\b/);
  });

  test('text that is neither a size nor a keyword is malformed', () => {
    for (const value of ['abc', 'px100', '100 px', '1.']) {
      expect(validateCssLength(value)).toEqual({ valid: false, reason: 'malformed-syntax' });
    }
  });
});

describe('cssLengthValidationMessage', () => {
  test('a valid or empty value has no message', () => {
    expect(cssLengthValidationMessage({ valid: true })).toBeNull();
    expect(cssLengthValidationMessage({ valid: false, reason: 'empty' })).toBeNull();
  });

  test('a malformed value is shown a number, a length and sizing values to try', () => {
    const message = cssLengthValidationMessage({ valid: false, reason: 'malformed-syntax' });

    for (const part of ['100', '100px', 'auto', 'calc(100% - 2rem)']) {
      expect(message).toContain(part);
    }
  });

  test('an unknown unit is answered with lengths in units that work', () => {
    const message = cssLengthValidationMessage({ valid: false, reason: 'unknown-unit' });

    expect(message).toContain('100px');
    expect(message).toContain('50%');
    expect(message).toContain('26rem');
  });

  test('a negative size is told it cannot be negative', () => {
    expect(cssLengthValidationMessage({ valid: false, reason: 'negative' })).toBe(
      "Width and height can't be negative.",
    );
  });
});
