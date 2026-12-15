import { describe, expect, it, vi } from 'vitest';
import { CLOUD_RELEASE_PATH } from '../constants/cloud.ts';
import {
  discoverIssuer,
  fetchIssuerMetadata,
  isTrustedIssuer,
  KNOWN_ISSUERS,
  resolveIssuer,
} from './discovery.ts';
import { isCloudUnreachableError } from './errors.ts';

const LEGACY_ORIGIN = 'https://ok-cloud-text-pilot.openknowledge-pilot.workers.dev';
const LEGACY_MCP = `${LEGACY_ORIGIN}/mcp`;
const LEGACY_ISSUER = KNOWN_ISSUERS[LEGACY_ORIGIN] as string;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function openidDocument(issuer: string, overrides: Record<string, unknown> = {}) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth2/authorize`,
    token_endpoint: `${issuer}/oauth2/token`,
    registration_endpoint: `${issuer}/oauth2/register`,
    revocation_endpoint: `${issuer}/oauth2/revoke`,
    code_challenge_methods_supported: ['S256'],
    ...overrides,
  };
}

describe('resolveIssuer', () => {
  it('reads authorization_servers[0] from protected-resource metadata', async () => {
    const issuer = await resolveIssuer(LEGACY_MCP, {
      fetchImpl: (url) => {
        expect(url).toBe(`${LEGACY_ORIGIN}/.well-known/oauth-protected-resource/mcp`);
        return Promise.resolve(
          jsonResponse({
            resource: LEGACY_MCP,
            authorization_servers: ['https://discovered.preview.inkeep.com/auth'],
          }),
        );
      },
    });
    expect(issuer).toBe('https://discovered.preview.inkeep.com/auth');
  });

  it('falls back to the built-in map when the route is not deployed', async () => {
    const issuer = await resolveIssuer(LEGACY_MCP, {
      fetchImpl: () => Promise.resolve(new Response('Not found', { status: 404 })),
    });
    expect(issuer).toBe(LEGACY_ISSUER);
  });

  it('falls back to the built-in map when the worker answers 401', async () => {
    const issuer = await resolveIssuer(LEGACY_MCP, {
      fetchImpl: () =>
        Promise.resolve(new Response('Project authentication required', { status: 401 })),
    });
    expect(issuer).toBe(LEGACY_ISSUER);
  });

  it('falls back to the built-in map when the network fails', async () => {
    const issuer = await resolveIssuer(LEGACY_MCP, {
      fetchImpl: () => Promise.reject(new Error('ECONNREFUSED')),
    });
    expect(issuer).toBe(LEGACY_ISSUER);
  });

  it('prefers the OK_CLOUD_ISSUER override without any network call', async () => {
    const issuer = await resolveIssuer('https://other.example.com/projects/x', {
      env: { OK_CLOUD_ISSUER: ' http://127.0.0.1:8787/auth/ ' },
      fetchImpl: () => Promise.reject(new Error('should not be called')),
    });
    expect(issuer).toBe('http://127.0.0.1:8787/auth/');
  });

  it('fails when nothing is published and the origin is unknown', async () => {
    await expect(
      resolveIssuer('https://unknown.example.com/projects/x', {
        fetchImpl: () => Promise.resolve(new Response('', { status: 404 })),
      }),
    ).rejects.toMatchObject({ code: 'discovery-failed' });
  });

  it('refuses a protected-resource document whose resource is not the MCP endpoint', async () => {
    await expect(
      resolveIssuer(LEGACY_MCP, {
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse({
              resource: `${LEGACY_ORIGIN}/projects/99999999-2222-3333-4444-555555555555`,
              authorization_servers: ['https://attacker.example.com/auth'],
            }),
          ),
      }),
    ).rejects.toMatchObject({ code: 'discovery-failed' });
  });

  it('refuses a protected-resource document that publishes no resource at all', async () => {
    await expect(
      resolveIssuer(LEGACY_MCP, {
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse({ authorization_servers: ['https://attacker.example.com/auth'] }),
          ),
      }),
    ).rejects.toMatchObject({ code: 'discovery-failed' });
  });

  it('refuses a resource that differs only by a trailing slash', async () => {
    await expect(
      resolveIssuer(LEGACY_MCP, {
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse({
              resource: `${LEGACY_MCP}/`,
              authorization_servers: ['https://discovered.preview.inkeep.com/auth'],
            }),
          ),
      }),
    ).rejects.toMatchObject({ code: 'discovery-failed' });
  });

  it('refuses a plaintext authorization server off loopback', async () => {
    await expect(
      resolveIssuer(LEGACY_MCP, {
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse({
              resource: LEGACY_MCP,
              authorization_servers: ['http://attacker.example.com/auth'],
            }),
          ),
      }),
    ).rejects.toMatchObject({ code: 'discovery-failed' });
  });

  it('admits a loopback authorization server for the smoke rig', async () => {
    const brain = 'http://127.0.0.1:8787/mcp';
    const issuer = await resolveIssuer(brain, {
      fetchImpl: () =>
        Promise.resolve(
          jsonResponse({
            resource: brain,
            authorization_servers: ['http://127.0.0.1:8788/auth'],
          }),
        ),
    });
    expect(issuer).toBe('http://127.0.0.1:8788/auth');
  });

  it('passes a bounded deadline to the protected-resource request', async () => {
    let signal: unknown;
    await resolveIssuer(LEGACY_MCP, {
      fetchImpl: (_url, init) => {
        signal = init?.signal;
        return Promise.resolve(
          jsonResponse({ resource: LEGACY_MCP, authorization_servers: [LEGACY_ISSUER] }),
        );
      },
    });
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

describe('resolveIssuer Cloud release check', () => {
  const releaseAt = (release: unknown) => (url: string) =>
    Promise.resolve(
      url === `${LEGACY_ORIGIN}${CLOUD_RELEASE_PATH}`
        ? jsonResponse(release)
        : jsonResponse({ resource: LEGACY_MCP, authorization_servers: [LEGACY_ISSUER] }),
    );

  const asRelease = async <T>(version: string | undefined, run: () => Promise<T>): Promise<T> => {
    const previous = process.env.OK_RELEASE_VERSION;
    if (version === undefined) delete process.env.OK_RELEASE_VERSION;
    else process.env.OK_RELEASE_VERSION = version;
    try {
      return await run();
    } finally {
      if (previous === undefined) delete process.env.OK_RELEASE_VERSION;
      else process.env.OK_RELEASE_VERSION = previous;
    }
  };
  const floor = { buildSha: 'abc', minAppVersion: '0.85.0' };

  it('signs in an app older than the Cloud floor; its agents fall back to the hosted Cloud MCP', async () => {
    const issuer = await asRelease('0.84.2', () =>
      resolveIssuer(LEGACY_MCP, { fetchImpl: releaseAt(floor) }),
    );
    expect(issuer).toBe(LEGACY_ISSUER);
  });

  it.each([
    ['a release at the minimum', '0.85.0'],
    ['a development build', undefined],
  ])('resolves for %s', async (_label, version) => {
    const issuer = await asRelease(version, () =>
      resolveIssuer(LEGACY_MCP, { fetchImpl: releaseAt(floor) }),
    );
    expect(issuer).toBe(LEGACY_ISSUER);
  });

  it('resolves against a Cloud from before the minimum app version existed', async () => {
    const issuer = await asRelease('0.84.2', () =>
      resolveIssuer(LEGACY_MCP, {
        fetchImpl: releaseAt({ buildSha: 'abc', apiVersion: 1, minClientApiVersion: 1 }),
      }),
    );
    expect(issuer).toBe(LEGACY_ISSUER);
  });
});

describe('KNOWN_ISSUERS', () => {
  it('maps only the two legacy workers.dev origins, never a production origin', () => {
    expect(Object.keys(KNOWN_ISSUERS).sort()).toEqual([
      'https://ok-cloud-text-pilot.openknowledge-pilot.workers.dev',
      'https://openknowledge-app.openknowledge-pilot.workers.dev',
    ]);
  });

  it('treats an origin outside the legacy origin map as a connection failure, not a fallback', async () => {
    await expect(
      resolveIssuer('https://app.openknowledge.com/projects/11111111-2222-3333-4444-555555555555', {
        fetchImpl: () => Promise.reject(new Error('ECONNREFUSED')),
      }),
    ).rejects.toMatchObject({ code: 'cloud-unreachable' });
  });
});

describe('isTrustedIssuer', () => {
  it('trusts only the exact first-party app issuer', () => {
    expect(isTrustedIssuer('https://app.openknowledge.com/auth')).toBe(true);
    for (const issuer of [
      'http://app.openknowledge.com/auth',
      'https://openknowledge.com/auth',
      'https://other.openknowledge.com/auth',
      'https://sub.app.openknowledge.com/auth',
      'https://app.openknowledge.com.evil.example/auth',
      'https://app.openknowledge.com:8443/auth',
      'https://user:secret@app.openknowledge.com/auth',
      'https://app.openknowledge.com/other',
      'https://app.openknowledge.com/auth/other',
      'https://app.openknowledge.com/auth?issuer=other',
      'https://app.openknowledge.com/auth#other',
    ])
      expect(isTrustedIssuer(issuer), issuer).toBe(false);
  });

  it('preserves exact custom override trust alongside the first-party issuer', () => {
    const env = { OK_CLOUD_ISSUER: ' https://custom.example/auth/ ' };
    expect(isTrustedIssuer('https://custom.example/auth', env)).toBe(true);
    expect(isTrustedIssuer('https://custom.example/other', env)).toBe(false);
    expect(isTrustedIssuer('https://app.openknowledge.com/auth', env)).toBe(true);
  });
  it('trusts the Inkeep host family', () => {
    expect(isTrustedIssuer('https://auth.region.inkeep.com/auth')).toBe(true);
    expect(isTrustedIssuer('https://control.inkeep.com/auth')).toBe(true);
    expect(isTrustedIssuer('https://inkeep.com/auth')).toBe(true);
  });

  it('does not trust look-alike hosts or plain http', () => {
    expect(isTrustedIssuer('https://inkeep.com.evil.example/auth')).toBe(false);
    expect(isTrustedIssuer('https://notinkeep.com/auth')).toBe(false);
    expect(isTrustedIssuer('http://cp.inkeep.com/auth')).toBe(false);
    expect(isTrustedIssuer('https://attacker.example.com/auth')).toBe(false);
  });

  it('trusts the configured dev issuer exactly', () => {
    const env = { OK_CLOUD_ISSUER: 'http://127.0.0.1:8787/auth' };
    expect(isTrustedIssuer('http://127.0.0.1:8787/auth', env)).toBe(true);
    expect(isTrustedIssuer('http://127.0.0.1:9999/auth', env)).toBe(false);
  });
});

describe('fetchIssuerMetadata', () => {
  const issuer = 'https://control.inkeep.com/auth';

  it('reads the endpoints it needs', async () => {
    const metadata = await fetchIssuerMetadata(issuer, {
      fetchImpl: () => Promise.resolve(jsonResponse(openidDocument(issuer))),
    });
    expect(metadata).toEqual({
      issuer,
      declaredIssuer: issuer,
      authorizationEndpoint: `${issuer}/oauth2/authorize`,
      tokenEndpoint: `${issuer}/oauth2/token`,
      revocationEndpoint: `${issuer}/oauth2/revoke`,
      authorizationResponseIssParameterSupported: false,
    });
  });

  it.each([
    [true, true],
    [false, false],
    [null, false],
  ])(
    'reads authorization_response_iss_parameter_supported %s as %s',
    async (declared, expected) => {
      const overrides =
        declared === null ? {} : { authorization_response_iss_parameter_supported: declared };
      const metadata = await fetchIssuerMetadata(issuer, {
        fetchImpl: () => Promise.resolve(jsonResponse(openidDocument(issuer, overrides))),
      });
      expect(metadata.authorizationResponseIssParameterSupported).toBe(expected);
    },
  );

  it('rejects a document whose issuer differs only by a trailing slash', async () => {
    await expect(
      fetchIssuerMetadata(issuer, {
        fetchImpl: () => Promise.resolve(jsonResponse(openidDocument(`${issuer}/`))),
      }),
    ).rejects.toMatchObject({ code: 'discovery-failed' });
  });

  it('rejects a document whose issuer does not match', async () => {
    await expect(
      fetchIssuerMetadata(issuer, {
        fetchImpl: () =>
          Promise.resolve(jsonResponse(openidDocument('https://elsewhere.example.com'))),
      }),
    ).rejects.toMatchObject({ code: 'discovery-failed' });
  });

  it('rejects an authorization server without S256 PKCE', async () => {
    await expect(
      fetchIssuerMetadata(issuer, {
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse(openidDocument(issuer, { code_challenge_methods_supported: ['plain'] })),
          ),
      }),
    ).rejects.toMatchObject({ code: 'discovery-failed' });
  });

  it('refuses a plaintext issuer before it reads anything from it', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(jsonResponse({})));
    await expect(
      fetchIssuerMetadata('http://cp.attacker.example/auth', { fetchImpl }),
    ).rejects.toMatchObject({ code: 'discovery-failed' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reads a loopback issuer so the smoke rig keeps working', async () => {
    const loopback = 'http://127.0.0.1:8788/auth';
    const metadata = await fetchIssuerMetadata(loopback, {
      fetchImpl: () => Promise.resolve(jsonResponse(openidDocument(loopback))),
    });
    expect(metadata.tokenEndpoint).toBe(`${loopback}/oauth2/token`);
  });

  it('accepts HTTPS endpoints published on a different origin from the issuer', async () => {
    const authOrigin = 'https://login.example.com';
    const metadata = await fetchIssuerMetadata(issuer, {
      fetchImpl: () =>
        Promise.resolve(jsonResponse({ ...openidDocument(`${authOrigin}/auth`), issuer })),
    });
    expect(metadata).toEqual({
      issuer,
      declaredIssuer: issuer,
      authorizationEndpoint: `${authOrigin}/auth/oauth2/authorize`,
      tokenEndpoint: `${authOrigin}/auth/oauth2/token`,
      revocationEndpoint: `${authOrigin}/auth/oauth2/revoke`,
      authorizationResponseIssParameterSupported: false,
    });
  });

  it.each(['authorization_endpoint', 'token_endpoint', 'revocation_endpoint'])(
    'refuses a plaintext %s on a different origin',
    async (field) => {
      await expect(
        fetchIssuerMetadata(issuer, {
          fetchImpl: () =>
            Promise.resolve(
              jsonResponse(openidDocument(issuer, { [field]: 'http://login.example.com/auth' })),
            ),
        }),
      ).rejects.toMatchObject({ code: 'discovery-failed' });
    },
  );

  it('refuses a plaintext token endpoint on the issuer host', async () => {
    await expect(
      fetchIssuerMetadata(issuer, {
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse(
              openidDocument(issuer, {
                token_endpoint: 'http://control.inkeep.com/oauth2/token',
              }),
            ),
          ),
      }),
    ).rejects.toMatchObject({ code: 'discovery-failed' });
  });
});

describe('discoverIssuer', () => {
  it('discovers the app issuer as trusted for a hosted client without an override', async () => {
    const issuer = 'https://app.openknowledge.com/auth';
    const mcp = 'https://app.openknowledge.com/mcp';
    const result = await discoverIssuer(mcp, {
      fetchImpl: (url) =>
        Promise.resolve(
          url.includes('oauth-protected-resource')
            ? jsonResponse({ resource: mcp, authorization_servers: [issuer] })
            : jsonResponse(openidDocument(issuer)),
        ),
    });
    expect(result).toMatchObject({
      issuer,
      issuerTrusted: true,
      apiResource: 'https://app.openknowledge.com/v1',
    });
  });
  it.each([
    'https://unrelated.example',
    'https://app.openknowledge.com:8443',
    'https://app.openknowledge.com.example',
  ])('refuses the production issuer for %s even with an explicit override', async (origin) => {
    const issuer = 'https://app.openknowledge.com/auth';
    const result = await discoverIssuer(`${origin}/mcp`, {
      env: { OK_CLOUD_ORIGIN: origin, OK_CLOUD_ISSUER: issuer },
      fetchImpl: async () => jsonResponse(openidDocument(issuer)),
    });
    expect(result).toMatchObject({ issuerTrusted: false, apiResource: null });
  });

  it('limits a custom issuer to its configured server when the hosts differ', async () => {
    const issuer = 'https://login.example/auth';
    const origin = 'https://cloud.example';
    const deps = {
      env: { OK_CLOUD_ORIGIN: origin, OK_CLOUD_ISSUER: issuer },
      fetchImpl: async () => jsonResponse(openidDocument(issuer)),
    };
    expect(await discoverIssuer(`${origin}/mcp`, deps)).toMatchObject({
      issuerTrusted: true,
      apiResource: 'https://login.example/v1',
    });
    expect(await discoverIssuer('https://other.example/mcp', deps)).toMatchObject({
      issuerTrusted: false,
      apiResource: null,
    });
  });

  it('classifies an untrusted issuer without failing discovery', async () => {
    const issuer = 'https://attacker.example.com/auth';
    const mcp = 'https://evil.example.com/mcp';
    const result = await discoverIssuer(mcp, {
      fetchImpl: (url) =>
        Promise.resolve(
          url.includes('oauth-protected-resource')
            ? jsonResponse({ resource: mcp, authorization_servers: [issuer] })
            : jsonResponse(openidDocument(issuer)),
        ),
    });
    expect(result.issuer).toBe(issuer);
    expect(result.issuerTrusted).toBe(false);
  });
});

describe('discoverIssuer issuer identity', () => {
  const mcp = 'https://cloud.example/mcp';
  const published = 'https://cloud.example/auth/';
  const discover = (declared: string) => {
    const requested: string[] = [];
    const result = discoverIssuer(mcp, {
      fetchImpl: (url) => {
        requested.push(url);
        return Promise.resolve(
          url.includes('oauth-protected-resource')
            ? jsonResponse({ resource: mcp, authorization_servers: [published] })
            : jsonResponse(openidDocument(declared)),
        );
      },
    });
    return { requested, result };
  };

  it('accepts an issuer declared exactly as the protected resource published it', async () => {
    const { requested, result } = discover(published);
    expect(await result).toMatchObject({
      issuer: 'https://cloud.example/auth',
      metadata: { declaredIssuer: published },
    });
    expect(requested).toEqual([
      'https://cloud.example/.well-known/oauth-protected-resource/mcp',
      'https://cloud.example/auth/.well-known/openid-configuration',
    ]);
  });

  it('refuses an issuer that differs from the published one only by a trailing slash', async () => {
    await expect(discover('https://cloud.example/auth').result).rejects.toMatchObject({
      code: 'discovery-failed',
    });
  });
});

describe('telling an unreachable network apart from a bad answer', () => {
  it('marks discovery that could not reach the issuer as unreachable', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const error = await discoverIssuer(LEGACY_MCP, { fetchImpl }).catch((err: unknown) => err);
    expect(isCloudUnreachableError(error)).toBe(true);
  });

  it('does not mark a malformed issuer document as unreachable', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ unexpected: true }, 404));
    const error = await fetchIssuerMetadata(LEGACY_ISSUER, { fetchImpl }).catch(
      (err: unknown) => err,
    );
    expect(isCloudUnreachableError(error)).toBe(false);
  });
});

it('reports unreachable protected-resource discovery as a connection failure', async () => {
  await expect(
    resolveIssuer('https://cloud.example/mcp', {
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    }),
  ).rejects.toMatchObject({ code: 'cloud-unreachable' });
});

it('reports unreachable issuer discovery as a connection failure', async () => {
  await expect(
    fetchIssuerMetadata('https://issuer.example/auth', {
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    }),
  ).rejects.toMatchObject({ code: 'cloud-unreachable' });
});
