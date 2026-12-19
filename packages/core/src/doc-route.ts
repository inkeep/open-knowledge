import { isManagedArtifactRoom } from './constants/cc1.ts';
import { type DocumentPath, DocumentPathSchema } from './document-path.ts';
import { hasControlCharacter } from './util/doc-name.ts';

export const COMMENT_THREAD_LINK_PARAM = 'thread';
const COMMENT_MESSAGE_LINK_PARAM = 'message';

export const DOC_ROUTE_NAME_MAX_LENGTH = 4096;
export const DOC_ROUTE_ANCHOR_MAX_LENGTH = 1024;

const ASSET_ROUTE = '__asset__';
const SKILL_FILE_ROUTE = '__skill-file__';
const SKILLS_ROUTE = '__skills__';
const SKILL_PREVIEW_ROUTE = '__skill-preview__';
const RESERVED_ROUTE_HEADS: ReadonlySet<string> = new Set([
  ASSET_ROUTE,
  SKILL_FILE_ROUTE,
  SKILLS_ROUTE,
  SKILL_PREVIEW_ROUTE,
]);

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATES = new RegExp(LONE_SURROGATE.source, 'g');

export type DocRouteTarget =
  | { readonly kind: 'root' }
  | { readonly kind: 'doc'; readonly path: DocumentPath }
  | { readonly kind: 'artifact'; readonly documentPath: string }
  | { readonly kind: 'folder'; readonly folderPath: string }
  | { readonly kind: 'asset'; readonly assetPath: string }
  | { readonly kind: 'skills'; readonly documentPath?: string }
  | { readonly kind: 'skill-file'; readonly segments: readonly string[] }
  | { readonly kind: 'skill-preview'; readonly segments: readonly string[] };

type DocRouteComment =
  | { readonly thread: string; readonly message: string | null }
  | { readonly thread: null; readonly message: null };

export type DocRoute = DocRouteTarget & DocRouteComment & { readonly anchor: string | null };

type DocRouteOptions = (
  | { readonly thread: string; readonly message?: string | null }
  | { readonly thread?: null; readonly message?: null }
) & { readonly anchor?: string | null };

export function encodeDocRouteSegment(value: string): string {
  return encodeURIComponent(value.replace(LONE_SURROGATES, '�'));
}

function encodeDocRoutePath(path: string): string {
  return path.split('/').map(encodeDocRouteSegment).join('/');
}

function isValidNameSegment(segment: string): boolean {
  return (
    segment !== '' &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !hasControlCharacter(segment) &&
    !LONE_SURROGATE.test(segment)
  );
}

function isValidNameSegments(segments: readonly string[]): boolean {
  return (
    segments.length > 0 &&
    segments.join('/').length <= DOC_ROUTE_NAME_MAX_LENGTH &&
    segments.every(isValidNameSegment)
  );
}

export function withoutDotSegments(path: string): string {
  return path
    .split('/')
    .filter((segment) => segment !== '.')
    .join('/');
}

export function isValidDocRouteName(name: string): boolean {
  return isValidNameSegments(name.split('/'));
}

