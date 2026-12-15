import { describe, expect, test } from 'vitest';
import { contentHash } from './content-hash.ts';

describe('contentHash', () => {
  test('produces the canonical SHA-256 hex digest of the empty string', () => {
    expect(contentHash('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });

  test('yields distinct digests for distinct input', () => {
    expect(contentHash('a')).not.toBe(contentHash('b'));
  });
});
