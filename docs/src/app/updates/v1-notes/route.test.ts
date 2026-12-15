import { describe, expect, test } from 'vitest';
import { GET, V1_NOTES_TARGET } from './route';

const V0_OPENS_V1_NOTES =
  'STOP: the v1 upgrade notice in installed v0 desktop builds opens https://openknowledge.ai/updates/v1-notes for the release notes, so this route must keep redirecting to a page until the v0 line is retired';

describe('GET /updates/v1-notes', () => {
  test('redirects 302 to the release notes destination with a 5-minute cache header', () => {
    const response = GET();
    expect(response.status, V0_OPENS_V1_NOTES).toBe(302);
    expect(response.headers.get('location')).toBe(V1_NOTES_TARGET);
    expect(response.headers.get('location')).toBe('https://openknowledge.ai/docs/changelog');
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
  });
});
