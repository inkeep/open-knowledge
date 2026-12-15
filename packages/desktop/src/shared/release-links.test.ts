import { describe, expect, test } from 'vitest';
import { DESKTOP_VARIANTS } from './desktop-variant.ts';
import { manualDownloadUrl, releaseUrlFor } from './release-links.ts';

describe('release links', () => {
  test('a Cloud build downloads manually from the Cloud download, which picks the file for the browser', () => {
    expect(manualDownloadUrl(DESKTOP_VARIANTS.cloud, 'darwin')).toBe(
      'https://openknowledge.ai/download/cloud',
    );
  });

  test('a stable build downloads manually from the OpenKnowledge download page', () => {
    expect(manualDownloadUrl(DESKTOP_VARIANTS.stable, 'win32')).toBe(
      'https://openknowledge.ai/download',
    );
  });

  test.each(['darwin', 'win32', 'linux'] as const)(
    'a legacy-beta build on %s downloads manually from the Beta releases list, whose OpenKnowledge installers keep it on the Beta track',
    (platform) => {
      expect(manualDownloadUrl(DESKTOP_VARIANTS['legacy-beta'], platform)).toBe(
        'https://github.com/inkeep/openknowledge/releases?q=beta&expanded=true',
      );
    },
  );

  test('a Beta build on macOS downloads manually from the Beta download page', () => {
    expect(manualDownloadUrl(DESKTOP_VARIANTS.beta, 'darwin')).toBe(
      'https://openknowledge.ai/download/beta',
    );
  });

  test.each(['win32', 'linux'] as const)(
    'a Beta build on %s downloads manually from the Beta releases list, since the Beta download page serves the macOS app',
    (platform) => {
      expect(manualDownloadUrl(DESKTOP_VARIANTS.beta, platform)).toBe(
        'https://github.com/inkeep/openknowledge/releases?q=beta&expanded=true',
      );
    },
  );

  test('a release tag URL is on the public releases page', () => {
    expect(releaseUrlFor('0.83.0-beta.8')).toBe(
      'https://github.com/inkeep/openknowledge/releases/tag/v0.83.0-beta.8',
    );
  });

  test('a release tag URL percent-encodes the version', () => {
    expect(releaseUrlFor('1.2.3/../x')).toBe(
      'https://github.com/inkeep/openknowledge/releases/tag/v1.2.3%2F..%2Fx',
    );
  });
});
