import { isCloudBrainRoot } from './cloud-brain-url.ts';
import { isReservedWorkspaceAlias, RESERVED_WORKSPACE_ALIASES } from './public-api/alias-schema.ts';

const STATIC_ROOTS: ReadonlySet<string> = new Set([
  'app-icon-192.png',
  'app-icon-512.png',
  'app-icon-maskable-512.png',
  'assets',
  'excalidraw-assets',
  'favicon.svg',
  'manifest.webmanifest',
  'offline-sw.js',
]);
const ACCOUNT_PAGES: ReadonlySet<string> = new Set(['agent-connections', 'profile', 'workspaces']);
const PUBLIC_API_ROOTS_BEFORE_ID: ReadonlySet<string> = new Set([
  'brains',
  'invitations',
  'operations',
  'plans',
  'sites',
  'trial-offers',
  'workspaces',
]);
const PUBLIC_API_ROOTS_ENDING_AT_ID: ReadonlySet<string> = new Set(['plans', 'trial-offers']);
const PUBLIC_API_ROOTS_BEFORE_WORD: ReadonlySet<string> = new Set(['me', 'skill-registry']);
const RESOURCE_WORD = /^[a-z][a-z-]*$/;
const LISTED_RESERVED_ROOTS: ReadonlySet<string> = new Set(RESERVED_WORKSPACE_ALIASES);

function runtimeApiRoute(resource: string | undefined): string {
  return resource !== undefined && RESOURCE_WORD.test(resource) ? `/api/${resource}` : '/api';
}

function brainTail(base: string, tail: readonly string[]): string {
  const [first, second] = tail;
  if (first === undefined) return base;
  if (first === '~') return second === 'settings' ? `${base}/~/settings` : `${base}/~`;
  if (first === 'api') return `${base}/api`;
  return `${base}/:path`;
}

function publicApiRoute(parts: readonly string[]): string {
  const [, root, second, third] = parts;
  if (root === undefined || !RESOURCE_WORD.test(root)) return '/v1';
  const base = `/v1/${root}`;
  if (second === undefined) return base;
  if (PUBLIC_API_ROOTS_BEFORE_ID.has(root)) {
    return third !== undefined &&
      RESOURCE_WORD.test(third) &&
      !PUBLIC_API_ROOTS_ENDING_AT_ID.has(root)
      ? `${base}/:id/${third}`
      : `${base}/:id`;
  }
  return PUBLIC_API_ROOTS_BEFORE_WORD.has(root) && RESOURCE_WORD.test(second)
    ? `${base}/${second}`
    : base;
}

function accountRoute(parts: readonly string[]): string {
  const [, section, page] = parts;
  if (section === 'account') {
    return page !== undefined && ACCOUNT_PAGES.has(page) ? `/~/account/${page}` : '/~/account';
  }
  if (section === 'workspaces') {
    if (page === undefined) return '/~/workspaces';
    return parts.length > 3 ? '/~/workspaces/:id/settings' : '/~/workspaces/:id';
  }
  return '/~';
}

export function cloudPageRoute(pathname: string): string {
  const parts = pathname.split('/').filter(Boolean);
  const [first, second, third] = parts;
  if (first === undefined) return '/';
  if (STATIC_ROOTS.has(first)) return pathname;
  if (first === 'api') return runtimeApiRoute(second);
  if (first === 'invitations' || first === 'file-invitations') return `/${first}/:id`;
  if (first === 'auth') return '/auth/:action';
  if (first === 'v1') return publicApiRoute(parts);
  if (first === '~') return accountRoute(parts);
  if (isCloudBrainRoot(first)) {
    return second === undefined ? `/${first}` : brainTail(`/${first}/:id`, parts.slice(2));
  }
  if (LISTED_RESERVED_ROOTS.has(first)) return `/${first}`;
  if (isReservedWorkspaceAlias(first)) return '/:reserved';
  if (second === undefined) return '/:workspace';
  if (second === '~') return third === 'settings' ? '/:workspace/~/settings' : '/:workspace/~';
  return brainTail('/:workspace/:brain', parts.slice(2));
}

export function telemetryUrlRoute(value: string, appOrigin: string): string | undefined {
  if (value.startsWith('/') && !value.startsWith('//')) {
    return cloudPageRoute(value.replace(/[?#][\s\S]*$/, ''));
  }
  const url = URL.parse(value);
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) return undefined;
  return url.origin === appOrigin ? `${url.origin}${cloudPageRoute(url.pathname)}` : url.origin;
}