function decodeOnce(encoded: string): string | null {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

export function decodeDocRouteSegments(path: string): string[] | null {
  const decoded: string[] = [];
  for (const segment of path.split('/')) {
    const value = decodeOnce(segment);
    if (value === null) return null;
    decoded.push(value);
  }
  return decoded;
}

export function isValidDocRouteAnchor(anchor: string): boolean {
  return (
    anchor !== '' &&
    anchor.length <= DOC_ROUTE_ANCHOR_MAX_LENGTH &&
    !hasControlCharacter(anchor) &&
    !LONE_SURROGATE.test(anchor)
  );
}

function parseAnchor(encoded: string): string | null {
  const anchor = decodeOnce(encoded);
  return anchor !== null && isValidDocRouteAnchor(anchor) ? anchor : null;
}

function parseTarget(path: string): DocRouteTarget | null {
  if (path === '') return { kind: 'root' };
  const segments = decodeDocRouteSegments(path);
  if (segments === null) return null;
  const [head, ...tail] = segments;
  switch (head) {
    case ASSET_ROUTE:
      return isValidNameSegments(tail) ? { kind: 'asset', assetPath: tail.join('/') } : null;
    case SKILLS_ROUTE:
      if (tail.length === 0) return { kind: 'skills' };
      return isValidNameSegments(tail) ? { kind: 'skills', documentPath: tail.join('/') } : null;
    case SKILL_FILE_ROUTE:
      return isValidNameSegments(tail) ? { kind: 'skill-file', segments: tail } : null;
    case SKILL_PREVIEW_ROUTE:
      return { kind: 'skill-preview', segments: tail };
  }
  if (segments.at(-1) === '') {
    const folder = segments.slice(0, -1);
    return isValidNameSegments(folder) ? { kind: 'folder', folderPath: folder.join('/') } : null;
  }
  if (!isValidNameSegments(segments)) return null;
  const name = segments.join('/');
  return isManagedArtifactRoom(name)
    ? { kind: 'artifact', documentPath: name }
    : { kind: 'doc', path: DocumentPathSchema.parse(name) };
}

export function parseDocRoute(hash: string): DocRoute | null {
  if (!hash.startsWith('#/')) return null;
  const rest = hash.slice(2);
  const delimiter = rest.search(/[?#]/);
  const path = delimiter < 0 ? rest : rest.slice(0, delimiter);
  const suffix = delimiter < 0 ? '' : rest.slice(delimiter);
  const anchorAt = suffix.indexOf('#');
  const query = suffix.startsWith('?') ? suffix.slice(1, anchorAt < 0 ? undefined : anchorAt) : '';
  const target = parseTarget(path);
  if (target === null) return null;
  const params = new URLSearchParams(query);
  const thread = params.get(COMMENT_THREAD_LINK_PARAM) || null;
  const comment: DocRouteComment =
    thread === null
      ? { thread, message: null }
      : { thread, message: params.get(COMMENT_MESSAGE_LINK_PARAM) || null };
  return {
    ...target,
    ...comment,
    anchor: anchorAt < 0 ? null : parseAnchor(suffix.slice(anchorAt + 1)),
  };
}

export function isReservedDocRoute(hash: string): boolean {
  if (!hash.startsWith('#/')) return false;
  const head = hash.slice(2).split(/[/?#]/, 1)[0] ?? '';
  return RESERVED_ROUTE_HEADS.has(decodeOnce(head) ?? head);
}

function formatTargetPath(target: DocRouteTarget): string {
  switch (target.kind) {
    case 'root':
      return '';
    case 'doc':
      return encodeDocRoutePath(target.path);
    case 'artifact':
      return encodeDocRoutePath(target.documentPath);
    case 'folder': {
      const folder = target.folderPath.replace(/^\/+|\/+$/g, '');
      return folder === '' ? '' : `${encodeDocRoutePath(folder)}/`;
    }
    case 'asset':
      return `${ASSET_ROUTE}/${encodeDocRoutePath(target.assetPath)}`;
    case 'skills':
      return target.documentPath === undefined
        ? SKILLS_ROUTE
        : `${SKILLS_ROUTE}/${encodeDocRoutePath(target.documentPath)}`;
    case 'skill-file':
      return [SKILL_FILE_ROUTE, ...target.segments.map(encodeDocRouteSegment)].join('/');
    case 'skill-preview':
      return [SKILL_PREVIEW_ROUTE, ...target.segments.map(encodeDocRouteSegment)].join('/');
  }
}

export function formatDocRoute(
  target: DocRouteTarget,
  options: DocRouteOptions = {},
): `#/${string}` {
  const message = options.message
    ? `&${COMMENT_MESSAGE_LINK_PARAM}=${encodeDocRouteSegment(options.message)}`
    : '';
  const query = options.thread
    ? `?${COMMENT_THREAD_LINK_PARAM}=${encodeDocRouteSegment(options.thread)}${message}`
    : '';
  const anchor = options.anchor ? `#${encodeDocRouteSegment(options.anchor)}` : '';
  return `#/${formatTargetPath(target)}${query}${anchor}`;
}

export function documentLinkHash(path: DocumentPath, anchor?: string | null): `#/${string}` {
  return formatDocRoute({ kind: 'doc', path }, { anchor });
}

export function artifactLinkHash(documentPath: string, anchor?: string | null): `#/${string}` {
  return formatDocRoute({ kind: 'artifact', documentPath }, { anchor });
}

export function folderLinkHash(folderPath: string, anchor?: string | null): `#/${string}` {
  return formatDocRoute({ kind: 'folder', folderPath }, { anchor });
}

export function assetLinkHash(assetPath: string): `#/${string}` {
  return formatDocRoute({ kind: 'asset', assetPath });
}

export function commentThreadLinkHash(threadId: string, messageId?: string | null): `#/${string}` {
  return formatDocRoute({ kind: 'root' }, { thread: threadId, message: messageId });
}

export function isSameDocRoute(a: string, b: string): boolean {
  if (a === b) return true;
  const left = parseDocRoute(a);
  const right = parseDocRoute(b);
  return (
    left !== null && right !== null && formatDocRoute(left, left) === formatDocRoute(right, right)
  );
}
