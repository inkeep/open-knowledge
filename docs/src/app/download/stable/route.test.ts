import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  LINUX_DEB_ARM64_URL,
  LINUX_RPM_X64_URL,
  STABLE_DMG_URL,
  STABLE_WINDOWS_SETUP_X64_URL,
} from '@/lib/download-links';
import { DOWNLOAD_TARGETS, targetQuery } from '@/lib/download-targets';
import { captureServerEvent } from '@/lib/track';
import { GET } from './route';

vi.mock(import('@/lib/track'), async (original) => ({
  ...(await original()),
  captureServerEvent: vi.fn(),
  resolveDistinctId: () => 'visitor-1',
}));

const stable = 'https://docs.example/download/stable';

beforeEach(() => {
  vi.mocked(captureServerEvent).mockClear();
});

describe('GET /download/stable', () => {
  test('keeps the bare legacy URL on the stable Apple Silicon DMG', () => {
    const res = GET(new Request(stable));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(STABLE_DMG_URL);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(captureServerEvent).toHaveBeenCalledExactlyOnceWith({
      event: 'dmg_downloaded',
      distinctId: 'visitor-1',
      properties: expect.objectContaining({
        channel: 'stable',
        os: 'macos',
        arch: 'arm64',
        format: 'dmg',
      }),
    });
  });

  test.each([
    ['utm_source=docs', STABLE_DMG_URL],
    ['os=windows', STABLE_WINDOWS_SETUP_X64_URL],
    ['os=linux&arch=arm64', LINUX_DEB_ARM64_URL],
    ['os=linux&format=rpm', LINUX_RPM_X64_URL],
  ])('retains matching defaults and attribution for %s', (query, asset) => {
    const res = GET(
      new Request(`${stable}?${query}&utm_content=landing-hero`, {
        headers: { referer: 'https://news.ycombinator.com/' },
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(asset);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(captureServerEvent).toHaveBeenCalledExactlyOnceWith({
      event: 'dmg_downloaded',
      distinctId: 'visitor-1',
      properties: expect.objectContaining({
        channel: 'stable',
        referrer: 'news.ycombinator.com',
        utm_content: 'landing-hero',
      }),
    });
  });

  test.each(DOWNLOAD_TARGETS)('serves and records the exact $id build', (target) => {
    const res = GET(new Request(`${stable}?${targetQuery(target)}`));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(target.assetUrl);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(captureServerEvent).toHaveBeenCalledExactlyOnceWith({
      event: 'dmg_downloaded',
      distinctId: 'visitor-1',
      properties: expect.objectContaining({
        channel: 'stable',
        os: target.os,
        arch: target.arch,
        format: target.format,
      }),
    });
  });

  test.each([
    [
      'os=windows&arch=arm64&format=msi&utm_content=docs-content',
      '?utm_content=docs-content&os=windows&arch=arm64#all-builds-windows',
    ],
    ['os=solaris&arch=sparc&format=pkg', '#all-builds'],
    [
      'os=linux&format=appimage&utm_content=landing-future-cta',
      '?utm_content=landing-future-cta&os=linux#all-builds-linux',
    ],
    [
      'os=linux&format=appimage&utm_content=https://evil.example/%0d%0a',
      '?os=linux#all-builds-linux',
    ],
    ['os=linux&format=appimage&utm_content=', '?os=linux#all-builds-linux'],
    ['os=', '#all-builds'],
    ['os=windows&os=linux', '#all-builds'],
    ['os=windows&arch=arm64&arch=arm64&format=exe', '?os=windows&format=exe#all-builds-windows'],
    ['os=linux&format=deb&format=rpm', '?os=linux#all-builds-linux'],
    ['format=rpm&arch=mips', '?format=rpm#all-builds'],
    ['os=macos&arch=x64', '?os=macos&arch=x64#all-builds-macos'],
    ['os=windows&format=deb', '?os=windows&format=deb#all-builds-windows'],
    [
      'os=linux&arch=&utm_content=docs-sidebar&extra=1',
      '?utm_content=docs-sidebar&os=linux#all-builds-linux',
    ],
    [
      'os=linux&format=&utm_content=docs-content&utm_content=docs-sidebar',
      '?os=linux#all-builds-linux',
    ],
    ['arch=invalid&utm_content=landing-hero', '?utm_content=landing-hero#all-builds'],
  ])('returns %s to the picker without counting a download', (query, suffix) => {
    const res = GET(new Request(`${stable}?${query}`));
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('location')).toBe(`https://openknowledge.ai/download${suffix}`);
    expect(captureServerEvent).not.toHaveBeenCalled();
  });

  test('a prefetch still redirects but is NOT counted', () => {
    const res = GET(new Request(stable, { headers: { 'sec-purpose': 'prefetch' } }));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(STABLE_DMG_URL);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(captureServerEvent).not.toHaveBeenCalled();
  });
});
