import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  htmlAttributeUrl,
  isExternalHref,
  resolveAssetBrainPath,
} from '@inkeep/openknowledge-core/utils/link-targets';
import {
  decodeHrefAnchor,
  decodeHrefPath,
} from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import type { PluggableList } from 'unified';
import { sanitizeDocName } from '@/components/acp/follow-file';
import type { ListedPageFilenames } from '@/components/PageListContext';
import type { DocumentIndex } from '@/editor/document-index';
import type { Brain } from '@/lib/brain-paths';
import { hashFromDocPath } from '@/lib/doc-hash';

export type DocPathResolver = (candidate: string) => DocumentPath | null;

const PATH_CHAR = String.raw`(?:(?!\p{DI})[\p{L}\p{M}\p{N}_./@-])`;
const ANCHOR_CHAR = String.raw`(?:(?!\p{DI})[\p{L}\p{M}\p{N}_-])`;
const WORD_CHAR = String.raw`[\p{L}\p{M}\p{N}_]`;
const DOC_PATH_REGEX = new RegExp(
  `(?<!${PATH_CHAR})${PATH_CHAR}+\\.(?:md|mdx|html|htm)(?!${WORD_CHAR})(?:#${ANCHOR_CHAR}+)?`,
  'gu',
);
const LEADING_DOT_SEGMENTS_RE = /^(?:\.[\\/])+/;
const LEADING_PARENT_SEGMENTS_RE = /^(?:\.{1,2}[\\/])+/;
const MARKDOWN_EXT_RE = /\.(?:md|mdx)$/i;
const HTML_PAGE_EXT_RE = /\.(?:html|htm)$/i;

type ListedPaths = ReadonlyMap<string, DocumentPath>;

export interface BuildDocPathResolverInput {
  readonly workspace: Brain | null;
  readonly documentIndex: DocumentIndex;
}

export function buildDocPathResolver(input: BuildDocPathResolverInput): DocPathResolver | null {
  const { workspace, documentIndex } = input;
  if (workspace === null || documentIndex.paths.size === 0) return null;
  const listed = documentIndex.paths;

  return (candidate: string): DocumentPath | null => {
    const hashIdx = candidate.indexOf('#');
    const path = (hashIdx === -1 ? candidate : candidate.slice(0, hashIdx))
      .replace(/^@/, '')
      .replace(LEADING_DOT_SEGMENTS_RE, '');
    if (!isPageFilePath(path)) return null;
    if (path.startsWith('../') || path.startsWith('..\\')) {
      return matchPathTail(path.replace(LEADING_PARENT_SEGMENTS_RE, ''), listed);
    }

    const asAbsolute = listedAt(contentRelativePath(path, workspace), listed);
    if (asAbsolute !== null) return asAbsolute;

    if (path.startsWith('/')) return listedAt(rootedPath(path), listed);

    const composed = joinWorkspaceRelative(workspace, path);
    if (composed !== null) {
      const composedPath = listedAt(contentRelativePath(composed, workspace), listed);
      if (composedPath !== null) return composedPath;
    }

    return matchPathTail(path, listed);
  };
}

function isPageFilePath(path: string): boolean {
  return MARKDOWN_EXT_RE.test(path) || HTML_PAGE_EXT_RE.test(path);
}

function listedAt(path: string | null, listed: ListedPaths): DocumentPath | null {
  return path === null ? null : (listed.get(path) ?? null);
}

function contentRelativePath(path: string, workspace: Brain): string | null {
  const normalize = (p: string): string =>
    workspace.pathSeparator === '\\' ? p.replaceAll('\\', '/') : p;
  const root = normalize(workspace.contentDir).replace(/\/$/, '');
  const normalized = normalize(path);
  if (!normalized.startsWith(`${root}/`)) return null;
  return sanitizeDocName(normalized.slice(root.length + 1));
}

function rootedPath(path: string): string | null {
  if (HTML_PAGE_EXT_RE.test(path)) {
    const name = path.replace(/^\/+/, '');
    return name === '' ? null : name;
  }
  return resolveAssetBrainPath(path, '', { literal: true });
}

function matchPathTail(path: string, listed: ListedPaths): DocumentPath | null {
  const tail = path.replaceAll('\\', '/');
  if (!isPageFilePath(tail)) return null;
  const exact = listed.get(tail);
  if (exact !== undefined) return exact;
  const suffix = `/${tail}`;
  let match: DocumentPath | null = null;
  for (const listedPath of listed.values()) {
    if (listedPath.endsWith(suffix)) {
      if (match !== null) return null;
      match = listedPath;
    }
  }
  return match;
}

