import { isStoredAssetPath } from '../asset-naming/stored-asset-path.ts';
import { acceptedCloudBrainBaseUrls, isCloudBrainRoot } from '../cloud-brain-url.ts';
import {
  ASSET_DISPOSITION_PARAM,
  ASSET_DOWNLOAD_NAME_PARAM,
  ASSET_DOWNLOAD_PARAM,
  ASSET_ETAG_PARAM,
  ASSET_FILE_VERSION_PARAM,
  ASSET_ID_PARAM,
  ASSET_VERSION_PARAM,
  type AssetDisposition,
} from '../constants/asset-links.ts';
import type { CloudBrainId, CloudServer } from '../names/references.ts';
import {
  type AssetDownloadRoute,
  assetDownloadRequestPath,
  assetDownloadRoute,
} from '../public-api/asset-download-routes.ts';
import {
  type BrainApiMount,
  brainApiMountOf,
  brainApiMountPath,
} from '../public-api/brain-api-mount.ts';
import { BRAIN_ID_QUERY_PARAM } from '../public-api/brain-identity.ts';
import { LOCAL_BRAIN_ALIAS } from '../public-api-values.ts';
import { isSameResourceId } from '../resource-id-format.ts';
import { encodeNameForLink } from '../unsafe-name-characters.ts';

export const DEVICE_BRAIN_PATH_SEGMENT = 'this-device';

const ENTITY_ALIAS = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const MAX_ENTITY_ALIAS_LENGTH = 63;

function isEntityAlias(alias: string): boolean {
  return alias.length <= MAX_ENTITY_ALIAS_LENGTH && ENTITY_ALIAS.test(alias);
}

export function brainPathPrefix(pathname: string): string | null {
  const segments = pathname.split('/').filter(Boolean);
  if (isCloudBrainRoot(segments[0]) && segments[1]) return `/${segments[0]}/${segments[1]}`;
  if (segments[0] === DEVICE_BRAIN_PATH_SEGMENT && segments[1])
    return `/${segments[0]}/${segments[1]}`;
  const aliases = segments.slice(0, 2);
  return aliases.length === 2 && aliases.every(isEntityAlias) ? `/${aliases.join('/')}` : null;
}

function hostPathname(): string | null {
  const pathname = (globalThis as { window?: { location?: { pathname?: unknown } } }).window
    ?.location?.pathname;
  return typeof pathname === 'string' ? pathname : null;
}

type BrainOrigin = string | null | { readonly origin: string | null; readonly brainId: string };

let installedBrainOrigin: (() => BrainOrigin) | null = null;

export function installBrainOriginSource(source: () => BrainOrigin): void {
  installedBrainOrigin = source;
}

function brainOrigin(): BrainOrigin {
  return installedBrainOrigin?.() ?? null;
}

let installedBrainPath: (() => string | null) | null = null;

export function installCloudBrainPathSource(source: () => string | null): void {
  installedBrainPath = source;
}

function cloudPathAt(origin: BrainOrigin): string | null {
  if (origin !== null && typeof origin === 'object') return null;
  if (origin !== null) return brainPathPrefix(new URL(origin).pathname);
  const installed = installedBrainPath?.() ?? null;
  if (installed !== null) return installed;
  const pathname = hostPathname();
  return pathname === null ? null : brainPathPrefix(pathname);
}

export function cloudBrainPath(): string | null {
  return cloudPathAt(brainOrigin());
}

function prefixAt(origin: BrainOrigin): string | null {
  if (origin !== null && typeof origin === 'object') return origin.origin;
  return origin ?? cloudPathAt(origin);
}

const PATH_DOWNLOAD: AssetDownloadRoute = { form: 'path' };

const RETIRED_ASSET_QUERY_ROUTE = '/api/asset';

function isPathDownloadRoute(pathname: string): boolean {
  return assetDownloadRoute('GET', pathname)?.form === 'path';
}

