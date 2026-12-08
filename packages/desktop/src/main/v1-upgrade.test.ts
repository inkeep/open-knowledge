import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  parseV1VersionFromLocation,
  probeV1UpgradeVersion,
  resolveV1UpgradeFeed,
  scanV1UpgradeImpact,
  type V1ProbeFetch,
} from './v1-upgrade.ts';

const PROXY_BASE = 'https://openknowledge.ai/updates';

describe('resolveV1UpgradeFeed', () => {
  test.each([
    ['latest', undefined, 'darwin', 'arm64', 'v1-stable', `${PROXY_BASE}/v1-stable/latest-mac.yml`],
    ['latest', undefined, 'win32', 'x64', 'v1-stable', `${PROXY_BASE}/v1-stable/latest.yml`],
    [
      'latest',
      undefined,
      'linux',
      'arm64',
      'v1-stable',
      `${PROXY_BASE}/v1-stable/latest-linux-arm64.yml`,
    ],
    ['latest', undefined, 'linux', 'x64', 'v1-stable', `${PROXY_BASE}/v1-stable/latest-linux.yml`],
    [
      'beta',
      'beta-product',
      'darwin',
      'arm64',
      'v1-beta-product',
      `${PROXY_BASE}/v1-beta-product/beta-product-mac.yml`,
    ],
    [
      'beta',
      'beta-product',
      'win32',
      'x64',
      'v1-beta-product',
      `${PROXY_BASE}/v1-beta-product/beta-product.yml`,
    ],
    [
      'beta',
      'beta-product',
      'linux',
      'arm64',
      'v1-beta-product',
      `${PROXY_BASE}/v1-beta-product/beta-product-linux-arm64.yml`,
    ],
    [
      'beta',
      'beta-product',
      'linux',
      'x64',
      'v1-beta-product',
      `${PROXY_BASE}/v1-beta-product/beta-product-linux.yml`,
    ],
    ['beta', 'beta', 'darwin', 'arm64', 'v1-beta', `${PROXY_BASE}/v1-beta/beta-mac.yml`],
    ['beta', 'beta', 'win32', 'x64', 'v1-beta', `${PROXY_BASE}/v1-beta/beta.yml`],
    ['beta', 'beta', 'linux', 'arm64', 'v1-beta', `${PROXY_BASE}/v1-beta/beta-linux-arm64.yml`],
    ['beta', 'beta', 'linux', 'x64', 'v1-beta', `${PROXY_BASE}/v1-beta/beta-linux.yml`],
  ] as const)(
    'maps %s (%s) on %s/%s to %s',
    (buildChannel, betaChannel, platform, arch, channelSlug, manifestUrl) => {
      const target = resolveV1UpgradeFeed({
        proxyFeed: {
          base: PROXY_BASE,
          channels: new Set(['latest', 'beta']),
          betaChannel,
        },
        buildChannel,
        platform,
        arch,
        appVersion: '0.89.18',
      });
      expect(target).toEqual({
        channelSlug,
        feedUrl: `${PROXY_BASE}/${channelSlug}`,
        manifestUrl,
      });
    },
  );

  test('returns null when already running v1 or newer', () => {
    expect(
      resolveV1UpgradeFeed({
        proxyFeed: { base: PROXY_BASE, channels: new Set(['latest']) },
        buildChannel: 'latest',
        platform: 'darwin',
        arch: 'arm64',
        appVersion: '1.0.0',
      }),
    ).toBeNull();
  });

  test('returns null when proxyFeed omits the build channel', () => {
    expect(
      resolveV1UpgradeFeed({
        proxyFeed: { base: PROXY_BASE, channels: new Set(['beta']) },
        buildChannel: 'latest',
        platform: 'darwin',
        arch: 'arm64',
        appVersion: '0.89.18',
      }),
    ).toBeNull();
  });
});

describe('parseV1VersionFromLocation', () => {
  test('extracts stable and prerelease v1 versions from GitHub download redirects', () => {
    expect(
      parseV1VersionFromLocation(
        'https://github.com/inkeep/open-knowledge/releases/download/v1.0.0/latest-mac.yml',
      ),
    ).toBe('1.0.0');
    expect(
      parseV1VersionFromLocation(
        'https://github.com/inkeep/open-knowledge/releases/download/v1.0.0-beta.2/beta-product-mac.yml',
      ),
    ).toBe('1.0.0-beta.2');
  });

  test('rejects v0 redirects and missing locations', () => {
    expect(
      parseV1VersionFromLocation(
        'https://github.com/inkeep/open-knowledge/releases/download/v0.89.18/latest-mac.yml',
      ),
    ).toBeNull();
    expect(parseV1VersionFromLocation(null)).toBeNull();
    expect(parseV1VersionFromLocation('https://example.com/no-version')).toBeNull();
  });
});

