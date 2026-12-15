import { describe, expect, test } from 'vitest';
import { sanitizeClientName } from './agent-identity.ts';

describe('sanitizeClientName', () => {
  test('returns fallback for undefined input', () => {
    expect(sanitizeClientName(undefined, 'fallback-id')).toBe('fallback-id');
  });

  test('returns fallback for empty string', () => {
    expect(sanitizeClientName('', 'fallback-id')).toBe('fallback-id');
  });

  test('returns fallback for whitespace-only input', () => {
    expect(sanitizeClientName('   \t\n  ', 'fallback-id')).toBe('fallback-id');
  });

  test('strips ASCII control characters (0x00-0x1F, 0x7F)', () => {
    expect(sanitizeClientName('cl\x00aud\x07e\x1Fco\x7Fde', 'fb')).toBe('cl aud e co de');
  });

  test('collapses runs of whitespace to a single space', () => {
    expect(sanitizeClientName('claude    code\t\tcli', 'fb')).toBe('claude code cli');
  });

  test('truncates at 128 chars', () => {
    const long = 'a'.repeat(200);
    expect(sanitizeClientName(long, 'fb').length).toBe(128);
  });

  test('preserves ordinary printable input unchanged', () => {
    expect(sanitizeClientName('Claude v2.1.0', 'fb')).toBe('Claude v2.1.0');
  });
});