function namesRetiredQueryRoute(url: URL, server: string, brainId: string): boolean {
  return acceptedCloudBrainBaseUrls(server, brainId).some(
    (base) => `${url.origin}${url.pathname}` === `${base}${RETIRED_ASSET_QUERY_ROUTE}`,
  );
}

function readsBrainFileByPath(url: URL, server: CloudServer, brainId: CloudBrainId): boolean {
  const mount = isPathDownloadRoute(url.pathname) ? brainApiMountOf(url.pathname) : undefined;
  if (mount !== undefined)
    return (
      url.origin === server &&
      mount.by === 'brain' &&
      isSameResourceId('brain', mount.brainId, brainId)
    );
  return namesRetiredQueryRoute(url, server, brainId);
}

function storedPathOfFileLink(href: string, readsBrainFile: (url: URL) => boolean): string | null {
  const url = URL.parse(href);
  if (
    url === null ||
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username !== '' ||
    url.password !== '' ||
    !readsBrainFile(url) ||
    url.searchParams.size !== 1
  )
    return null;

  const rawPath = url.searchParams.get('path');
  if (rawPath === null) return null;
  const path = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath;
  return isStoredAssetPath(path) ? path : null;
}

export function resolveCloudAssetBrainPath(
  href: string,
  server: CloudServer,
  brainId: CloudBrainId,
): string | null {
  return storedPathOfFileLink(href, (url) => readsBrainFileByPath(url, server, brainId));
}

function hostOrigin(): string | null {
  const origin = (globalThis as { window?: { location?: { origin?: unknown } } }).window?.location
    ?.origin;
  return typeof origin === 'string' ? origin : null;
}

function retiredFileLinkPath(src: string, address: BrainOrigin): string | null {
  if (address !== null && typeof address === 'object') return null;
  const mount = brainApiMountAt(cloudPathAt(address));
  const server = address === null ? hostOrigin() : new URL(address).origin;
  if (server === null || mount.by !== 'brain' || mount.brainId === LOCAL_BRAIN_ALIAS) return null;
  const { brainId } = mount;
  return storedPathOfFileLink(src, (url) => namesRetiredQueryRoute(url, server, brainId));
}

/*
 * STOP: this matcher owns only the content-addressed leaf grammar. Widening it back to every
 * path under `/assets/` makes a project folder named `assets` unaddressable: on Cloud a file
 * there is read through the path download route's `path` query and opened by a navigation to
 * its bare path, which the leaf route would claim.
 */
const CONTENT_HASH_LEAF = /^\/assets\/sha256-[0-9a-f]{64}\.[a-z0-9]+$/;

export function isContentHashLeafPath(path: string): boolean {
  return CONTENT_HASH_LEAF.test(path);
}

export function isAssetRequestPath(path: string): boolean {
  return isPathDownloadRoute(path) || isContentHashLeafPath(path);
}

