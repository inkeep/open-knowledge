import { afterEach, describe, expect, test, vi } from 'vitest';

const V0_OPENS_V1_GUIDE =
  'STOP: the v1 upgrade notice in installed v0 desktop builds opens https://openknowledge.ai/updates/v1-guide for the migration guide, so this route must keep redirecting to a page until the v0 line is retired';

describe('GET /updates/v1-guide', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  test.each(['https://openknowledge.ai', 'https://openknowledge.com'])(
    'redirects 302 to the v0-to-v1 migration guide on %s with a 5-minute cache header',
    async (origin) => {
      vi.stubEnv('NEXT_PUBLIC_SITE_URL', origin);
      const { GET } = await import('./route');
      const response = GET();
      expect(response.status, V0_OPENS_V1_GUIDE).toBe(302);
      expect(response.headers.get('location')).toBe(`${origin}/docs/migrate/v0-to-v1`);
      expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    },
  );
});
