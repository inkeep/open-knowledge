import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { cloudDesktopHandoffUrl, isCloudDesktopBrowser } from './cloud-desktop-handoff';

function openLinkParts(link: string | null) {
  const url = new URL(link ?? '');
  return {
    scheme: url.protocol,
    host: url.hostname,
    query: Object.fromEntries(url.searchParams),
  };
}

describe('Cloud desktop handoff', () => {
  test.each([
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Win32', 0],
    ['Mozilla/5.0 (X11; Linux x86_64)', 'Linux x86_64', 0],
    ['Mozilla/5.0 (X11; Linux aarch64)', 'Linux aarch64', 0],
    ['Mozilla/5.0 (X11; Linux x86_64)', 'Linux x86_64', 5],
  ])('offers the OpenKnowledge app on desktop %s', (userAgent, platform, maxTouchPoints) => {
    expect(isCloudDesktopBrowser({ userAgent, platform, maxTouchPoints })).toBe(true);
  });
  test.each([['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel']])(
    'offers the macOS existing-handler action without inferring CPU architecture %s',
    (userAgent, platform) => {
      expect(isCloudDesktopBrowser({ userAgent, platform, maxTouchPoints: 0 })).toBe(true);
    },
  );
  test.each([
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile', 'iPhone', 5],
    ['Mozilla/5.0 (Linux; Android 15; Pixel 9)', 'Linux armv8l', 5],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', 'MacIntel', 5],
    ['unknown platform', '', 0],
  ])(
    'leaves mobile and unsupported clients browser-only %s',
    (userAgent, platform, maxTouchPoints) => {
      expect(isCloudDesktopBrowser({ userAgent, platform, maxTouchPoints })).toBe(false);
    },
  );
  test.each([
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Win32'],
  ])('honors mobile client hints even with a desktop user-agent %s', (userAgent, platform) => {
    expect(
      isCloudDesktopBrowser({
        userAgent,
        platform,
        maxTouchPoints: 0,
        userAgentData: { mobile: true },
      }),
    ).toBe(false);
  });
  test.each([
    { mobile: true, platform: 'Linux' },
    { mobile: false, platform: 'Android' },
    { mobile: false, platform: 'iOS' },
  ])('keeps mobile client hints browser-only with a desktop Linux UA %j', (userAgentData) => {
    expect(
      isCloudDesktopBrowser({
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
        platform: 'Linux x86_64',
        maxTouchPoints: 5,
        userAgentData,
      }),
    ).toBe(false);
  });
  test('uses canonical brain UUID and preserves the complete navigation', () => {
    const brainId = '11111111-2222-3333-4444-555555555555';
    const link = cloudDesktopHandoffUrl(
      'https://app.openknowledge.com',
      brainId,
      storedDocumentPath('projects/atlas/launch-tracker.mdx'),
      'launch-gates',
    );
    expect(openLinkParts(link)).toEqual({
      scheme: 'openknowledge:',
      host: 'open',
      query: {
        brain: `https://app.openknowledge.com/brains/${brainId}`,
        path: 'projects/atlas/launch-tracker.mdx',
        anchor: 'launch-gates',
      },
    });
  });
  test('names the page by its file path, extension included, and never by a doc parameter', () => {
    const link = cloudDesktopHandoffUrl(
      'https://app.openknowledge.com',
      '11111111-2222-3333-4444-555555555555',
      storedDocumentPath('guides/setup.md'),
    );
    expect(link).toBe(
      'openknowledge://open?brain=https%3A%2F%2Fapp.openknowledge.com%2Fbrains%2F11111111-2222-3333-4444-555555555555&path=guides%2Fsetup.md',
    );
  });
  test('does not construct a link before brain bootstrap or for local HTTP pages', () => {
    expect(
      cloudDesktopHandoffUrl('https://app.openknowledge.com', null, storedDocumentPath('notes.md')),
    ).toBeNull();
    expect(
      cloudDesktopHandoffUrl(
        'http://localhost:5173',
        '11111111-2222-3333-4444-555555555555',
        storedDocumentPath('notes.md'),
      ),
    ).toBeNull();
    expect(
      cloudDesktopHandoffUrl(
        'https://app.openknowledge.com',
        '11111111-2222-3333-4444-555555555555',
        null,
      ),
    ).toBeNull();
  });
});