function decodedOnce(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

const ASSET_ROUTE_SELECTORS: ReadonlySet<string> = new Set([
  ASSET_VERSION_PARAM,
  ASSET_ETAG_PARAM,
  ASSET_ID_PARAM,
  ASSET_FILE_VERSION_PARAM,
]);

function isAuthoredAttachment(pair: string): boolean {
  const separator = pair.indexOf('=');
  return (
    separator !== -1 &&
    decodedOnce(pair.slice(0, separator)) === ASSET_DOWNLOAD_PARAM &&
    decodedOnce(pair.slice(separator + 1)) === '1'
  );
}

function downloadRouteQuery(query: string): string {
  return query
    .split('&')
    .filter((pair) => !ASSET_ROUTE_SELECTORS.has(decodedOnce(pair.split('=', 1)[0] ?? '')))
    .map((pair) =>
      isAuthoredAttachment(pair) ? `&${ASSET_DISPOSITION_PARAM}=${ATTACHMENT}` : `&${pair}`,
    )
    .join('');
}

/*
 * STOP: on a cloud host a document asset src is addressed by the path download route's `path`
 * query, never by URL path. Cloudflare records every request path in invocation logs and root
 * spans, and `redact_query_string` strips only the query, so a file name in the path leaves the
 * platform.
 */
function cloudQuerySrc(address: BrainOrigin, src: string): string {
  const hashAt = src.indexOf('#');
  const fragment = hashAt === -1 ? '' : src.slice(hashAt);
  const beforeFragment = hashAt === -1 ? src : src.slice(0, hashAt);
  const queryAt = beforeFragment.indexOf('?');
  const path = queryAt === -1 ? beforeFragment : beforeFragment.slice(0, queryAt);
  const query = queryAt === -1 ? '' : downloadRouteQuery(beforeFragment.slice(queryAt + 1));
  return `${assetDownloadHrefAt(address, PATH_DOWNLOAD)}?path=${encodeURIComponent(decodedOnce(path))}${query}${fragment}`;
}

export function storedPathOfRetiredFileLink(src: string): string | null {
  return src.startsWith('/') ? null : retiredFileLinkPath(src, brainOrigin());
}

export function toDesktopAssetHref(src: string): string {
  if (typeof src !== 'string') return src;
  const address = brainOrigin();
  if (!src.startsWith('/')) {
    const retired = retiredFileLinkPath(src, address);
    if (retired === null) return src;
    const hashAt = src.indexOf('#');
    return pathDownloadHref(address, retired) + (hashAt === -1 ? '' : src.slice(hashAt));
  }
  if (/^\/[\t\r\n]*[\\/]/.test(src)) return src;
  if (address !== null && typeof address === 'object')
    return (address.origin ?? '') + namedAssetHref(encodeNameForLink(src), address.brainId);
  const prefix = prefixAt(address);
  if (prefix === null) return encodeNameForLink(src);
  if (cloudPathAt(address) !== null && !isContentHashLeafPath(src.replace(/[?#].*$/s, '')))
    return cloudQuerySrc(address, src);
  return prefix + encodeNameForLink(src);
}

function namedAssetHref(href: string, brainId: string): string {
  const hashAt = href.indexOf('#');
  const base = hashAt < 0 ? href : href.slice(0, hashAt);
  const fragment = hashAt < 0 ? '' : href.slice(hashAt);
  const queryAt = base.indexOf('?');
  const path = queryAt < 0 ? base : base.slice(0, queryAt);
  const params = new URLSearchParams(queryAt < 0 ? '' : base.slice(queryAt + 1));
  params.set(BRAIN_ID_QUERY_PARAM, brainId);
  return `${path}?${params}${fragment}`;
}

function pathDownloadHref(address: BrainOrigin, assetPath: string): string {
  return `${assetDownloadHrefAt(address, PATH_DOWNLOAD)}?path=${encodeURIComponent(assetPath)}`;
}

export function assetHref(assetPath: string): string {
  return pathDownloadHref(brainOrigin(), assetPath);
}

export interface BrainHrefBase {
  readonly base: string;
  readonly brainId: string;
}

function brainOriginAt(brain: BrainHrefBase): BrainOrigin {
  return { origin: brain.base.replace(/\/+$/, ''), brainId: brain.brainId };
}

export function assetHrefAt(brain: BrainHrefBase, assetPath: string): string {
  return pathDownloadHref(brainOriginAt(brain), assetPath);
}

export function assetVersionHrefAt(
  brain: BrainHrefBase,
  assetId: string,
  versionId: string,
): string {
  return assetDownloadHrefAt(brainOriginAt(brain), {
    form: 'version',
    assetId,
    version: versionId,
  });
}

function brainApiMountAt(projectPath: string | null): BrainApiMount {
  const [root, brainId] = projectPath?.split('/').filter(Boolean) ?? [];
  if (root === undefined || brainId === undefined)
    return { by: 'brain', brainId: LOCAL_BRAIN_ALIAS };
  return isCloudBrainRoot(root) || root === DEVICE_BRAIN_PATH_SEGMENT
    ? { by: 'brain', brainId }
    : { by: 'workspace', workspaceId: root, brainId };
}

function brainApiAddress(address: BrainOrigin): {
  readonly origin: string;
  readonly mount: BrainApiMount;
} {
  if (address !== null && typeof address === 'object')
    return { origin: address.origin ?? '', mount: { by: 'brain', brainId: address.brainId } };
  return {
    origin: address === null ? '' : new URL(address).origin,
    mount: brainApiMountAt(cloudPathAt(address)),
  };
}

function assetDownloadHrefAt(address: BrainOrigin, route: AssetDownloadRoute): string {
  const { origin, mount } = brainApiAddress(address);
  return `${origin}${assetDownloadRequestPath(mount, route)}`;
}

export function assetVersionHref(assetId: string, versionId: string): string {
  return assetDownloadHrefAt(brainOrigin(), { form: 'version', assetId, version: versionId });
}

function onShownOrigin(src: string, origin: string): string | null {
  if (origin !== '' || src.startsWith('/')) return null;
  const shown = hostOrigin();
  if (shown === null || !URL.canParse(src)) return null;
  const url = new URL(src);
  return url.origin === shown ? `${url.pathname}${url.search}${url.hash}` : null;
}

export function isShownBrainAssetHref(src: string): boolean {
  const address = brainOrigin();
  const prefix = prefixAt(address);
  const { origin, mount } = brainApiAddress(address);
  const href = onShownOrigin(src, origin) ?? src;
  if (prefix !== null && href.startsWith(`${prefix}/`)) return true;
  return href.startsWith(`${origin}${brainApiMountPath(mount)}/`) && readsByDownloadRoute(href);
}

function withQueryParam(href: string, name: string, value: string): string {
  const hashAt = href.indexOf('#');
  const base = hashAt === -1 ? href : href.slice(0, hashAt);
  const fragment = hashAt === -1 ? '' : href.slice(hashAt);
  const queryAt = base.indexOf('?');
  const path = queryAt === -1 ? base : base.slice(0, queryAt);
  const kept = (queryAt === -1 ? '' : base.slice(queryAt + 1))
    .split('&')
    .filter((pair) => pair !== '' && decodedOnce(pair.split('=', 1)[0] ?? '') !== name);
  return `${path}?${[...kept, `${name}=${encodeURIComponent(value)}`].join('&')}${fragment}`;
}

export function versionedAssetHref(href: string, etag: string | undefined): string {
  if (etag === undefined) return href;
  const download = downloadRouteOf(href);
  if (download === undefined) return withQueryParam(href, ASSET_VERSION_PARAM, etag);
  return download.form === 'path' ? withQueryParam(href, ASSET_ETAG_PARAM, etag) : href;
}

export function assetFetchHref(assetPath: string, etag: string): string {
  return withQueryParam(assetHref(assetPath), ASSET_ETAG_PARAM, etag);
}

export type AssetRequestBrains =
  | { readonly kind: 'by-id'; readonly ids: readonly string[] }
  | { readonly kind: 'other-mount' };

export interface AssetPathRequest {
  readonly path: string;
  readonly etag: string | undefined;
  readonly brains: AssetRequestBrains;
}

function brainsNamedBy(url: URL, mount: BrainApiMount): AssetRequestBrains {
  const queried = url.searchParams.getAll(BRAIN_ID_QUERY_PARAM);
  if (mount.by === 'workspace') return { kind: 'other-mount' };
  return {
    kind: 'by-id',
    ids: mount.brainId === LOCAL_BRAIN_ALIAS ? queried : [...queried, mount.brainId],
  };
}

export function parseAssetPathRequest(url: URL): AssetPathRequest | null {
  const mount = isPathDownloadRoute(url.pathname) ? brainApiMountOf(url.pathname) : undefined;
  if (mount === undefined) return null;
  const path = url.searchParams.get('path');
  if (path === null || path.length === 0) return null;
  return {
    path,
    etag: url.searchParams.get(ASSET_ETAG_PARAM) ?? undefined,
    brains: brainsNamedBy(url, mount),
  };
}

const ATTACHMENT: AssetDisposition = 'attachment';

function downloadRouteOf(href: string): AssetDownloadRoute | undefined {
  const url = URL.parse(href, 'http://host.invalid');
  return url === null ? undefined : assetDownloadRoute('GET', url.pathname);
}

function readsByDownloadRoute(href: string): boolean {
  return downloadRouteOf(href) !== undefined;
}

export function attachmentAssetHref(href: string): string {
  if (readsByDownloadRoute(href)) return withQueryParam(href, ASSET_DISPOSITION_PARAM, ATTACHMENT);
  const join = href.includes('?') ? '&' : '?';
  return `${href}${join}${ASSET_DOWNLOAD_PARAM}=1`;
}

function hrefQuery(href: string): URLSearchParams {
  const hashAt = href.indexOf('#');
  const base = hashAt === -1 ? href : href.slice(0, hashAt);
  const queryAt = base.indexOf('?');
  return new URLSearchParams(queryAt === -1 ? '' : base.slice(queryAt + 1));
}

function asksToBeSaved(href: string): boolean {
  const query = hrefQuery(href);
  return readsByDownloadRoute(href)
    ? query.get(ASSET_DISPOSITION_PARAM) === ATTACHMENT
    : query.get(ASSET_DOWNLOAD_PARAM) === '1';
}

export function namedAttachmentAssetHref(href: string, name: string): string {
  if (!asksToBeSaved(href)) return href;
  if (readsByDownloadRoute(href)) return withQueryParam(href, ASSET_DOWNLOAD_NAME_PARAM, name);
  return `${href}&${ASSET_DOWNLOAD_NAME_PARAM}=${encodeURIComponent(name)}`;
}

const SRCSET_SPACE = /[\t\n\f\r ]/;

export interface SrcsetCandidate {
  readonly url: string;
  readonly descriptors: string;
}

export function parseSrcset(srcset: string): SrcsetCandidate[] {
  const candidates: SrcsetCandidate[] = [];
  let at = 0;
  while (at < srcset.length) {
    while (at < srcset.length && (srcset[at] === ',' || SRCSET_SPACE.test(srcset[at] ?? ''))) at++;
    if (at >= srcset.length) break;
    const urlStart = at;
    while (at < srcset.length && !SRCSET_SPACE.test(srcset[at] ?? '')) at++;
    let url = srcset.slice(urlStart, at);
    let descriptors = '';
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '');
    } else {
      const descriptorStart = at;
      let depth = 0;
      for (; at < srcset.length; at++) {
        const character = srcset[at];
        if (character === '(') depth++;
        else if (character === ')' && depth > 0) depth--;
        else if (character === ',' && depth === 0) break;
      }
      descriptors = srcset.slice(descriptorStart, at).trim();
    }
    candidates.push({ url, descriptors });
  }
  return candidates;
}

export function formatSrcset(candidates: readonly SrcsetCandidate[]): string {
  return candidates
    .map(({ url, descriptors }) => (descriptors === '' ? url : `${url} ${descriptors}`))
    .join(', ');
}

export function mapSrcsetUrls(srcset: string, mapUrl: (url: string) => string): string {
  let changed = false;
  const mapped = parseSrcset(srcset).map(({ url, descriptors }) => {
    const next = mapUrl(url);
    if (next !== url) changed = true;
    return { url: next, descriptors };
  });
  return changed ? formatSrcset(mapped) : srcset;
}
