// biome-ignore-all format: fixture cases keep one diagnostic per marked line
// FIXTURE — drives `no-hand-written-api-path.uncached.test.mjs` via shell-out to oxlint.
// Not part of the main lint: `__fixtures__/` is in `oxlint.config.ts#ignorePatterns`, and
// `__fixtures__/oxlint.fixtures.json` re-enables the rules for the test.
//
// Positive cases (one per line, each marked `p` with its branch): a string or template literal
// that spells a whole operation path from the published API documents, or a concrete
// `/internal/v1/` route. Negative cases (marked `n`): wildcards, prefixes, prefix tests, paths no
// document publishes, other path families, types and a full URL.

declare const brainId: string;
declare const projectId: string;
declare const resource: string;
declare const pathname: string;

// === Positive cases — must fire ===

export const pFetch = () => fetch('/v1/me'); // p public a published path
export const pTemplate = () => fetch(`/v1/brains/${brainId}`); // p public an interpolated parameter
export const pQuery = '/v1/me?view=full'; // p public a query string after the path
export const pCompare = pathname === '/v1/workspaces'; // p public a router predicate
export const pHono = '/v1/brains/:brainId'; // p public a router parameter
export const pTemplated = '/v1/brains/{brainId}'; // p public an OpenAPI template
export const pBase = (origin: string) => `${origin}/v1/brains/${brainId}/uploads`; // p public an interpolated base before a published path
export const pTransfer = '/v1/brains/{brainId}/imports/{importId}/seal'; // p public a published file-transfer path
export const pInternal = '/internal/v1/brain-status'; // p internal a concrete route
export const pInternalQuery = `/internal/v1/document-entry?${new URLSearchParams({ a: 'b' })}`; // p internal a query built on the route
export const pInternalParameter = `/internal/v1/brains/${projectId}`; // p internal an interpolated parameter

// === Negative cases — must NOT fire ===

export const nWildcard = '/v1/brains/*'; // n a wildcard mount
export const nPrefix = '/v1/'; // n the public prefix
export const nInternalPrefix = '/internal/v1/brains/'; // n an internal prefix
export const nPrefixTest = pathname.startsWith('/v1/brains/{brainId}'); // n a prefix test
export const nUnpublished = '/v1/not-a-route'; // n a path no document publishes
export const nTrailing = '/v1/me/'; // n a trailing slash, an empty last segment
export const nInterpolatedLiteral = `/v1/${resource}`; // n an interpolation where the documents have a fixed segment
export const nOtherFamily = '/api/config'; // n the brain /api family
export const nOtherVersion = '/v2/me'; // n another version
export const nGlued = `/v1/workspaces/{workspaceId}${resource}`; // n an interpolation joined to a segment
export const nBaseUnpublished = (origin: string) => `${origin}/v1/not-a-route`; // n an interpolated base before a path no document publishes
export const nAbsolute = 'https://example.com/v1/me'; // n a full URL
export type NType = '/v1/me'; // n a type