describe('probeV1UpgradeVersion', () => {
  const STABLE_MAC_PROBE = {
    manifestUrl: `${PROXY_BASE}/v1-stable/latest-mac.yml`,
    fromVersion: '0.89.18',
  };

  test('issues a manual-redirect HEAD request and returns available on a 302 v1 Location', async () => {
    const fetchMock = vi.fn(async () => ({
      status: 302,
      headers: new Headers({
        location:
          'https://github.com/inkeep/open-knowledge/releases/download/v1.0.0/latest-mac.yml',
      }),
    }));

    const result = await probeV1UpgradeVersion(STABLE_MAC_PROBE, fetchMock);

    expect(result).toEqual({ kind: 'available', version: '1.0.0' });
    expect(fetchMock).toHaveBeenCalledWith(
      `${PROXY_BASE}/v1-stable/latest-mac.yml`,
      expect.objectContaining({ method: 'HEAD', redirect: 'manual' }),
    );
  });

  test('identifies the asking version in the x-ok-from-version header', async () => {
    const fetchMock = vi.fn<V1ProbeFetch>(async () => ({ status: 404, headers: new Headers() }));

    await probeV1UpgradeVersion(
      { manifestUrl: `${PROXY_BASE}/v1-beta/beta-mac.yml`, fromVersion: '0.91.2-beta.3' },
      fetchMock,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).get('x-ok-from-version')).toBe('0.91.2-beta.3');
  });

  test('returns dormant on HTTP 404', async () => {
    const result = await probeV1UpgradeVersion(STABLE_MAC_PROBE, () =>
      Promise.resolve({ status: 404, headers: new Headers() }),
    );
    expect(result).toEqual({ kind: 'dormant' });
  });

  test('returns error on 503, 200, unparseable 302 Location, and network failures', async () => {
    await expect(
      probeV1UpgradeVersion(STABLE_MAC_PROBE, () =>
        Promise.resolve({ status: 503, headers: new Headers() }),
      ),
    ).resolves.toEqual({ kind: 'error', reason: 'http-503' });

    await expect(
      probeV1UpgradeVersion(STABLE_MAC_PROBE, () =>
        Promise.resolve({ status: 200, headers: new Headers() }),
      ),
    ).resolves.toEqual({ kind: 'error', reason: 'http-200' });

    await expect(
      probeV1UpgradeVersion(STABLE_MAC_PROBE, () =>
        Promise.resolve({
          status: 302,
          headers: new Headers({ location: 'https://example.com/no-version' }),
        }),
      ),
    ).resolves.toEqual({ kind: 'error', reason: 'unparseable-location' });

    await expect(
      probeV1UpgradeVersion(STABLE_MAC_PROBE, () => Promise.reject(new Error('ECONNREFUSED'))),
    ).resolves.toEqual({ kind: 'error', reason: 'ECONNREFUSED' });
  });
});

describe('scanV1UpgradeImpact', () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    for (const dir of createdDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('detects autoSync via resolveRootAutoSyncMode without throwing on missing paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-v1-impact-'));
    createdDirs.push(root);

    const withAutoSync = join(root, 'notes');
    mkdirSync(join(withAutoSync, '.ok', 'local'), { recursive: true });
    writeFileSync(join(withAutoSync, '.ok', 'local', 'config.yml'), 'autoSync:\n  mode: full\n');

    const clean = join(root, 'clean');
    mkdirSync(clean, { recursive: true });

    const impact = scanV1UpgradeImpact([
      { path: join(root, 'does-not-exist'), name: 'ghost' },
      { path: clean, name: 'clean' },
      { path: withAutoSync, name: 'team-notes' },
    ]);

    expect(impact).toEqual({ hasGitProjects: true });
  });

  test('respects local autoSync.mode=off overriding a committed default', () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-v1-clean-'));
    createdDirs.push(root);

    const proj = join(root, 'local-only');
    mkdirSync(join(proj, '.ok', 'local'), { recursive: true });
    writeFileSync(join(proj, '.ok', 'config.yml'), 'autoSync:\n  default: full\n');
    writeFileSync(join(proj, '.ok', 'local', 'config.yml'), 'autoSync:\n  mode: off\n');

    const impact = scanV1UpgradeImpact([{ path: proj, name: 'local-only' }]);
    expect(impact).toEqual({ hasGitProjects: false });
  });
});
