import { extname } from 'node:path';
import {
  decodeHrefPath,
  LINKABLE_ASSET_EXTENSIONS,
  maskNonRenderingContexts,
  resolveAssetBrainPath,
} from '@inkeep/openknowledge-core';
import { matchMarkdownLinks, matchWikiLinks, type ReferenceUses } from './link-syntax.ts';
import { markdownReferences } from './local-target-occurrences.ts';

const HTML_LINK_ATTR_RE =
  /<[\w:-]+\b[^>]*?\s+(?:href|src)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)'|“([^”\n]*)”|([^\s"'=<>`]+))/gi;

export function isRemoteOrOpaqueHref(href: string): boolean {
  return (
    href.startsWith('#') ||
    href.startsWith('//') ||
    href.startsWith('data:') ||
    /^[a-z][a-z0-9+.-]*:/i.test(href)
  );
}

export function stripHrefDecorations(rawHref: string): string {
  const trimmed = rawHref.trim().replace(/^<(.+)>$/, '$1');
  const hashIndex = trimmed.indexOf('#');
  const withoutHash = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const queryIndex = withoutHash.indexOf('?');
  return queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
}

export function isLocalAssetReference(ref: LocalAssetReference): boolean {
  const href = stripHrefDecorations(ref.href);
  if (!href || isRemoteOrOpaqueHref(href)) return false;
  const resolvedBytes = ref.literal ? href : decodeHrefPath(href);
  return LINKABLE_ASSET_EXTENSIONS.has(extname(resolvedBytes).slice(1).toLowerCase());
}

function collectHrefsFromLine(
  line: string,
  refs: Map<string, LocalAssetReference>,
  referenceUses: ReferenceUses | undefined,
): void {
  const add = (href: string, literal: boolean): void => {
    const key = `${literal ? 'w' : 'm'} ${href}`;
    if (!refs.has(key)) refs.set(key, { href, literal });
  };
  for (const match of matchMarkdownLinks(line, { nestedBracketLabels: true, referenceUses })) {
    if (match.href) add(match.href, false);
  }
  for (const match of matchWikiLinks(line)) {
    add(match.target, true);
  }
  for (const match of line.matchAll(HTML_LINK_ATTR_RE)) {
    const href = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (href) add(href, false);
  }
}

export interface LocalAssetReference {
  href: string;
  literal: boolean;
}

export function extractLocalAssetReferences(markdown: string): LocalAssetReference[] {
  const refs = new Map<string, LocalAssetReference>();
  const references = markdownReferences(markdown);
  const lines = maskNonRenderingContexts(markdown).split(/\r\n|\n|\r/);
  for (const [row, rawLine] of lines.entries()) {
    if (references?.definitionLines.has(row)) continue;
    const line = rawLine.replace(/`[^`]*`/g, (span) => ' '.repeat(span.length));
    const uses = references?.uses.get(row);
    collectHrefsFromLine(line, refs, uses);
    for (const { definition } of uses?.values() ?? []) {
      refs.set(`m ${definition.href}`, { href: definition.href, literal: false });
    }
  }
  return [...refs.values()];
}

export function extractLocalAssetHrefs(markdown: string): string[] {
  return extractLocalAssetReferences(markdown).map((ref) => ref.href);
}

export function localBrainPath(
  fromDocumentPath: string,
  rawHref: string,
  literal: boolean,
): string | null {
  const href = stripHrefDecorations(rawHref);
  if (!href || isRemoteOrOpaqueHref(href)) return null;
  return resolveAssetBrainPath(href, fromDocumentPath, { literal }) || null;
}

export function linkableAssetBrainPath(
  fromDocumentPath: string,
  rawHref: string,
  literal: boolean,
): string | null {
  const relativeAssetPath = localBrainPath(fromDocumentPath, rawHref, literal);
  if (!relativeAssetPath) return null;
  const ext = extname(relativeAssetPath).slice(1).toLowerCase();
  return LINKABLE_ASSET_EXTENSIONS.has(ext) ? relativeAssetPath : null;
}
