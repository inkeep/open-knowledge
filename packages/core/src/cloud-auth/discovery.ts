import { DEV_LOOPBACK_HOSTS } from '../cloud-brain-url.ts';
import type { FetchLike } from '../constants/cloud.ts';
import { ISOLATED_PROFILE } from '../constants/isolated-profile.ts';
import { CLOUD_BASE_URL } from '../constants/origins.ts';
import { CloudAuthError } from './errors.ts';

export type { FetchLike };

const PREVIEW_CONTROL_PLANE_ISSUER = 'https://ok-cloud-control-plane.preview.inkeep.com/auth';

/** STOP: legacy workers.dev origins only; an origin absent here has no built-in issuer and fails `discovery-failed`. */
export const KNOWN_ISSUERS: Readonly<Record<string, string>> = Object.freeze({
  'https://ok-cloud-text-pilot.openknowledge-pilot.workers.dev': PREVIEW_CONTROL_PLANE_ISSUER,
  'https://openknowledge-app.openknowledge-pilot.workers.dev': PREVIEW_CONTROL_PLANE_ISSUER,
});

const TRUSTED_ISSUER_HOSTS: readonly string[] = Object.freeze(['inkeep.com']);

const DISCOVERY_TIMEOUT_MS = 10_000;

/** STOP: `parseCloudBrainUrl`'s rule — https, or http only on loopback; a plaintext issuer is refused, never prompted. */
function isSecureTransportUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (ISOLATED_PROFILE)
    return url.origin === ISOLATED_PROFILE.cloudOrigin && !url.username && !url.password;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && DEV_LOOPBACK_HOSTS.has(url.hostname);
}

export interface IssuerMetadata {
  readonly issuer: string;
  /** STOP: RFC 9207 - the issuer string exactly as the authorization server declared it, never normalized, because it is the only value an `iss` callback parameter may be compared against. `issuer` above is the trimmed form the credential store is keyed on. */
  readonly declaredIssuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint: string | null;
  readonly authorizationResponseIssParameterSupported: boolean;
}

export type DiscoveryResult = {
  readonly issuer: string;
  readonly metadata: IssuerMetadata;
} & (
  | { readonly issuerTrusted: true; readonly apiResource: string }
  | { readonly issuerTrusted: false; readonly apiResource: null }
);

export interface DiscoveryDeps {
  readonly fetchImpl?: FetchLike;
  readonly env?: Record<string, string | undefined>;
}

function trimTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

function protectedResourceMetadataUrl(resource: string): string {
  const url = new URL(resource);
  const path = url.pathname === '/' ? '' : url.pathname;
  return `${url.origin}/.well-known/oauth-protected-resource${path}`;
}

function envIssuer(env: Record<string, string | undefined>): string | null {
  if (ISOLATED_PROFILE) return null;
  const raw = env.OK_CLOUD_ISSUER?.trim();
  return raw && raw.length > 0 ? raw : null;
}

