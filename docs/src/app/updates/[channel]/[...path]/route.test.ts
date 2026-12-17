import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';

type CaptureOpts = {
  event: string;
  distinctId: string;
  properties?: Record<string, string | undefined>;
};
let _lastCapture: CaptureOpts | null = null;

vi.doMock('../../../../lib/track.ts', () => ({
  captureServerEvent: (opts: CaptureOpts) => {
    _lastCapture = opts;
  },
  resolveDistinctId: () => 'updater-1',
  userAgentProperties: () => ({ ua_class: 'electron' }),
}));

const REL = 'https://github.com/inkeep/openknowledge/releases';
const GITHUB_ASSET_RELEASES = 'https://github.com/inkeep/open-knowledge/releases';

function makeRelease(
  tag: string,
  opts: { prerelease: boolean; draft?: boolean; assetNames: string[]; releasesUrl?: string },
) {
  return {
    tag_name: tag,
    draft: opts.draft ?? false,
    prerelease: opts.prerelease,
    assets: opts.assetNames.map((name) => ({
      name,
      browser_download_url: `${opts.releasesUrl ?? GITHUB_ASSET_RELEASES}/download/${tag}/${name}`,
    })),
  };
}

const DEFAULT_RELEASES = [
  makeRelease('v1.0.0', {
    prerelease: false,
    assetNames: ['latest.yml', 'latest-mac.yml', 'latest-linux.yml', 'latest-linux-arm64.yml'],
  }),
  makeRelease('v1.0.0-beta.2', {
    prerelease: true,
    assetNames: [
      'beta.yml',
      'beta-mac.yml',
      'beta-linux.yml',
      'beta-linux-arm64.yml',
      'beta-product.yml',
      'beta-product-mac.yml',
      'beta-product-linux.yml',
      'beta-product-linux-arm64.yml',
    ],
  }),
  makeRelease('v0.89.18', {
    prerelease: false,
    assetNames: ['latest.yml', 'latest-mac.yml', 'latest-linux.yml', 'latest-linux-arm64.yml'],
  }),
  makeRelease('v0.89.18-beta.1', {
    prerelease: true,
    assetNames: [
      'beta.yml',
      'beta-mac.yml',
      'beta-linux.yml',
      'beta-linux-arm64.yml',
      'beta-product.yml',
      'beta-product-mac.yml',
      'beta-product-linux.yml',
      'beta-product-linux-arm64.yml',
    ],
  }),
];

type RedirectOverride = { kind: string; url: string; cause?: string; refreshError?: string };
let _releasesPayload: unknown = DEFAULT_RELEASES;
let _overrideRedirect: RedirectOverride | null = null;
let _lastSelected: { kind: 'stable' | 'beta'; assetName: string; major?: number } | undefined;
let _clock = 0;
let _resolverEpoch = 0;
let _releasesRequests = 0;

const actualDownloadLinks = await vi.importActual<
  typeof import('../../../../lib/download-links.ts')
>('../../../../lib/download-links.ts');

const mockFetch: typeof fetch = async () => {
  _releasesRequests++;
  return new Response(JSON.stringify(_releasesPayload), { status: 200 });
};

vi.doMock('../../../../lib/download-links.ts', () => ({
  ...actualDownloadLinks,
  createBetaResolver: ({ assetName, major }: { assetName?: string; major?: number } = {}) => {
    let epoch = -1;
    let real = actualDownloadLinks.createBetaResolver({
      assetName,
      major,
      fetchImpl: mockFetch,
      now: () => _clock,
    });
    return () => {
      _lastSelected = { kind: 'beta', assetName: assetName ?? '', major };
      if (_overrideRedirect) return Promise.resolve(_overrideRedirect);
      if (epoch !== _resolverEpoch) {
        epoch = _resolverEpoch;
        real = actualDownloadLinks.createBetaResolver({
          assetName,
          major,
          fetchImpl: mockFetch,
          now: () => _clock,
        });
      }
      return real();
    };
  },
  createStableResolver: ({ assetName, major }: { assetName: string; major: number }) => {
    let epoch = -1;
    let real = actualDownloadLinks.createStableResolver({
      assetName,
      major,
      fetchImpl: mockFetch,
      now: () => _clock,
    });
    return () => {
      _lastSelected = { kind: 'stable', assetName, major };
      if (_overrideRedirect) return Promise.resolve(_overrideRedirect);
      if (epoch !== _resolverEpoch) {
        epoch = _resolverEpoch;
        real = actualDownloadLinks.createStableResolver({
          assetName,
          major,
          fetchImpl: mockFetch,
          now: () => _clock,
        });
      }
      return real();
    };
  },
}));

const route = await import('./route.ts');
const { GET, V1_OFFER_MIN_FROM_VERSION } = route;
const handleHeadAsNext = 'HEAD' in route ? route.HEAD : GET;

function head(
  channel: string,
  path: string[],
  headers: Record<string, string> = {},
): Promise<Response> {
  return handleHeadAsNext(
    new Request(`https://openknowledge.ai/updates/${channel}/${path.join('/')}`, {
      method: 'HEAD',
      headers,
    }),
    { params: Promise.resolve({ channel, path }) },
  );
}

function call(
  channel: string,
  path: string[],
  headers: Record<string, string> = {},
): Promise<Response> {
  return GET(
    new Request(`https://openknowledge.ai/updates/${channel}/${path.join('/')}`, { headers }),
    {
      params: Promise.resolve({ channel, path }),
    },
  );
}

function resetCapture() {
  _lastCapture = null;
}