function joinWorkspaceRelative(workspace: Brain, relative: string): string | null {
  if (relative.startsWith('/') || relative.startsWith('\\')) return null;
  const sep = workspace.pathSeparator;
  const normalize = (p: string): string => (sep === '\\' ? p.replaceAll('\\', '/') : p);
  const contentDir = normalize(workspace.contentDir).replace(/\/$/, '');
  const normalizedRel = normalize(relative);
  const contentSegments = contentDir.split('/');
  const relFirstSegment = normalizedRel.split('/')[0];
  if (relFirstSegment === undefined || relFirstSegment === '') return null;
  for (let i = contentSegments.length - 1; i >= 0; i -= 1) {
    if (contentSegments[i] === relFirstSegment) {
      const prefix = contentSegments.slice(0, i).join('/');
      return prefix === '' ? `/${normalizedRel}` : `${prefix}/${normalizedRel}`;
    }
  }
  return null;
}

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MdastNode[];
}

let currentResolver: DocPathResolver | null = null;

export function setDocPathResolver(resolver: DocPathResolver | null): void {
  currentResolver = resolver;
}

function docPathLinks(listing?: ListedPageFilenames) {
  return (tree: MdastNode): void => {
    const cloudPageFilenames = listing?.byFilename;
    const resolver = cloudPageFilenames === undefined ? currentResolver : null;
    if (resolver === null && cloudPageFilenames === undefined) return;
    try {
      rewriteNode(tree, resolver, cloudPageFilenames);
    } catch (err) {
      console.warn('[remarkDocPathLinks] rewrite failed, partial rewrites may remain', err);
    }
  };
}

export function remarkDocPathLinks() {
  return docPathLinks;
}

export function withCloudPageFilenames(
  plugins: PluggableList | undefined,
  listing: ListedPageFilenames | undefined,
): PluggableList | undefined {
  if (plugins === undefined || listing === undefined) return plugins;
  return plugins.map((plugin) => (plugin === docPathLinks ? [docPathLinks, listing] : plugin));
}

function rewriteNode(
  node: MdastNode | undefined,
  resolver: DocPathResolver | null,
  cloudPageFilenames?: ReadonlyMap<string, DocumentPath>,
): void {
  if (node === undefined || node === null) return;
  const children = node.children;
  if (children === undefined) return;
  const next: MdastNode[] = [];
  for (const child of children) {
    if (child === undefined || child === null) continue;
    if (child.type === 'link' || child.type === 'definition') {
      let target: LinkTarget | null = null;
      if (typeof child.url === 'string') {
        if (resolver !== null) target = resolveLinkUrl(child.url, resolver);
        else if (cloudPageFilenames !== undefined)
          target = resolveCloudPageHref(child.url, cloudPageFilenames);
      }
      next.push(
        target === null ? child : { ...child, url: hashFromDocPath(target.path, target.anchor) },
      );
      continue;
    }
    if (resolver !== null && child.type === 'text' && typeof child.value === 'string') {
      next.push(...splitTextByPaths(child.value, resolver));
      continue;
    }
    if (resolver !== null && child.type === 'inlineCode' && typeof child.value === 'string') {
      const target = resolveTarget(child.value.trim(), resolver);
      if (target === null) {
        next.push(child);
      } else {
        next.push({
          type: 'link',
          url: hashFromDocPath(target.path, target.anchor),
          title: null,
          children: [child],
        });
      }
      continue;
    }
    rewriteNode(child, resolver, cloudPageFilenames);
    next.push(child);
  }
  node.children = next;
}

const FILE_SCHEME = /^file:\/\//i;
const FILE_DRIVE_SLASH = /^\/(?=[a-z]:(?:$|[/\\?]))/i;
const WINDOWS_DRIVE = /^[a-z]:(?:$|[/\\?])/i;

interface LinkTarget {
  path: DocumentPath;
  anchor: string | null;
}

function splitFragment(candidate: string): { path: string; anchor: string | null } {
  const hashIdx = candidate.indexOf('#');
  if (hashIdx === -1) return { path: candidate, anchor: null };
  return { path: candidate.slice(0, hashIdx), anchor: candidate.slice(hashIdx + 1) || null };
}

function resolveTarget(candidate: string, resolver: DocPathResolver): LinkTarget | null {
  const { path, anchor } = splitFragment(candidate);
  if (path === '') return null;
  const resolved = resolver(path);
  return resolved === null ? null : { path: resolved, anchor };
}