export function isTrustedIssuer(
  issuer: string,
  env: Record<string, string | undefined> = {},
): boolean {
  if (ISOLATED_PROFILE) return issuer === `${ISOLATED_PROFILE.cloudOrigin}/auth`;
  const override = envIssuer(env);
  if (override && trimTrailingSlash(issuer) === trimTrailingSlash(override)) return true;
  if (issuer === `${CLOUD_BASE_URL}/auth`) return true;

  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;

  const host = url.hostname.toLowerCase();
  return TRUSTED_ISSUER_HOSTS.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function trustedApiResource(
  resource: string,
  issuer: string,
  env: Record<string, string | undefined>,
): string | null {
  if (!isSecureTransportUrl(resource) || !isTrustedIssuer(issuer, env)) return null;
  const origin = new URL(resource).origin;
  const issuerOrigin = new URL(issuer).origin;
  if (origin === issuerOrigin) return `${origin}/v1`;
  if (issuerOrigin === CLOUD_BASE_URL) return null;

  const configuredIssuer = envIssuer(env);
  const configuredPair =
    configuredIssuer &&
    trimTrailingSlash(configuredIssuer) === issuer &&
    URL.parse(env.OK_CLOUD_ORIGIN?.trim() ?? '')?.origin === origin;
  if (KNOWN_ISSUERS[origin] === issuer || configuredPair) return `${issuerOrigin}/v1`;
  return null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

async function readJson(
  fetchImpl: FetchLike,
  url: string,
  optional = false,
): Promise<Record<string, unknown> | null> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { accept: 'application/json' },
      ...(ISOLATED_PROFILE ? { redirect: 'error' } : {}),
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
  } catch {
    if (optional) return null;
    throw new CloudAuthError(
      'cloud-unreachable',
      `Could not reach ${new URL(url).origin}. Check your internet connection and try again.`,
      { unreachable: true },
    );
  }
  if (!response.ok) return null;
  try {
    const body: unknown = await response.json();
    return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function resolveIssuer(brainUrl: string, deps: DiscoveryDeps): Promise<string> {
  if (ISOLATED_PROFILE && !isSecureTransportUrl(brainUrl))
    throw new CloudAuthError('discovery-failed', 'This resource belongs to another deployment.');
  const env = deps.env ?? {};
  const override = envIssuer(env);
  if (override) return override;

  const fetchImpl = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
  const origin = new URL(brainUrl).origin;
  const fallback = KNOWN_ISSUERS[origin];
  const metadata = await readJson(
    fetchImpl,
    protectedResourceMetadataUrl(brainUrl),
    fallback !== undefined,
  );
  if (metadata) {
    /** STOP: RFC 9728 §3.3 — `resource` must equal the identifier it was fetched under, or nothing here may be used. */
    const declaredResource = asString(metadata.resource);
    if (declaredResource !== brainUrl)
      throw new CloudAuthError(
        'discovery-failed',
        `The protected-resource document at ${brainUrl} describes a different resource.`,
      );

    const servers = metadata.authorization_servers;
    const first = Array.isArray(servers) ? asString(servers[0]) : null;
    if (first) {
      if (!isSecureTransportUrl(first))
        throw new CloudAuthError(
          'discovery-failed',
          `The authorization server published for ${brainUrl} is not an https URL.`,
        );
      return first;
    }
  }

  if (fallback) return fallback;

  throw new CloudAuthError(
    'discovery-failed',
    `No authorization server is published for ${origin} and no built-in issuer is known for it.`,
  );
}

export async function fetchIssuerMetadata(
  issuer: string,
  deps: DiscoveryDeps,
): Promise<IssuerMetadata> {
  const fetchImpl = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
  if (!isSecureTransportUrl(issuer))
    throw new CloudAuthError(
      'discovery-failed',
      `Authorization server ${issuer} is not reachable over https.`,
    );
  const document = await readJson(
    fetchImpl,
    `${trimTrailingSlash(issuer)}/.well-known/openid-configuration`,
  );
  if (document === null) {
    throw new CloudAuthError(
      'discovery-failed',
      `OpenID configuration could not be read from ${issuer}.`,
    );
  }

  const declaredIssuer = asString(document.issuer);
  if (declaredIssuer !== issuer) {
    throw new CloudAuthError(
      'discovery-failed',
      `OpenID configuration at ${issuer} declares a different issuer.`,
    );
  }

  const authorizationEndpoint = asString(document.authorization_endpoint);
  const tokenEndpoint = asString(document.token_endpoint);
  if (!authorizationEndpoint || !tokenEndpoint) {
    throw new CloudAuthError(
      'discovery-failed',
      `OpenID configuration at ${issuer} is missing an authorization or token endpoint.`,
    );
  }

  const revocationEndpoint = asString(document.revocation_endpoint);
  for (const endpoint of [authorizationEndpoint, tokenEndpoint, revocationEndpoint]) {
    if (endpoint === null) continue;
    if (!isSecureTransportUrl(endpoint))
      throw new CloudAuthError(
        'discovery-failed',
        `OpenID configuration at ${issuer} publishes an endpoint that is not reachable over https.`,
      );
  }

  const challengeMethods = document.code_challenge_methods_supported;
  const supportsS256 = Array.isArray(challengeMethods) && challengeMethods.includes('S256');
  if (!supportsS256) {
    throw new CloudAuthError(
      'discovery-failed',
      `Authorization server ${issuer} does not advertise PKCE with S256.`,
    );
  }

  return {
    issuer: trimTrailingSlash(declaredIssuer),
    declaredIssuer,
    authorizationEndpoint,
    tokenEndpoint,
    revocationEndpoint,
    authorizationResponseIssParameterSupported:
      document.authorization_response_iss_parameter_supported === true,
  };
}

export async function discoverIssuer(
  brainUrl: string,
  deps: DiscoveryDeps = {},
): Promise<DiscoveryResult> {
  const issuer = await resolveIssuer(brainUrl, deps);
  const metadata = await fetchIssuerMetadata(issuer, deps);
  const apiResource = trustedApiResource(brainUrl, metadata.issuer, deps.env ?? {});
  return apiResource === null
    ? { issuer: metadata.issuer, metadata, issuerTrusted: false, apiResource }
    : { issuer: metadata.issuer, metadata, issuerTrusted: true, apiResource };
}