beforeEach(() => {
  vi.stubEnv('OK_V1_STABLE_OFFER_HOLD', undefined);
  vi.stubEnv('OK_V1_OFFER_PREVIEW_TOKEN', undefined);
  resetCapture();
  _overrideRedirect = null;
  _lastSelected = undefined;
  _releasesPayload = DEFAULT_RELEASES;
  _clock = 0;
  _resolverEpoch++;
  _releasesRequests = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GET /updates/[channel]/[...path]', () => {
  test.each([
    ['stable', 'latest-mac.yml', 'stable', 'latest-mac.yml', 0, 'v0.89.18'],
    ['stable', 'OpenKnowledge-Setup-x64.exe', 'stable', 'latest.yml', 0, 'v0.89.18'],
    ['stable', 'OpenKnowledge-arm64.deb', 'stable', 'latest-linux-arm64.yml', 0, 'v0.89.18'],
    ['stable', 'OpenKnowledge-x86_64.rpm', 'stable', 'latest-linux.yml', 0, 'v0.89.18'],
    ['beta', 'beta-mac.yml', 'beta', 'beta-mac.yml', 0, 'v0.89.18-beta.1'],
    ['beta', 'OpenKnowledge-Setup-x64.exe', 'beta', 'beta.yml', 0, 'v0.89.18-beta.1'],
    ['beta', 'OpenKnowledge-arm64.deb', 'beta', 'beta-linux-arm64.yml', 0, 'v0.89.18-beta.1'],
    ['beta', 'OpenKnowledge-x86_64.rpm', 'beta', 'beta-linux.yml', 0, 'v0.89.18-beta.1'],
    [
      'beta-product',
      'OpenKnowledge-Beta-aarch64.rpm',
      'beta',
      'beta-product-linux-arm64.yml',
      0,
      'v0.89.18-beta.1',
    ],
    ['v1-stable', 'latest-mac.yml', 'stable', 'latest-mac.yml', 1, 'v1.0.0'],
    ['v1-stable', 'OpenKnowledge-Setup-x64.exe', 'stable', 'latest.yml', 1, 'v1.0.0'],
    ['v1-stable', 'OpenKnowledge-arm64.deb', 'stable', 'latest-linux-arm64.yml', 1, 'v1.0.0'],
    ['v1-beta', 'beta-mac.yml', 'beta', 'beta-mac.yml', 1, 'v1.0.0-beta.2'],
    ['v1-beta-product', 'beta-product-mac.yml', 'beta', 'beta-product-mac.yml', 1, 'v1.0.0-beta.2'],
  ] as const)(
    '%s/%s resolves %s manifest %s on major v%i → %s',
    async (channel, filename, kind, manifest, major, expectedTag) => {
      const res = await call(channel, [filename]);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(`${REL}/download/${expectedTag}/${filename}`);
      expect(_lastSelected).toEqual({ kind, assetName: manifest, major });
    },
  );

  test.each([
    ['stable', 'latest-mac.yml', 'v0.89.18'],
    ['stable', 'latest.yml', 'v0.89.18'],
    ['stable', 'latest-linux.yml', 'v0.89.18'],
    ['stable', 'latest-linux-arm64.yml', 'v0.89.18'],
    ['beta', 'beta-mac.yml', 'v0.89.18-beta.1'],
    ['beta', 'beta.yml', 'v0.89.18-beta.1'],
    ['beta-product', 'beta-product-mac.yml', 'v0.89.18-beta.1'],
    ['beta-product', 'beta-product-linux-arm64.yml', 'v0.89.18-beta.1'],
    ['v1-stable', 'latest-mac.yml', 'v1.0.0'],
    ['v1-beta', 'beta-linux.yml', 'v1.0.0-beta.2'],
    ['v1-beta-product', 'beta-product.yml', 'v1.0.0-beta.2'],
  ] as const)(
    'after the repo rename to inkeep/openknowledge, %s/%s still resolves to %s',
    async (channel, manifest, expectedTag) => {
      const renamed = 'https://github.com/inkeep/openknowledge/releases';
      _releasesPayload = DEFAULT_RELEASES.map((r) =>
        makeRelease(r.tag_name, {
          prerelease: r.prerelease,
          assetNames: r.assets.map((a) => a.name),
          releasesUrl: renamed,
        }),
      );
      const res = await call(channel, [manifest]);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(`${REL}/download/${expectedTag}/${manifest}`);
    },
  );

  test('v0 stable manifest resolves to v0.89.18 even when v1.0.0 is GitHub Latest, and is NOT counted', async () => {
    const res = await call('stable', ['latest-mac.yml']);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${REL}/download/v0.89.18/latest-mac.yml`);
    expect(_lastCapture).toBeNull();
  });

  test('v0 beta and beta-product manifests resolve to v0.*-beta.*, NOT v1.*-beta.*', async () => {
    const beta = await call('beta', ['beta-mac.yml']);
    expect(beta.status).toBe(302);
    expect(beta.headers.get('location')).toBe(`${REL}/download/v0.89.18-beta.1/beta-mac.yml`);

    const betaProduct = await call('beta-product', ['beta-product-mac.yml']);
    expect(betaProduct.status).toBe(302);
    expect(betaProduct.headers.get('location')).toBe(
      `${REL}/download/v0.89.18-beta.1/beta-product-mac.yml`,
    );
    expect(_lastCapture).toBeNull();
  });

  test('v1-stable, v1-beta, and v1-beta-product resolve to v1 releases, NOT v0', async () => {
    const stable = await call('v1-stable', ['latest-mac.yml']);
    expect(stable.status).toBe(302);
    expect(stable.headers.get('location')).toBe(`${REL}/download/v1.0.0/latest-mac.yml`);

    const beta = await call('v1-beta', ['beta-mac.yml']);
    expect(beta.status).toBe(302);
    expect(beta.headers.get('location')).toBe(`${REL}/download/v1.0.0-beta.2/beta-mac.yml`);

    const betaProduct = await call('v1-beta-product', ['beta-product-mac.yml']);
    expect(betaProduct.status).toBe(302);
    expect(betaProduct.headers.get('location')).toBe(
      `${REL}/download/v1.0.0-beta.2/beta-product-mac.yml`,
    );
    expect(_lastCapture).toBeNull();
  });

  test('v1-stable returns cacheable 404 without console.error (never leaks v0) before any v1.* stable release exists', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      _releasesPayload = [
        makeRelease('v0.89.18', { prerelease: false, assetNames: ['latest-mac.yml'] }),
        makeRelease('v1.0.0-beta.2', { prerelease: true, assetNames: ['beta-mac.yml'] }),
      ];
      const res = await call('v1-stable', ['latest-mac.yml']);
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('public, max-age=60, s-maxage=60');
      expect(errorSpy).not.toHaveBeenCalled();
      expect(_lastCapture).toBeNull();
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('v1-stable returns 503 with no-store and logs console.error on a GitHub outage', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      _overrideRedirect = {
        kind: 'fallback',
        url: REL,
        cause: 'GitHub releases API responded 502',
      };
      const res = await call('v1-stable', ['latest-mac.yml']);
      expect(res.status).toBe(503);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('stable zip 302s to the tagged v0 release and counts app_update_downloaded', async () => {
    const file = 'OpenKnowledge-0.89.18-arm64-mac.zip';
    const res = await call('stable', [file], { 'x-ok-from-version': '0.89.17' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${REL}/download/v0.89.18/${file}`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(_lastCapture?.event).toBe('app_update_downloaded');
    expect(_lastCapture?.properties?.channel).toBe('stable');
    expect(_lastCapture?.properties?.artifact_type).toBe('zip');
    expect(_lastCapture?.properties?.to_version).toBe('0.89.18');
    expect(_lastCapture?.properties?.from_version).toBe('0.89.17');
    expect(_lastCapture?.properties?.ua_class).toBe('electron');
    expect(_lastCapture?.properties?.os).toBe('macos');
    expect(_lastCapture?.properties?.arch).toBe('arm64');
  });

  test('v1-stable and v1-beta-product versioned zips 302 and count telemetry', async () => {
    const stableFile = 'OpenKnowledge-1.0.0-arm64-mac.zip';
    const stableRes = await call('v1-stable', [stableFile], {
      'x-ok-from-version': '1.0.0-beta.2',
    });
    expect(stableRes.status).toBe(302);
    expect(stableRes.headers.get('location')).toBe(`${REL}/download/v1.0.0/${stableFile}`);
    expect(_lastCapture?.properties?.channel).toBe('v1-stable');
    expect(_lastCapture?.properties?.to_version).toBe('1.0.0');

    resetCapture();
    const betaFile = 'OpenKnowledge-Beta-1.0.0-beta.2-arm64-mac.zip';
    const betaRes = await call('v1-beta-product', [betaFile]);
    expect(betaRes.status).toBe(302);
    expect(betaRes.headers.get('location')).toBe(`${REL}/download/v1.0.0-beta.2/${betaFile}`);
    expect(_lastCapture?.properties?.channel).toBe('v1-beta-product');
    expect(_lastCapture?.properties?.to_version).toBe('1.0.0-beta.2');
  });

  test('cross-major versioned artifacts are rejected with 404', async () => {
    expect((await call('stable', ['OpenKnowledge-1.0.0-arm64-mac.zip'])).status).toBe(404);
    expect((await call('v1-stable', ['OpenKnowledge-0.89.18-arm64-mac.zip'])).status).toBe(404);
    expect((await call('beta', ['OpenKnowledge-1.0.0-beta.2-arm64-mac.zip'])).status).toBe(404);
    expect((await call('v1-beta', ['OpenKnowledge-0.89.18-beta.1-arm64-mac.zip'])).status).toBe(
      404,
    );
    expect(
      (await call('beta-product', ['OpenKnowledge-Beta-1.0.0-beta.2-arm64-mac.zip'])).status,
    ).toBe(404);
    expect(
      (await call('v1-beta-product', ['OpenKnowledge-Beta-0.89.18-beta.1-arm64-mac.zip'])).status,
    ).toBe(404);
  });

  test('beta zip parses the prerelease version and counts (no from_version header)', async () => {
    const file = 'OpenKnowledge-0.20.0-beta.4-arm64-mac.zip';
    const res = await call('beta', [file]);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${REL}/download/v0.20.0-beta.4/${file}`);
    expect(_lastCapture?.properties?.to_version).toBe('0.20.0-beta.4');
    expect(_lastCapture?.properties?.from_version).toBeUndefined();
  });

  test('an ill-formed x-ok-from-version header is dropped, not forwarded to analytics', async () => {
    const file = 'OpenKnowledge-0.20.0-arm64-mac.zip';
    const res = await call('stable', [file], { 'x-ok-from-version': '../etc; rm -rf' });
    expect(res.status).toBe(302);
    expect(_lastCapture?.event).toBe('app_update_downloaded');
    expect(_lastCapture?.properties?.from_version).toBeUndefined();
  });

  test('the asking version is read from openknowledge-from-version ahead of x-ok-from-version', async () => {
    const file = 'OpenKnowledge-0.89.18-arm64-mac.zip';
    await call('stable', [file], { 'openknowledge-from-version': '0.89.16' });
    expect(_lastCapture?.properties?.from_version).toBe('0.89.16');

    resetCapture();
    await call('stable', [file], {
      'openknowledge-from-version': '0.89.16',
      'x-ok-from-version': '0.89.15',
    });
    expect(_lastCapture?.properties?.from_version).toBe('0.89.16');

    resetCapture();
    await call('stable', [file], { 'openknowledge-from-version': '../etc; rm -rf' });
    expect(_lastCapture?.event).toBe('app_update_downloaded');
    expect(_lastCapture?.properties?.from_version).toBeUndefined();
  });

  test('blockmap 302s but is NOT counted', async () => {
    const file = 'OpenKnowledge-0.20.0-arm64-mac.zip.blockmap';
    const res = await call('stable', [file]);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${REL}/download/v0.20.0/${file}`);
    expect(_lastCapture).toBeNull();
  });

  test('human dmg 302s to resolved v0 tag and is NOT counted', async () => {
    const res = await call('stable', ['OpenKnowledge-arm64.dmg']);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${REL}/download/v0.89.18/OpenKnowledge-arm64.dmg`);
    expect(_lastCapture).toBeNull();
  });

  test('dmg blockmap 302s to resolved v0 tag and is NOT counted', async () => {
    const file = 'OpenKnowledge-arm64.dmg.blockmap';
    const res = await call('stable', [file]);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${REL}/download/v0.89.18/${file}`);
    expect(_lastCapture).toBeNull();
  });

  test('invalid channel → 404', async () => {
    expect((await call('canary', ['latest-mac.yml'])).status).toBe(404);
  });

  test('public channel paths reject the other product manifest or artifact', async () => {
    expect((await call('stable', ['beta-mac.yml'])).status).toBe(404);
    expect((await call('v1-stable', ['beta-mac.yml'])).status).toBe(404);
    expect((await call('beta', ['latest-mac.yml'])).status).toBe(404);
    expect((await call('v1-beta', ['latest-mac.yml'])).status).toBe(404);
    expect((await call('stable', ['OpenKnowledge-Beta-0.21.0-beta.4-arm64-mac.zip'])).status).toBe(
      404,
    );
    expect((await call('beta', ['OpenKnowledge-0.21.0-arm64-mac.zip'])).status).toBe(404);
    expect((await call('beta', ['OpenKnowledge-Beta-0.21.0-beta.4-arm64-mac.zip'])).status).toBe(
      404,
    );
    expect((await call('beta', ['beta-product-mac.yml'])).status).toBe(404);
    expect((await call('beta-product', ['beta-mac.yml'])).status).toBe(404);
    expect((await call('beta-product', ['OpenKnowledge-0.21.0-beta.4-arm64-mac.zip'])).status).toBe(
      404,
    );
    expect((await call('v1-beta-product', ['beta-mac.yml'])).status).toBe(404);
    expect(
      (await call('v1-beta-product', ['OpenKnowledge-1.0.0-beta.2-arm64-mac.zip'])).status,
    ).toBe(404);
  });

  test('separate Beta uses its own manifest and artifact names', async () => {
    const manifest = await call('beta-product', ['beta-product-mac.yml']);
    expect(manifest.headers.get('location')).toBe(
      `${REL}/download/v0.89.18-beta.1/beta-product-mac.yml`,
    );
    const file = 'OpenKnowledge-Beta-0.89.18-beta.1-arm64-mac.zip';
    expect((await call('beta-product', [file])).headers.get('location')).toBe(
      `${REL}/download/v0.89.18-beta.1/${file}`,
    );
  });

  test('path traversal / multi-segment → 404', async () => {
    expect((await call('stable', ['..', 'secret'])).status).toBe(404);
  });

  test('unknown artifact type → 404', async () => {
    expect((await call('stable', ['random.txt'])).status).toBe(404);
  });

  test('x64 zip parses the version and counts', async () => {
    const file = 'OpenKnowledge-0.20.0-x64-mac.zip';
    const res = await call('stable', [file]);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${REL}/download/v0.20.0/${file}`);
    expect(_lastCapture?.properties?.to_version).toBe('0.20.0');
  });

  test('v0 channels serve their pinned v0 floor tag (302 no-store) on resolver fallback instead of 503', async () => {
    _overrideRedirect = { kind: 'fallback', url: REL, cause: 'API error' };
    const stableRes = await call('stable', ['latest-mac.yml']);
    expect(stableRes.status).toBe(302);
    expect(stableRes.headers.get('location')).toBe(`${REL}/download/v0.89.17/latest-mac.yml`);
    expect(stableRes.headers.get('cache-control')).toBe('no-store');

    const betaRes = await call('beta', ['beta-mac.yml']);
    expect(betaRes.status).toBe(302);
    expect(betaRes.headers.get('location')).toBe(`${REL}/download/v0.89.17-beta.0/beta-mac.yml`);
    expect(betaRes.headers.get('cache-control')).toBe('no-store');

    const betaProductRes = await call('beta-product', ['beta-product-mac.yml']);
    expect(betaProductRes.status).toBe(302);
    expect(betaProductRes.headers.get('location')).toBe(
      `${REL}/download/v0.89.17-beta.0/beta-product-mac.yml`,
    );
    expect(betaProductRes.headers.get('cache-control')).toBe('no-store');
    expect(_lastCapture).toBeNull();
  });

  test('v1 channels 503 (no-store) on resolver fallback, not counted', async () => {
    _overrideRedirect = { kind: 'fallback', url: REL, cause: 'API error' };
    for (const [channel, manifest] of [
      ['v1-stable', 'latest-mac.yml'],
      ['v1-beta', 'beta-mac.yml'],
      ['v1-beta-product', 'beta-product-mac.yml'],
    ] as const) {
      const res = await call(channel, [manifest]);
      expect(res.status, channel).toBe(503);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    expect(_lastCapture).toBeNull();
  });

  test('stale-lkg resolver still 302s (graceful degradation during a GitHub outage)', async () => {
    _overrideRedirect = {
      kind: 'stale-lkg',
      url: `${REL}/download/v0.89.18/latest-mac.yml`,
      refreshError: 'API timeout',
    };
    const res = await call('stable', ['latest-mac.yml']);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${REL}/download/v0.89.18/latest-mac.yml`);
    expect(_lastCapture).toBeNull();
  });

  test('Windows stable and beta manifests 302 to resolved v0 tags, NOT counted', async () => {
    const stable = await call('stable', ['latest.yml']);
    expect(stable.status).toBe(302);
    expect(stable.headers.get('location')).toBe(`${REL}/download/v0.89.18/latest.yml`);

    const beta = await call('beta', ['beta.yml']);
    expect(beta.status).toBe(302);
    expect(beta.headers.get('location')).toBe(`${REL}/download/v0.89.18-beta.1/beta.yml`);
    expect(_lastCapture).toBeNull();
  });

  test('Linux manifests (x64 + arm64-suffixed) 302 to resolved tags and are NOT counted', async () => {
    const stable = await call('stable', ['latest-linux-arm64.yml']);
    expect(stable.status).toBe(302);
    expect(stable.headers.get('location')).toBe(`${REL}/download/v0.89.18/latest-linux-arm64.yml`);

    const beta = await call('beta', ['beta-linux.yml']);
    expect(beta.status).toBe(302);
    expect(beta.headers.get('location')).toBe(`${REL}/download/v0.89.18-beta.1/beta-linux.yml`);

    const v1Stable = await call('v1-stable', ['latest-linux-arm64.yml']);
    expect(v1Stable.status).toBe(302);
    expect(v1Stable.headers.get('location')).toBe(`${REL}/download/v1.0.0/latest-linux-arm64.yml`);
    expect(_lastCapture).toBeNull();
  });

  test('Windows stable exe counts with artifact_type=exe and server-derived to_version', async () => {
    const file = 'OpenKnowledge-Setup-x64.exe';
    const res = await call('stable', [file], { 'x-ok-from-version': '0.89.17' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${REL}/download/v0.89.18/${file}`);
    expect(_lastCapture?.event).toBe('app_update_downloaded');
    expect(_lastCapture?.properties?.artifact_type).toBe('exe');
    expect(_lastCapture?.properties?.to_version).toBe('0.89.18');
    expect(_lastCapture?.properties?.from_version).toBe('0.89.17');
    expect(_lastCapture?.properties?.os).toBe('windows');
    expect(_lastCapture?.properties?.arch).toBe('x64');
  });

  test('server-derived versions always ignore client-supplied to-version headers', async () => {
    await call('stable', ['OpenKnowledge-0.89.18-arm64-mac.zip'], {
      'x-ok-to-version': '9.9.9',
    });
    expect(_lastCapture?.properties?.to_version).toBe('0.89.18');

    resetCapture();
    await call('stable', ['OpenKnowledge-Setup-x64.exe'], { 'x-ok-to-version': '9.9.9' });
    expect(_lastCapture?.properties?.to_version).toBe('0.89.18');

    resetCapture();
    await call('beta', ['OpenKnowledge-arm64.deb'], { 'x-ok-to-version': '9.9.9' });
    expect(_lastCapture?.properties?.to_version).toBe('0.89.18-beta.1');

    resetCapture();
    await call('stable', ['OpenKnowledge-0.89.18-arm64-mac.zip'], {
      'openknowledge-to-version': '9.9.9',
    });
    expect(_lastCapture?.properties?.to_version).toBe('0.89.18');
  });

  test('Linux beta deb counts with to_version derived from the resolved beta tag', async () => {
    const file = 'OpenKnowledge-arm64.deb';
    const res = await call('beta', [file]);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${REL}/download/v0.89.18-beta.1/${file}`);
    expect(_lastCapture?.event).toBe('app_update_downloaded');
    expect(_lastCapture?.properties?.artifact_type).toBe('deb');
    expect(_lastCapture?.properties?.to_version).toBe('0.89.18-beta.1');
    expect(_lastCapture?.properties?.os).toBe('linux');
    expect(_lastCapture?.properties?.arch).toBe('arm64');
  });

  test('Linux stable rpm counts with artifact_type=rpm and server-derived to_version', async () => {
    const file = 'OpenKnowledge-x86_64.rpm';
    const res = await call('stable', [file]);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${REL}/download/v0.89.18/${file}`);
    expect(_lastCapture?.properties?.artifact_type).toBe('rpm');
    expect(_lastCapture?.properties?.to_version).toBe('0.89.18');
    expect(_lastCapture?.properties?.os).toBe('linux');
    expect(_lastCapture?.properties?.arch).toBe('x64');
  });

  test('every packager arch spelling normalizes onto one analytics vocabulary', async () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ['OpenKnowledge-Setup-arm64.exe', 'windows', 'arm64'],
      ['OpenKnowledge-amd64.deb', 'linux', 'x64'],
      ['OpenKnowledge-aarch64.rpm', 'linux', 'arm64'],
      ['OpenKnowledge-0.20.0-universal-mac.zip', 'macos', 'universal'],
    ];
    for (const [file, os, arch] of cases) {
      resetCapture();
      const res = await call('stable', [file]);
      expect(res.status).toBe(302);
      expect(_lastCapture?.properties?.os, file).toBe(os);
      expect(_lastCapture?.properties?.arch, file).toBe(arch);
    }
  });

  test('an unrecognized arch token is dropped, not forwarded to analytics', async () => {
    const res = await call('stable', ['OpenKnowledge-riscv64.deb']);
    expect(res.status).toBe(302);
    expect(_lastCapture?.properties?.os).toBe('linux');
    expect(_lastCapture?.properties?.arch).toBeUndefined();
  });

  test('a manifest-lookalike name that is not a real channel file → 404', async () => {
    expect((await call('stable', ['nightly-mac.yml'])).status).toBe(404);
    expect((await call('stable', ['latest-windows.yml'])).status).toBe(404);
    expect((await call('stable', ['builder-debug.yml'])).status).toBe(404);
  });
});

const STABLE_MANIFESTS = [
  'latest.yml',
  'latest-mac.yml',
  'latest-linux.yml',
  'latest-linux-arm64.yml',
];
const BETA_MANIFESTS = ['beta.yml', 'beta-mac.yml', 'beta-linux.yml', 'beta-linux-arm64.yml'];
const BETA_PRODUCT_MANIFESTS = [
  'beta-product.yml',
  'beta-product-mac.yml',
  'beta-product-linux.yml',
  'beta-product-linux-arm64.yml',
];

function offerGateVersions(minimum: string) {
  const parts = /^(\d+)\.(\d+)\.(\d+)-beta\.(\d+)$/.exec(minimum);
  if (parts === null) {
    throw new Error(`the 1.0 offer minimum must be a v0 beta version, got ${minimum}`);
  }
  const [major, minor, patch, beta] = parts.slice(1).map(Number);
  const release = `${major}.${minor}.${patch}`;
  const earlierRelease = patch > 0 ? `${major}.${minor}.${patch - 1}` : `${major}.${minor - 1}.0`;
  return {
    minimum,
    laterBeta: `${release}-beta.${beta + 1}`,
    release,
    laterRelease: `${major}.${minor}.${patch + 1}`,
    prereleaseBelow: beta > 0 ? `${release}-beta.${beta - 1}` : `${release}-beta`,
    earlierRelease,
    betaFeedBelow: beta > 0 ? `${release}-beta.${beta - 1}` : `${earlierRelease}-beta.0`,
  };
}

const OFFER = offerGateVersions(V1_OFFER_MIN_FROM_VERSION);

type V0Feeds = { stable: string; beta: string; betaProduct: string };

const FEEDS_AT_MINIMUM: V0Feeds = {
  stable: OFFER.release,
  beta: OFFER.minimum,
  betaProduct: OFFER.minimum,
};
const FEEDS_BELOW_MINIMUM: V0Feeds = {
  stable: OFFER.earlierRelease,
  beta: OFFER.betaFeedBelow,
  betaProduct: OFFER.betaFeedBelow,
};

const V1_RELEASES = [
  makeRelease('v1.0.0', { prerelease: false, assetNames: STABLE_MANIFESTS }),
  makeRelease('v1.0.0-beta.2', {
    prerelease: true,
    assetNames: [...BETA_MANIFESTS, ...BETA_PRODUCT_MANIFESTS],
  }),
];

function releasesServing(feeds: V0Feeds, { v1Published }: { v1Published: boolean }) {
  const prereleaseAssets = new Map<string, string[]>();
  for (const [version, assetNames] of [
    [feeds.beta, BETA_MANIFESTS],
    [feeds.betaProduct, BETA_PRODUCT_MANIFESTS],
  ] as const) {
    prereleaseAssets.set(version, [...(prereleaseAssets.get(version) ?? []), ...assetNames]);
  }
  return [
    ...(v1Published ? V1_RELEASES : []),
    makeRelease(`v${feeds.stable}`, { prerelease: false, assetNames: STABLE_MANIFESTS }),
    ...[...prereleaseAssets].map(([version, assetNames]) =>
      makeRelease(`v${version}`, { prerelease: true, assetNames }),
    ),
  ];
}

const V1_CHANNELS = [
  {
    channel: 'v1-stable',
    macManifest: 'latest-mac.yml',
    manifests: STABLE_MANIFESTS,
    tag: 'v1.0.0',
  },
  {
    channel: 'v1-beta',
    macManifest: 'beta-mac.yml',
    manifests: BETA_MANIFESTS,
    tag: 'v1.0.0-beta.2',
  },
  {
    channel: 'v1-beta-product',
    macManifest: 'beta-product-mac.yml',
    manifests: BETA_PRODUCT_MANIFESTS,
    tag: 'v1.0.0-beta.2',
  },
] as const;

type Answer = { status: number; cacheControl: string | null; location: string | null };

const WITHHELD: Answer = { status: 404, cacheControl: 'no-store', location: null };
const DORMANT: Answer = {
  status: 404,
  cacheControl: 'public, max-age=60, s-maxage=60',
  location: null,
};

function offered(tag: string, file: string): Answer {
  return { status: 302, cacheControl: 'no-store', location: `${REL}/download/${tag}/${file}` };
}

function answerOf(res: Response): Answer {
  return {
    status: res.status,
    cacheControl: res.headers.get('cache-control'),
    location: res.headers.get('location'),
  };
}

describe('warm v1 Stable manifests', () => {
  test('switches to the previous Stable release when the newest is demoted', async () => {
    const file = 'latest-mac.yml';
    const previous = makeRelease('v1.0.0', { prerelease: false, assetNames: [file] });
    const newest = makeRelease('v1.0.1', { prerelease: false, assetNames: [file] });
    _releasesPayload = [newest, previous];
    expect(answerOf(await call('v1-stable', [file]))).toEqual(offered('v1.0.1', file));

    _clock = 300_000;
    _releasesPayload = [{ ...newest, prerelease: true }, previous];
    expect(answerOf(await call('v1-stable', [file]))).toEqual(offered('v1.0.0', file));
  });

  test.each(STABLE_MANIFESTS)(
    '%s goes dormant on demotion until the next release',
    async (file) => {
      const headers = { 'x-ok-from-version': OFFER.minimum };
      async function expectManifest(expected: Answer) {
        const getAnswer = answerOf(await call('v1-stable', [file]));
        const headAnswer = answerOf(await head('v1-stable', [file], headers));
        expect({ getAnswer, headAnswer }).toEqual({ getAnswer: expected, headAnswer: expected });
      }

      await expectManifest(offered('v1.0.0', file));
      _releasesPayload = [
        makeRelease('v1.0.0', { prerelease: true, assetNames: STABLE_MANIFESTS }),
      ];
      _clock = 300_000;
      await expectManifest(DORMANT);

      _releasesPayload = [
        makeRelease('v1.0.1', { prerelease: false, assetNames: STABLE_MANIFESTS }),
      ];
      _clock = 599_999;
      await expectManifest(DORMANT);
      _clock = 600_000;
      await expectManifest(offered('v1.0.1', file));
    },
  );
});

const WITHHELD_VERSION_HEADERS = [
  { label: 'no version header', headers: {} },
  { label: 'an unparsable version', headers: { 'x-ok-from-version': 'not-a-version' } },
  {
    label: 'a version the header pattern rejects',
    headers: { 'x-ok-from-version': `${OFFER.laterRelease}+build.1` },
  },
  { label: 'an earlier release', headers: { 'x-ok-from-version': OFFER.earlierRelease } },
  {
    label: 'a prerelease below the minimum',
    headers: { 'x-ok-from-version': OFFER.prereleaseBelow },
  },
] as const;

const OFFERED_VERSIONS = [
  { label: 'the minimum', version: OFFER.minimum },
  { label: 'a later beta of the same version', version: OFFER.laterBeta },
  { label: "that version's release", version: OFFER.release },
  { label: 'a later v0 version', version: OFFER.laterRelease },
] as const;

const PUBLICATION_STATES = [{ v1Published: true }, { v1Published: false }] as const;

function answeredToday(
  { tag, manifest }: { tag: string; manifest: string },
  { v1Published }: { v1Published: boolean },
): Answer {
  return v1Published ? offered(tag, manifest) : DORMANT;
}

describe('HEAD probe of a v1 manifest: the 1.0 offer gate', () => {
  test.for(
    V1_CHANNELS.flatMap((v1) =>
      WITHHELD_VERSION_HEADERS.flatMap((header) =>
        PUBLICATION_STATES.map((publication) => ({ ...v1, ...header, ...publication })),
      ),
    ),
  )(
    '$channel withholds 1.0 from a probe with $label while its v0 feed serves the minimum (v1 published: $v1Published)',
    async ({ channel, macManifest, headers, v1Published }) => {
      _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published });
      expect(answerOf(await head(channel, [macManifest], headers))).toEqual(WITHHELD);
    },
  );

  test.for(
    V1_CHANNELS.flatMap(({ channel, manifests }) =>
      manifests.map((manifest) => ({ channel, manifest })),
    ),
  )(
    '$channel withholds 1.0 from a header-less probe of $manifest',
    async ({ channel, manifest }) => {
      _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published: true });
      expect(answerOf(await head(channel, [manifest]))).toEqual(WITHHELD);
    },
  );

  test.for(
    V1_CHANNELS.flatMap((v1) =>
      OFFERED_VERSIONS.flatMap((offeredVersion) =>
        PUBLICATION_STATES.map((publication) => ({ ...v1, ...offeredVersion, ...publication })),
      ),
    ),
  )(
    '$channel answers a probe from $label as before the gate (v1 published: $v1Published)',
    async ({ channel, macManifest, tag, version, v1Published }) => {
      _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published });
      const res = await head(channel, [macManifest], { 'x-ok-from-version': version });
      expect(answerOf(res)).toEqual(answeredToday({ tag, manifest: macManifest }, { v1Published }));
    },
  );

  test.for(
    V1_CHANNELS.flatMap((v1) => [
      { ...v1, label: 'an earlier release', version: OFFER.earlierRelease, withheld: true },
      { ...v1, label: 'the minimum', version: OFFER.minimum, withheld: false },
      { ...v1, label: 'a 1.0.0 app', version: '1.0.0', withheld: false },
    ]),
  )(
    '$channel decides a probe from $label the same under either from-version header name',
    async ({ channel, macManifest, tag, version, withheld }) => {
      _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published: true });
      const answers: Answer[] = [];
      for (const name of ['x-ok-from-version', 'openknowledge-from-version']) {
        answers.push(answerOf(await head(channel, [macManifest], { [name]: version })));
      }
      const expected = withheld ? WITHHELD : offered(tag, macManifest);
      expect(answers).toEqual([expected, expected]);
    },
  );

  test.for(
    V1_CHANNELS.flatMap((v1) =>
      PUBLICATION_STATES.map((publication) => ({ ...v1, ...publication })),
    ),
  )(
    '$channel answers a header-less probe as before the gate while its v0 feed is below the minimum (v1 published: $v1Published)',
    async ({ channel, macManifest, tag, v1Published }) => {
      _releasesPayload = releasesServing(FEEDS_BELOW_MINIMUM, { v1Published });
      expect(answerOf(await head(channel, [macManifest]))).toEqual(
        answeredToday({ tag, manifest: macManifest }, { v1Published }),
      );
    },
  );

  test.for([
    {
      label: 'beta feeds at the minimum, stable below',
      feeds: { stable: OFFER.earlierRelease, beta: OFFER.minimum, betaProduct: OFFER.minimum },
      withheldOn: ['v1-beta', 'v1-beta-product'],
    },
    {
      label: 'stable feed at the minimum, beta feeds below',
      feeds: { stable: OFFER.release, beta: OFFER.betaFeedBelow, betaProduct: OFFER.betaFeedBelow },
      withheldOn: ['v1-stable'],
    },
    {
      label: 'beta feed at the minimum, separate Beta below',
      feeds: {
        stable: OFFER.earlierRelease,
        beta: OFFER.minimum,
        betaProduct: OFFER.betaFeedBelow,
      },
      withheldOn: ['v1-beta'],
    },
    {
      label: 'separate Beta at the minimum, beta feed below',
      feeds: {
        stable: OFFER.earlierRelease,
        beta: OFFER.betaFeedBelow,
        betaProduct: OFFER.minimum,
      },
      withheldOn: ['v1-beta-product'],
    },
  ] as const)('each v1 channel follows its own v0 feed: $label', async ({ feeds, withheldOn }) => {
    _releasesPayload = releasesServing(feeds, { v1Published: true });
    for (const { channel, macManifest, tag } of V1_CHANNELS) {
      const expected = (withheldOn as readonly string[]).includes(channel)
        ? WITHHELD
        : offered(tag, macManifest);
      expect(answerOf(await head(channel, [macManifest])), channel).toEqual(expected);
    }
  });

  test('each manifest file follows the v0 release that carries that file', async () => {
    _releasesPayload = [
      ...V1_RELEASES,
      makeRelease(`v${OFFER.release}`, { prerelease: false, assetNames: ['latest-mac.yml'] }),
      makeRelease(`v${OFFER.earlierRelease}`, {
        prerelease: false,
        assetNames: STABLE_MANIFESTS,
      }),
    ];
    for (const manifest of STABLE_MANIFESTS) {
      expect(answerOf(await head('v1-stable', [manifest])), manifest).toEqual(
        manifest === 'latest-mac.yml' ? WITHHELD : offered('v1.0.0', manifest),
      );
    }
  });

  test('a v0 lookup that fell back to its pinned floor leaves the gate off', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warnSpy.mockRestore());
    _releasesPayload = V1_RELEASES;
    expect(answerOf(await call('stable', ['latest-mac.yml']))).toEqual(
      offered('v0.89.17', 'latest-mac.yml'),
    );
    for (const { channel, macManifest, tag } of V1_CHANNELS) {
      expect(answerOf(await head(channel, [macManifest])), channel).toEqual(
        offered(tag, macManifest),
      );
    }
  });

  test('a v0 lookup answered from its cache keeps the gate on', async () => {
    _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published: true });
    expect(answerOf(await head('v1-stable', ['latest-mac.yml']))).toEqual(WITHHELD);
    const requestsAfterFirstProbe = _releasesRequests;

    expect(answerOf(await head('v1-stable', ['latest-mac.yml']))).toEqual(WITHHELD);
    expect(_releasesRequests).toBe(requestsAfterFirstProbe);
  });

  test.for([
    { label: 'the minimum', version: OFFER.minimum, gateOn: true },
    { label: 'an earlier release', version: OFFER.earlierRelease, gateOn: false },
  ] as const)(
    'a stale v0 lookup whose last good release is $label switches the gate by that release',
    async ({ version, gateOn }) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warnSpy.mockRestore());
      _overrideRedirect = {
        kind: 'stale-lkg',
        url: `${REL}/download/v${version}/latest-mac.yml`,
        refreshError: 'API timeout',
      };
      const asGet = answerOf(await call('v1-stable', ['latest-mac.yml']));
      expect(asGet).not.toEqual(WITHHELD);

      expect(answerOf(await head('v1-stable', ['latest-mac.yml']))).toEqual(
        gateOn ? WITHHELD : asGet,
      );
    },
  );

  test('a repeated probe within the cache lifetime makes no further releases request and no other fetch', async () => {
    const globalFetch = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('the offer gate must not fetch outside its resolvers'));
    onTestFinished(() => globalFetch.mockRestore());
    _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published: true });
    const probes: Record<string, string>[] = [
      {},
      { 'x-ok-from-version': OFFER.earlierRelease },
      { 'x-ok-from-version': OFFER.minimum },
    ];

    for (const headers of probes) await head('v1-stable', ['latest-mac.yml'], headers);
    const requestsAfterFirstProbes = _releasesRequests;
    for (const headers of probes) await head('v1-stable', ['latest-mac.yml'], headers);

    expect(requestsAfterFirstProbes).toBeGreaterThan(0);
    expect(_releasesRequests).toBe(requestsAfterFirstProbes);
    expect(globalFetch).not.toHaveBeenCalled();
  });
});

const [V1_STABLE, V1_BETA, V1_BETA_PRODUCT] = V1_CHANNELS;

const V1_UPDATE_CHECK_HEADERS = [
  { label: 'no version header', headers: {} },
  { label: 'a 1.0.0 app', headers: { 'x-ok-from-version': '1.0.0' } },
  { label: 'a 1.0.0-beta.0 app', headers: { 'x-ok-from-version': '1.0.0-beta.0' } },
  { label: 'the last v0', headers: { 'x-ok-from-version': OFFER.minimum } },
] as const;

const V0_CHANNELS = [
  {
    channel: 'stable',
    manifests: STABLE_MANIFESTS,
    serves: FEEDS_AT_MINIMUM.stable,
    gated: V1_STABLE,
  },
  { channel: 'beta', manifests: BETA_MANIFESTS, serves: FEEDS_AT_MINIMUM.beta, gated: V1_BETA },
  {
    channel: 'beta-product',
    manifests: BETA_PRODUCT_MANIFESTS,
    serves: FEEDS_AT_MINIMUM.betaProduct,
    gated: V1_BETA_PRODUCT,
  },
] as const;

const DOWNLOADS_WHILE_GATED = [
  {
    channel: 'stable',
    file: `OpenKnowledge-${FEEDS_AT_MINIMUM.stable}-arm64-mac.zip`,
    artifactType: 'zip',
    toVersion: FEEDS_AT_MINIMUM.stable,
    fromVersion: OFFER.earlierRelease,
    gated: V1_STABLE,
  },
  {
    channel: 'stable',
    file: 'OpenKnowledge-Setup-x64.exe',
    artifactType: 'exe',
    toVersion: FEEDS_AT_MINIMUM.stable,
    fromVersion: OFFER.earlierRelease,
    gated: V1_STABLE,
  },
  {
    channel: 'beta',
    file: `OpenKnowledge-${FEEDS_AT_MINIMUM.beta}-arm64-mac.zip`,
    artifactType: 'zip',
    toVersion: FEEDS_AT_MINIMUM.beta,
    fromVersion: OFFER.betaFeedBelow,
    gated: V1_BETA,
  },
  {
    channel: 'beta',
    file: 'OpenKnowledge-arm64.deb',
    artifactType: 'deb',
    toVersion: FEEDS_AT_MINIMUM.beta,
    fromVersion: OFFER.betaFeedBelow,
    gated: V1_BETA,
  },
  {
    channel: 'beta-product',
    file: `OpenKnowledge-Beta-${FEEDS_AT_MINIMUM.betaProduct}-arm64-mac.zip`,
    artifactType: 'zip',
    toVersion: FEEDS_AT_MINIMUM.betaProduct,
    fromVersion: OFFER.betaFeedBelow,
    gated: V1_BETA_PRODUCT,
  },
  {
    channel: 'beta-product',
    file: 'OpenKnowledge-Beta-x86_64.rpm',
    artifactType: 'rpm',
    toVersion: FEEDS_AT_MINIMUM.betaProduct,
    fromVersion: OFFER.betaFeedBelow,
    gated: V1_BETA_PRODUCT,
  },
  {
    channel: 'v1-stable',
    file: 'OpenKnowledge-1.0.0-arm64-mac.zip',
    artifactType: 'zip',
    toVersion: '1.0.0',
    fromVersion: OFFER.minimum,
    gated: V1_STABLE,
  },
  {
    channel: 'v1-beta',
    file: 'OpenKnowledge-1.0.0-beta.2-arm64-mac.zip',
    artifactType: 'zip',
    toVersion: '1.0.0-beta.2',
    fromVersion: OFFER.minimum,
    gated: V1_BETA,
  },
  {
    channel: 'v1-beta-product',
    file: 'OpenKnowledge-Beta-1.0.0-beta.2-arm64-mac.zip',
    artifactType: 'zip',
    toVersion: '1.0.0-beta.2',
    fromVersion: OFFER.minimum,
    gated: V1_BETA_PRODUCT,
  },
] as const;

async function expectOfferGateOn({
  channel,
  macManifest,
}: {
  channel: string;
  macManifest: string;
}): Promise<void> {
  expect(answerOf(await head(channel, [macManifest])), `the gate is on for ${channel}`).toEqual(
    WITHHELD,
  );
}

describe('requests the 1.0 offer gate leaves as they were', () => {
  test.for(
    V1_CHANNELS.flatMap((v1) =>
      V1_UPDATE_CHECK_HEADERS.flatMap((header) =>
        PUBLICATION_STATES.map((publication) => ({ v1, ...header, ...publication })),
      ),
    ),
  )(
    '$v1.channel answers a GET of its manifest from $label as before the gate (v1 published: $v1Published)',
    async ({ v1, headers, v1Published }) => {
      _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published });
      await expectOfferGateOn(v1);
      expect(answerOf(await call(v1.channel, [v1.macManifest], headers))).toEqual(
        answeredToday({ tag: v1.tag, manifest: v1.macManifest }, { v1Published }),
      );
    },
  );

  test.for(
    V0_CHANNELS.flatMap(({ manifests, ...v0 }) =>
      manifests.map((manifest) => ({ ...v0, manifest })),
    ),
  )(
    '$channel answers a header-less GET and HEAD of $manifest with its v0 release',
    async ({ channel, manifest, serves, gated }) => {
      _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published: true });
      await expectOfferGateOn(gated);
      const v0Release = offered(`v${serves}`, manifest);
      expect(answerOf(await call(channel, [manifest])), 'GET').toEqual(v0Release);
      expect(answerOf(await head(channel, [manifest])), 'HEAD').toEqual(v0Release);
    },
  );

  test.for(DOWNLOADS_WHILE_GATED)(
    '$channel redirects and counts a download of $file from $fromVersion',
    async ({ channel, file, artifactType, toVersion, fromVersion, gated }) => {
      _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published: true });
      await expectOfferGateOn(gated);
      const res = await call(channel, [file], { 'x-ok-from-version': fromVersion });
      expect(answerOf(res)).toEqual(offered(`v${toVersion}`, file));
      expect(_lastCapture).toMatchObject({
        event: 'app_update_downloaded',
        properties: {
          channel,
          artifact_type: artifactType,
          to_version: toVersion,
          from_version: fromVersion,
        },
      });
    },
  );
});

const V0_FEED_KEEPS_SERVING =
  'STOP: installed v0 desktop builds poll /updates/stable, /updates/beta and /updates/beta-product for their updates, and the v0 maintenance line keeps releasing v0.* tags to them, so these channels must keep resolving to v0 releases until the v0 line is retired';

describe('the legacy feeds installed v0 builds poll', () => {
  test.each([
    ...STABLE_MANIFESTS.map((file) => ['stable', file, 'v0.89.18'] as const),
    ...BETA_MANIFESTS.map((file) => ['beta', file, 'v0.89.18-beta.1'] as const),
    ...BETA_PRODUCT_MANIFESTS.map((file) => ['beta-product', file, 'v0.89.18-beta.1'] as const),
    ['stable', 'OpenKnowledge-0.89.18-arm64-mac.zip', 'v0.89.18'],
    ['beta', 'OpenKnowledge-0.89.18-beta.1-arm64-mac.zip', 'v0.89.18-beta.1'],
    ['beta-product', 'OpenKnowledge-Beta-0.89.18-beta.1-arm64-mac.zip', 'v0.89.18-beta.1'],
  ] as const)('/updates/%s/%s still serves the v0 release %s', async (channel, file, tag) => {
    const res = await call(channel, [file]);
    expect(res.status, V0_FEED_KEEPS_SERVING).toBe(302);
    expect(res.headers.get('location'), V0_FEED_KEEPS_SERVING).toBe(
      `${REL}/download/${tag}/${file}`,
    );
  });
});

const V0_UPGRADE_PATH_STAYS =
  'STOP: installed v0 desktop builds probe /updates/v1-stable, /updates/v1-beta and /updates/v1-beta-product with a HEAD request carrying x-ok-from-version, and switch their update feed to that channel when the person opts in. A v0 build reads any 404 as "no v1 yet", so dropping or renaming one of these silently hides the v1 upgrade from every v0 user until the v0 line is retired';

describe('the v1 upgrade path installed v0 builds request', () => {
  test.each([
    ...STABLE_MANIFESTS.map((file) => ['v1-stable', file, 'v1.0.0'] as const),
    ...BETA_MANIFESTS.map((file) => ['v1-beta', file, 'v1.0.0-beta.2'] as const),
    ...BETA_PRODUCT_MANIFESTS.map((file) => ['v1-beta-product', file, 'v1.0.0-beta.2'] as const),
  ] as const)(
    'the upgrade probe of /updates/%s/%s finds the v1 release %s',
    async (channel, file, tag) => {
      _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published: true });
      const res = await head(channel, [file], { 'x-ok-from-version': V1_OFFER_MIN_FROM_VERSION });
      expect(res.status, V0_UPGRADE_PATH_STAYS).toBe(302);
      expect(res.headers.get('location'), V0_UPGRADE_PATH_STAYS).toBe(
        `${REL}/download/${tag}/${file}`,
      );
    },
  );
});

describe('v1-stable offer hold (OK_V1_STABLE_OFFER_HOLD)', () => {
  test.for(
    STABLE_MANIFESTS.flatMap((manifest) => [
      {
        manifest,
        label: 'x-ok-from-version at minimum',
        headers: { 'x-ok-from-version': OFFER.minimum },
      },
      {
        manifest,
        label: 'x-ok-from-version above minimum',
        headers: { 'x-ok-from-version': OFFER.laterRelease },
      },
      {
        manifest,
        label: 'openknowledge-from-version above minimum',
        headers: { 'openknowledge-from-version': OFFER.laterRelease },
      },
      { manifest, label: 'headerless', headers: {} },
    ]),
  )(
    'holds HEAD /updates/v1-stable/$manifest with 404 no-store ($label) without querying GitHub',
    async ({ manifest, headers }) => {
      vi.stubEnv('OK_V1_STABLE_OFFER_HOLD', '1');
      _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published: true });
      expect(answerOf(await head('v1-stable', [manifest], headers))).toEqual(WITHHELD);
      expect(_releasesRequests).toBe(0);
    },
  );

  test('returns 404 no-store (never cacheable dormant 404) when held before v1 is published', async () => {
    vi.stubEnv('OK_V1_STABLE_OFFER_HOLD', '1');
    _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published: false });
    expect(
      answerOf(
        await head('v1-stable', ['latest-mac.yml'], { 'x-ok-from-version': OFFER.laterRelease }),
      ),
    ).toEqual(WITHHELD);
    expect(_releasesRequests).toBe(0);
  });

  test('holds v1-stable HEAD even when the paired v0 feed is below the offer minimum', async () => {
    vi.stubEnv('OK_V1_STABLE_OFFER_HOLD', '1');
    _releasesPayload = releasesServing(FEEDS_BELOW_MINIMUM, { v1Published: true });
    expect(
      answerOf(
        await head('v1-stable', ['latest-mac.yml'], { 'x-ok-from-version': OFFER.laterRelease }),
      ),
    ).toEqual(WITHHELD);
  });

  test.each([undefined, '', '0', 'true', '1 '] as const)(
    'leaves v1-stable open when OK_V1_STABLE_OFFER_HOLD=%j',
    async (value) => {
      vi.stubEnv('OK_V1_STABLE_OFFER_HOLD', value);
      _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published: true });
      expect(
        answerOf(
          await head('v1-stable', ['latest-mac.yml'], { 'x-ok-from-version': OFFER.laterRelease }),
        ),
      ).toEqual(offered('v1.0.0', 'latest-mac.yml'));
    },
  );

  test('leaves GET v1-stable, non-manifest HEADs, v0 feeds, and v1-beta channels unaffected while held', async () => {
    vi.stubEnv('OK_V1_STABLE_OFFER_HOLD', '1');
    _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published: true });
    const eligible = { 'x-ok-from-version': OFFER.laterRelease };

    for (const manifest of STABLE_MANIFESTS) {
      expect(
        answerOf(await call('v1-stable', [manifest], eligible)),
        `GET v1-stable/${manifest}`,
      ).toEqual(offered('v1.0.0', manifest));
      expect(answerOf(await head('stable', [manifest])), `HEAD stable/${manifest}`).toEqual(
        offered(`v${FEEDS_AT_MINIMUM.stable}`, manifest),
      );
    }

    expect(
      answerOf(await head('v1-stable', ['OpenKnowledge-1.0.0-arm64-mac.zip'], eligible)),
      'HEAD v1-stable artifact',
    ).toEqual(offered('v1.0.0', 'OpenKnowledge-1.0.0-arm64-mac.zip'));

    expect(
      answerOf(await call('v1-stable', ['OpenKnowledge-1.0.0-arm64-mac.zip'], eligible)),
      'GET v1-stable artifact',
    ).toEqual(offered('v1.0.0', 'OpenKnowledge-1.0.0-arm64-mac.zip'));

    expect(answerOf(await head('v1-beta', ['beta-mac.yml'], eligible)), 'HEAD v1-beta').toEqual(
      offered('v1.0.0-beta.2', 'beta-mac.yml'),
    );
    expect(
      answerOf(await head('v1-beta-product', ['beta-product-mac.yml'], eligible)),
      'HEAD v1-beta-product',
    ).toEqual(offered('v1.0.0-beta.2', 'beta-product-mac.yml'));
  });

  test('valid openknowledge-v1-offer-preview bypasses the hold while still enforcing the minimum-version offer gate', async () => {
    vi.stubEnv('OK_V1_STABLE_OFFER_HOLD', '1');
    vi.stubEnv('OK_V1_OFFER_PREVIEW_TOKEN', 'preview-secret-token');
    _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published: true });

    expect(
      answerOf(
        await head('v1-stable', ['latest-mac.yml'], {
          'x-ok-from-version': OFFER.laterRelease,
          'openknowledge-v1-offer-preview': 'preview-secret-token',
        }),
      ),
      'valid preview token + eligible caller',
    ).toEqual(offered('v1.0.0', 'latest-mac.yml'));

    expect(
      answerOf(
        await head('v1-stable', ['latest-mac.yml'], {
          'openknowledge-v1-offer-preview': 'preview-secret-token',
        }),
      ),
      'valid preview token + headerless caller still withheld by minimum gate',
    ).toEqual(WITHHELD);

    expect(
      answerOf(
        await head('v1-stable', ['latest-mac.yml'], {
          'x-ok-from-version': OFFER.earlierRelease,
          'openknowledge-v1-offer-preview': 'preview-secret-token',
        }),
      ),
      'valid preview token + below-minimum caller still withheld by minimum gate',
    ).toEqual(WITHHELD);
  });

  test.for(STABLE_MANIFESTS)(
    'holds HEAD /updates/v1-stable/%s for an eligible caller without a preview header while a preview token is configured',
    async (manifest) => {
      vi.stubEnv('OK_V1_STABLE_OFFER_HOLD', '1');
      vi.stubEnv('OK_V1_OFFER_PREVIEW_TOKEN', 'preview-secret-token');
      _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published: true });

      expect(
        answerOf(await head('v1-stable', [manifest], { 'x-ok-from-version': OFFER.laterRelease })),
      ).toEqual(WITHHELD);
    },
  );

  test('a configured preview token padded with whitespace still matches the trimmed header', async () => {
    vi.stubEnv('OK_V1_STABLE_OFFER_HOLD', '1');
    vi.stubEnv('OK_V1_OFFER_PREVIEW_TOKEN', '  preview-secret-token \n');
    _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published: true });

    expect(
      answerOf(
        await head('v1-stable', ['latest-mac.yml'], {
          'x-ok-from-version': OFFER.laterRelease,
          'openknowledge-v1-offer-preview': 'preview-secret-token',
        }),
      ),
    ).toEqual(offered('v1.0.0', 'latest-mac.yml'));
  });

  test.for([
    {
      label: 'wrong same-length token',
      configured: 'preview-secret-token',
      provided: 'preview-secret-tokeX',
    },
    {
      label: 'shorter prefix token',
      configured: 'preview-secret-token',
      provided: 'preview-secret',
    },
    { label: 'same char length different UTF-8 byte length', configured: 'aaaa', provided: 'éééé' },
    { label: 'empty provided header', configured: 'preview-secret-token', provided: '' },
    { label: 'preview env unset with header sent', configured: undefined, provided: 'anything' },
    { label: 'preview env empty with empty header', configured: '', provided: '' },
    { label: 'preview env whitespace-only', configured: '   ', provided: '   ' },
  ] as const)(
    'rejects invalid preview token ($label) and keeps the hold active',
    async ({ configured, provided }) => {
      vi.stubEnv('OK_V1_STABLE_OFFER_HOLD', '1');
      vi.stubEnv('OK_V1_OFFER_PREVIEW_TOKEN', configured);
      _releasesPayload = releasesServing(FEEDS_AT_MINIMUM, { v1Published: true });

      expect(
        answerOf(
          await head('v1-stable', ['latest-mac.yml'], {
            'x-ok-from-version': OFFER.laterRelease,
            'openknowledge-v1-offer-preview': provided,
          }),
        ),
      ).toEqual(WITHHELD);
    },
  );
});
