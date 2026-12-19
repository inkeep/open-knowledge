import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';

vi.mock('@/lib/source', () => ({
  source: {
    getPages: () => [{ url: '/docs/get-started/overview' }],
  },
}));

vi.mock('@/lib/changelog-source', () => ({
  getChangelogSource: async () => ({}),
  getReleasePages: () => [{ url: '/docs/changelog/v1-0-0' }],
}));

import { SITE_NAME, SITE_URL } from '@/lib/site';
import manifest from './manifest';
import sitemap from './sitemap';

describe('apex sitemap and web app manifest', () => {
  test('sitemap includes canonical marketing landing routes alongside docs and changelog', async () => {
    const entries = await sitemap();
    const urls = entries.map((entry) => entry.url);

    expect(urls).toContain(SITE_URL);
    expect(urls).toContain(`${SITE_URL}/download`);
    expect(urls).toContain(`${SITE_URL}/pricing`);
    expect(urls).toContain(`${SITE_URL}/launch-week`);
    expect(urls).toContain(`${SITE_URL}/brand`);
    expect(urls).toContain(`${SITE_URL}/docs/changelog`);
    expect(urls).toContain(`${SITE_URL}/docs/changelog/v1-0-0`);
    expect(urls).toContain(`${SITE_URL}/docs/get-started/overview`);
  });

  test('manifest points at an existing public PNG icon with matching IHDR dimensions', () => {
    const doc = manifest();
    expect(doc.name).toBe(SITE_NAME);
    expect(doc.short_name).toBe(SITE_NAME);
    expect(doc.start_url).toBe('/docs');
    const icon = doc.icons?.[0];
    expect(icon?.src).toBe('/ok-logo.png');

    const iconFile = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../public',
      (icon?.src ?? '').replace(/^\//, ''),
    );
    expect(existsSync(iconFile)).toBe(true);
    const header = readFileSync(iconFile).subarray(0, 24);
    const width = header.readUInt32BE(16);
    const height = header.readUInt32BE(20);
    expect(icon?.sizes).toBe(`${width}x${height}`);
  });
});
