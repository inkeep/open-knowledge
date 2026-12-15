import { describe, expect, test } from 'vitest';
import { commentThreadLinkHash } from './thread-link.ts';

describe('comment thread links', () => {
  test('a thread link names only the thread, under the content root', () => {
    expect(commentThreadLinkHash('3f0c2a54-9d1e-4c6b-8a77-2f5d1e0b9c41')).toBe(
      '#/?thread=3f0c2a54-9d1e-4c6b-8a77-2f5d1e0b9c41',
    );
  });

  test('a thread id that would break the query is percent-encoded', () => {
    expect(commentThreadLinkHash('a&thread=b #c/d')).toBe('#/?thread=a%26thread%3Db%20%23c%2Fd');
  });

  test('a lone surrogate in a thread id becomes a replacement character instead of failing', () => {
    expect(commentThreadLinkHash('t\uD800')).toBe('#/?thread=t%EF%BF%BD');
  });
});
