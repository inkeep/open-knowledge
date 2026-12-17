import { ISOLATED_PROFILE } from './constants/isolated-profile.ts';
import { parseCloudBrainId } from './names/references.ts';

export const CLOUD_BRAIN_ROOT = 'brains';

export const EARLIER_CLOUD_PROJECT_ROOT = 'projects';

export const CLOUD_BRAIN_ROOTS = [CLOUD_BRAIN_ROOT, EARLIER_CLOUD_PROJECT_ROOT] as const;

export type CloudBrainRoot = (typeof CLOUD_BRAIN_ROOTS)[number];

export const CLOUD_BRAIN_ROOT_PATTERN = `(?:${CLOUD_BRAIN_ROOTS.join('|')})`;

const BRAIN_PATH_RE = new RegExp(`^/${CLOUD_BRAIN_ROOT_PATTERN}/([^/]+)(?:/.*)?$`);

export function isCloudBrainRoot(segment: string | undefined): segment is CloudBrainRoot {
  return CLOUD_BRAIN_ROOTS.some((root) => root === segment);
}

export function canonicalCloudBrainPath(brainId: string): `/${typeof CLOUD_BRAIN_ROOT}/${string}` {
  return `/${CLOUD_BRAIN_ROOT}/${brainId}`;
}

export function isCloudBrainPath(pathname: string): boolean {
  return CLOUD_BRAIN_ROOTS.some((root) => pathname.startsWith(`/${root}/`));
}

export function cloudBrainBaseUrl(
  origin: string,
  brainId: string,
  root: CloudBrainRoot = CLOUD_BRAIN_ROOT,
): string {
  return `${origin}/${root}/${brainId}`;
}

export function acceptedCloudBrainBaseUrls(origin: string, brainId: string): readonly string[] {
  return CLOUD_BRAIN_ROOTS.map((root) => cloudBrainBaseUrl(origin, brainId, root));
}

export function cloudBrainIdOf(value: string): string | undefined {
  return parseCloudBrainId(value);
}

export const DEV_LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  '127.0.0.1',
  'localhost',
  ...(ISOLATED_PROFILE ? ['[::1]'] : []),
]);

export interface CloudBrainUrlParts {
  readonly origin: string;
  readonly projectId: string;
  readonly projectUrl: string;
}

export function parseCloudBrainUrl(input: string): CloudBrainUrlParts | null {
  if (typeof input !== 'string' || input.trim().length === 0) return null;

  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }

  if (url.username.length > 0 || url.password.length > 0) return null;
  if (ISOLATED_PROFILE && url.origin !== ISOLATED_PROFILE.cloudOrigin) return null;

  if (url.protocol === 'http:') {
    if (!DEV_LOOPBACK_HOSTS.has(url.hostname)) return null;
  } else if (url.protocol !== 'https:') {
    return null;
  }

  const match = BRAIN_PATH_RE.exec(url.pathname);
  if (!match?.[1]) return null;

  const brainId = cloudBrainIdOf(match[1]);
  if (brainId === undefined) return null;

  const origin = url.origin;
  return { origin, projectId: brainId, projectUrl: cloudBrainBaseUrl(origin, brainId) };
}

function storedBrainAddress(value: string): CloudBrainUrlParts | null {
  const brain = parseCloudBrainUrl(value);
  return brain !== null && acceptedCloudBrainBaseUrls(brain.origin, brain.projectId).includes(value)
    ? brain
    : null;
}

export function currentCloudBrainUrl(stored: string): string {
  return storedBrainAddress(stored)?.projectUrl ?? stored;
}

function brainAddressUnder(address: string, root: CloudBrainRoot): string {
  const brain = storedBrainAddress(address);
  return brain === null ? address : cloudBrainBaseUrl(brain.origin, brain.projectId, root);
}

export function earlierCloudProjectUrl(address: string): string {
  return brainAddressUnder(address, EARLIER_CLOUD_PROJECT_ROOT);
}

/** STOP: custody and staging folders, offline document caches and storage keys are named from this /projects/ form; deriving them from another form orphans them. */
export function cloudBrainStorageKey(brainUrl: string): string {
  return brainAddressUnder(brainUrl, 'projects');
}

export const CLOUD_PAGES_PATH = '/~/';
export const CLOUD_PAGE_ESCAPE = '-';
const CLOUD_VIEW_ROOTS: ReadonlySet<string> = new Set(['settings', 'skills', CLOUD_PAGE_ESCAPE]);

function escapedPagePath(path: string): string {
  const root = path.split('/', 1)[0] ?? '';
  return CLOUD_VIEW_ROOTS.has(root.toLowerCase()) ? `${CLOUD_PAGE_ESCAPE}/${path}` : path;
}

export function cloudPageAddress(brainPath: string, route: `#/${string}`): string {
  const body = route.slice(2);
  const delimiter = body.search(/[?#]/);
  const pathEnd = delimiter < 0 ? body.length : delimiter;
  const path = body.slice(0, pathEnd);
  const rest = body.slice(pathEnd);
  if (path === '' && rest.startsWith('?')) return `${brainPath}/${rest}`;
  return `${brainPath}${CLOUD_PAGES_PATH}${escapedPagePath(path)}${rest}`;
}

const UNDER_CLOUD_PAGES_PATH = new RegExp(`^/[^/?#]+/[^/?#]+${CLOUD_PAGES_PATH}[^?#]`);

export function isUnderCloudPagesPath(address: string): boolean {
  return UNDER_CLOUD_PAGES_PATH.test(address);
}
