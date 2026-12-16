import { describe, expect, test, vi } from 'vitest';
import {
  classifyDownloadOs,
  type DetectedOs,
  DOWNLOAD_PAGE_HREF,
  DOWNLOAD_TARGETS,
  downloadAction,
  downloadHrefForTarget,
  downloadLabelForOs,
  orderTargetsForOs,
  readPlatformInput,
  resolveTargetFromParams,
  targetById,
  targetQuery,
} from './download-targets.ts';

const ALL_OS: readonly DetectedOs[] = ['macos', 'windows', 'linux', 'unknown'];
const ASSET_PREFIX = 'https://github.com/inkeep/openknowledge/releases/latest/download/';

describe('DOWNLOAD_TARGETS', () => {
  test('ids are unique — they are the analytics discriminator', () => {
    const ids = DOWNLOAD_TARGETS.map((target) => target.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('no two builds share an asset URL', () => {
    const urls = DOWNLOAD_TARGETS.map((target) => target.assetUrl);
    expect(new Set(urls).size).toBe(urls.length);
  });

  test('every asset is a version-less `releases/latest` alias', () => {
    for (const target of DOWNLOAD_TARGETS) {
      expect(target.assetUrl.startsWith(ASSET_PREFIX)).toBe(true);
    }
  });

  test('the os/arch/format triple identifies exactly one build', () => {
    const triples = DOWNLOAD_TARGETS.map(targetQuery);
    expect(new Set(triples).size).toBe(triples.length);
  });

  test('macOS ships Apple Silicon only — an Intel entry would 404', () => {
    const mac = DOWNLOAD_TARGETS.filter((target) => target.os === 'macos');
    expect(mac).toHaveLength(1);
    expect(mac[0]?.arch).toBe('arm64');
  });
});

describe('orderTargetsForOs', () => {
  test('hoists the detected OS without dropping or duplicating a build', () => {
    for (const os of ALL_OS) {
      const ordered = orderTargetsForOs(os);
      expect(ordered).toHaveLength(DOWNLOAD_TARGETS.length);
      expect(new Set(ordered.map((t) => t.id))).toEqual(new Set(DOWNLOAD_TARGETS.map((t) => t.id)));
    }
  });

  test('the detected OS leads the list', () => {
    for (const os of ['macos', 'windows', 'linux'] as const) {
      expect(orderTargetsForOs(os)[0]?.os).toBe(os);
    }
  });
});

describe('downloadLabelForOs', () => {
  test('stays neutral until an OS is known, so it is never wrong', () => {
    expect(downloadLabelForOs('unknown')).toBe('Download');
  });

  test('names the detected OS once it is known', () => {
    expect(downloadLabelForOs('windows')).toBe('Download for Windows');
  });
});

describe('downloadAction', () => {
  test('only a confirmed Apple Silicon pill starts an installer', () => {
    expect(downloadAction('docs-content', 'macos-arm64', 'pill')).toMatchObject({
      label: 'Download for Mac (Apple Silicon)',
      href: '/download/stable?utm_content=docs-content&os=macos&arch=arm64&format=dmg',
    });
    expect(downloadAction('docs-sidebar', 'macos-arm64', 'compact')).toMatchObject({
      label: 'Download for Mac',
      href: 'https://openknowledge.ai/download?utm_content=docs-sidebar',
    });
  });

  test('sends Windows and Linux to the production picker without losing attribution', () => {
    const expected = `${DOWNLOAD_PAGE_HREF}?utm_content=docs-sidebar`;
    expect(downloadAction('docs-sidebar', 'windows', 'compact').href).toBe(expected);
    expect(downloadAction('docs-sidebar', 'linux', 'compact').href).toBe(expected);
    expect(DOWNLOAD_PAGE_HREF).toBe('https://openknowledge.ai/download');
  });

  test('keeps unconfirmed Mac and unknown visitors on the picker', () => {
    expect(downloadAction('docs-sidebar', 'macos', 'compact').href).toBe(
      'https://openknowledge.ai/download?utm_content=docs-sidebar',
    );
    expect(downloadAction('docs-sidebar', 'unknown', 'compact').href).toBe(
      'https://openknowledge.ai/download?utm_content=docs-sidebar',
    );
  });

  test('derives the download picker origin from NEXT_PUBLIC_SITE_URL', async ({
    onTestFinished,
  }) => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://openknowledge.com');
    onTestFinished(() => {
      vi.unstubAllEnvs();
      vi.resetModules();
    });
    vi.resetModules();

    const mod = await import('./download-targets.ts');
    expect(mod.DOWNLOAD_PAGE_HREF).toBe('https://openknowledge.com/download');
    expect(mod.downloadAction('docs-sidebar', 'windows', 'compact').href).toBe(
      'https://openknowledge.com/download?utm_content=docs-sidebar',
    );
  });
});

describe('downloadHrefForTarget', () => {
  test('routes through the tracked redirect carrying both the CTA and the build', () => {
    const href = downloadHrefForTarget('docs-sidebar', targetById('linux-deb-x64'));
    expect(href).toBe('/download/stable?utm_content=docs-sidebar&os=linux&arch=x64&format=deb');
  });

  test('never links a GitHub asset directly — that would lose the download event', () => {
    for (const target of DOWNLOAD_TARGETS) {
      expect(downloadHrefForTarget('docs-content', target).startsWith('/download/stable?')).toBe(
        true,
      );
    }
  });
});

describe('resolveTargetFromParams', () => {
  test('round-trips every build through its own query', () => {
    for (const target of DOWNLOAD_TARGETS) {
      const resolved = resolveTargetFromParams(new URLSearchParams(targetQuery(target)));
      expect(resolved?.id).toBe(target.id);
    }
  });

  test('a bare ?os= resolves to that OS default rather than failing', () => {
    expect(resolveTargetFromParams(new URLSearchParams('os=macos'))?.id).toBe('macos-arm64');
    expect(resolveTargetFromParams(new URLSearchParams('os=windows'))?.id).toBe('windows-x64');
    expect(resolveTargetFromParams(new URLSearchParams('os=linux'))?.id).toBe('linux-deb-x64');
  });

  test('resolves the legacy bare request to Apple Silicon', () => {
    expect(resolveTargetFromParams(new URLSearchParams(''))?.id).toBe('macos-arm64');
  });

  test('an unknown OS resolves to nothing rather than a wrong-platform installer', () => {
    expect(resolveTargetFromParams(new URLSearchParams('os=solaris&arch=sparc'))).toBeNull();
  });

  test('an unbuilt arch for a known OS requires correction', () => {
    const resolved = resolveTargetFromParams(new URLSearchParams('os=linux&arch=riscv'));
    expect(resolved).toBeNull();
  });
});

describe('classifyDownloadOs', () => {
  test('reads the narrow userAgentData platform values', () => {
    expect(classifyDownloadOs('macOS')).toBe('macos');
    expect(classifyDownloadOs('Windows')).toBe('windows');
    expect(classifyDownloadOs('Linux')).toBe('linux');
    expect(classifyDownloadOs('Chrome OS')).toBe('unknown');
    expect(classifyDownloadOs('Chromium OS')).toBe('unknown');
    expect(classifyDownloadOs('X11')).toBe('unknown');
    expect(classifyDownloadOs('X11; CrOS x86_64')).toBe('unknown');
    expect(classifyDownloadOs('X11; Linux x86_64')).toBe('linux');
    expect(classifyDownloadOs('Macintosh; Windows NT')).toBe('unknown');
  });

  test('mobile falls through to unknown — it cannot run the desktop app', () => {
    expect(classifyDownloadOs('iOS')).toBe('unknown');
    expect(classifyDownloadOs('Android')).toBe('unknown');
  });

  test('missing input is unknown, not a guess', () => {
    expect(classifyDownloadOs(null)).toBe('unknown');
    expect(classifyDownloadOs('')).toBe('unknown');
  });
});

describe('browser platform', () => {
  test.each([
    [
      'arm',
      '64',
      'Download for Mac (Apple Silicon)',
      '/download/stable?utm_content=docs-content&os=macos&arch=arm64&format=dmg',
    ],
    ['arm', '32', 'Download for Mac', 'https://openknowledge.ai/download?utm_content=docs-content'],
    [
      'arm',
      undefined,
      'Download for Mac',
      'https://openknowledge.ai/download?utm_content=docs-content',
    ],
    [
      'x86',
      undefined,
      'Desktop downloads',
      'https://openknowledge.ai/download?utm_content=docs-content',
    ],
  ])('refines a Mac with %s / %s hints', (architecture, bitness, label, href) => {
    const detected = readPlatformInput(
      { userAgent: 'Macintosh; Intel Mac OS X', maxTouchPoints: 0 },
      { architecture, bitness },
    );
    expect(downloadAction('docs-content', detected, 'pill')).toMatchObject({ label, href });
  });

  test.each([
    ['Macintosh', 'macOS', false, 5, 'Desktop downloads'],
    ['iPad', 'macOS', false, 0, 'Desktop downloads'],
    ['iPhone', '', false, 0, 'Desktop downloads'],
    ['Linux; Android', 'Linux', false, 0, 'Desktop downloads'],
    ['Macintosh', 'macOS', true, 0, 'Desktop downloads'],
    ['Windows NT', 'macOS', false, 0, 'Download'],
    ['Macintosh; Windows NT', 'macOS', false, 0, 'Download'],
    ['X11; CrOS', 'macOS', false, 0, 'Download'],
    ['X11', '', false, 0, 'Download'],
    ['Macintosh', '', false, 0, 'Download for Mac'],
    ['Windows NT', 'Windows', false, 5, 'Download for Windows'],
    ['X11; Linux', 'Linux', false, 0, 'Download for Linux'],
  ] as const)(
    'offers the picker for %s / %s (mobile %s, touch points %i)',
    (userAgent, platform, mobile, maxTouchPoints, label) => {
      const detected = readPlatformInput(
        { userAgent, maxTouchPoints, userAgentData: { platform, mobile } },
        platform === 'macOS' ? { architecture: 'arm', bitness: '64' } : undefined,
      );
      expect(downloadAction('docs-content', detected, 'pill')).toMatchObject({
        label,
        href: 'https://openknowledge.ai/download?utm_content=docs-content',
      });
    },
  );
});
