import { describe, expect, test } from 'vitest';
import { DESKTOP_VARIANTS } from '../shared/desktop-variant.ts';
import { buildAboutInfo } from './about-info.ts';

describe('buildAboutInfo', () => {
  test('distinguishes self-managed updates from a failed updater', () => {
    expect(
      buildAboutInfo({
        version: '1.0.0',
        variant: DESKTOP_VARIANTS.stable,
        updateEligibility: 'self-managed',
        updateChecksAvailable: false,
      }).updateChecks,
    ).toBe('not-applicable');
  });
  test.each([
    ['self-managed', '1.2.3'],
    ['self-managed', '0.0.0-unknown'],
    ['vendor', '0.0.0-unknown'],
  ] as const)('links %s builds at %s to the public releases list', (updateEligibility, version) => {
    const info = buildAboutInfo({
      version,
      variant: DESKTOP_VARIANTS.stable,
      updateEligibility,
      updateChecksAvailable: false,
    });
    expect(info.releaseNotesUrl).toBe('https://github.com/inkeep/openknowledge/releases');
  });

  test('names the installed product and links its own release notes', () => {
    expect(
      buildAboutInfo({
        version: '0.83.0-beta.8',
        variant: DESKTOP_VARIANTS.beta,
        updateChecksAvailable: true,
      }),
    ).toEqual({
      productName: 'OpenKnowledge Beta',
      version: '0.83.0-beta.8',
      releasesUrl: 'https://github.com/inkeep/openknowledge/releases',
      releaseNotesUrl: 'https://github.com/inkeep/openknowledge/releases/tag/v0.83.0-beta.8',
      updateChecks: 'available',
    });
  });

  test('reports update checks as unavailable when the updater did not start', () => {
    const info = buildAboutInfo({
      version: '0.82.3',
      variant: DESKTOP_VARIANTS.stable,
      updateChecksAvailable: false,
    });
    expect(info.productName).toBe('OpenKnowledge');
    expect(info.updateChecks).toBe('unavailable');
  });

  test('links a Cloud build to its release on the public repository', () => {
    const info = buildAboutInfo({
      version: '0.81.5-cloud.1343',
      variant: DESKTOP_VARIANTS.cloud,
      updateChecksAvailable: true,
    });
    expect(info.releasesUrl).toBe('https://github.com/inkeep/openknowledge/releases');
    expect(info.releaseNotesUrl).toBe(
      'https://github.com/inkeep/openknowledge/releases/tag/v0.81.5-cloud.1343',
    );
  });
});