function hasOnlyNamedSegments(path: string): boolean {
  return (
    !path.includes('\\') &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

function withoutBrainRootPrefix(path: string): string {
  if (path.startsWith('./')) return path.slice(2);
  if (path.startsWith('/') && !path.startsWith('//')) return path.slice(1);
  return path;
}

function resolveCloudPageHref(
  url: string,
  filenames: ReadonlyMap<string, DocumentPath>,
): LinkTarget | null {
  const { path: authored, anchor } = splitFragment(url);
  const path = withoutBrainRootPrefix(authored);
  if (path.includes('?') || isExternalHref(path) || !hasOnlyNamedSegments(path)) return null;
  const decoded = decodeHrefPath(path);
  if (!hasOnlyNamedSegments(decoded)) return null;
  const listed = filenames.get(decoded);
  return listed === undefined
    ? null
    : { path: listed, anchor: anchor === null ? null : decodeHrefAnchor(anchor) };
}

function resolveLinkUrl(url: string, resolver: DocPathResolver): LinkTarget | null {
  const { path: rawPath, anchor } = splitFragment(url);
  if (rawPath === '') return null;
  const path = FILE_SCHEME.test(rawPath)
    ? rawPath.replace(FILE_SCHEME, '').replace(FILE_DRIVE_SLASH, '')
    : rawPath;
  if (isForeignScheme(path)) return null;
  const decoded = decodeHrefPath(path);
  if (isForeignScheme(decoded)) return null;
  const resolved = resolver(decoded);
  return resolved === null
    ? null
    : { path: resolved, anchor: anchor === null ? null : decodeHrefAnchor(anchor) };
}

interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

function asUrlParserReads(href: string): string {
  return htmlAttributeUrl(href).replace(/[\t\n\r]/g, '');
}

function anchorHref(node: HastNode): string | null {
  const href = node.properties?.href;
  return node.type === 'element' && node.tagName === 'a' && typeof href === 'string' ? href : null;
}

function isRelativePageHref(href: string): boolean {
  const path = href.split(/[?#]/, 1)[0] ?? '';
  const parsedPath = asUrlParserReads(href).split(/[?#]/, 1)[0] ?? '';
  return (
    !path.startsWith('/') && !isExternalHref(path) && isPageFilePath(decodeHrefPath(parsedPath))
  );
}

function isNetworkPathHref(href: string): boolean {
  return href.startsWith('/') && /^[\\/]{2}/.test(asUrlParserReads(href));
}

function unwrapAnchors(node: HastNode, unwraps: (href: string) => boolean): void {
  if (node.children === undefined) return;
  node.children = node.children.flatMap((child) => {
    const href = anchorHref(child);
    return href !== null && unwraps(href) ? (child.children ?? []) : [child];
  });
  for (const child of node.children) unwrapAnchors(child, unwraps);
}

export function rehypeUnmatchedRelativePageLinksAsText() {
  return (tree: HastNode) => unwrapAnchors(tree, isRelativePageHref);
}

export function rehypeNetworkPathLinksAsText() {
  return (tree: HastNode) => unwrapAnchors(tree, isNetworkPathHref);
}

export function isPagePathHref(href: string): boolean {
  if (!href.startsWith('/')) return false;
  return isPageFilePath(decodeHrefPath(href.split(/[?#]/, 1)[0] ?? ''));
}

function isForeignScheme(path: string): boolean {
  return isExternalHref(path) && !WINDOWS_DRIVE.test(path);
}

function splitTextByPaths(value: string, resolver: DocPathResolver): MdastNode[] {
  const out: MdastNode[] = [];
  let cursor = 0;
  const regex = new RegExp(DOC_PATH_REGEX.source, DOC_PATH_REGEX.flags);
  let match: RegExpExecArray | null = regex.exec(value);
  while (match !== null) {
    const [candidate] = match;
    const start = match.index;
    const target = resolveTarget(candidate, resolver);
    if (target !== null) {
      if (start > cursor) {
        out.push({ type: 'text', value: value.slice(cursor, start) });
      }
      out.push({
        type: 'link',
        url: hashFromDocPath(target.path, target.anchor),
        title: null,
        children: [{ type: 'text', value: candidate }],
      });
      cursor = start + candidate.length;
    }
    match = regex.exec(value);
  }
  if (cursor === 0) return [{ type: 'text', value }];
  if (cursor < value.length) {
    out.push({ type: 'text', value: value.slice(cursor) });
  }
  return out;
}
