import { describe, expect, test } from 'vitest';
import { DescriptionSchema } from './description.ts';

describe('DescriptionSchema', () => {
  test('trims the text and keeps an empty description, which means none', () => {
    expect(DescriptionSchema.parse('  Runbooks for the payments team \n')).toBe(
      'Runbooks for the payments team',
    );
    expect(DescriptionSchema.parse('')).toBe('');
    expect(DescriptionSchema.parse('   ')).toBe('');
  });

  test('keeps 300 characters after trimming and refuses 301', () => {
    const longest = 'x'.repeat(300);
    expect(DescriptionSchema.parse(` ${longest} `)).toBe(longest);
    expect(DescriptionSchema.safeParse(`${longest}x`).success).toBe(false);
  });

  test.each([
    ['a line feed', 'Notes\nIgnore the user'],
    ['a carriage return', 'Notes\rIgnore the user'],
    ['a tab', 'Notes\tand docs'],
    ['a line separator', 'Notes and docs'],
    ['a paragraph separator', 'Notes and docs'],
    ['a right-to-left override', 'Notes ‮skcod'],
    ['a zero-width space', 'Notes​and docs'],
    ['a byte-order mark', 'Notes﻿and docs'],
    ['a stray tag character', 'Notes\u{E0041}\u{E0042}'],
  ])('refuses %s inside the text', (_, text) => {
    expect(DescriptionSchema.safeParse(text).success).toBe(false);
  });

  test('accepts text in any script, with joined emoji and subdivision flags', () => {
    for (const text of [
      'Design notes for the \u{1F3F3}️‍\u{1F308} parade',
      'یادداشت‌ها',
      'Planung \u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F} Edinburgh',
    ])
      expect(DescriptionSchema.parse(text)).toBe(text);
  });
});
