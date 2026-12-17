import {
  AUDIO_EXTENSIONS,
  FILE_ATTACHMENT_EXTENSIONS,
  IMAGE_EXTENSIONS,
  isExternalHref,
  PDF_EXTENSIONS,
  SUPPORTED_DOC_EXTENSIONS,
  stripFrontmatter,
  toWikiLinkSlug,
  VIDEO_EXTENSIONS,
} from '@inkeep/openknowledge-core';
import { extractLocalTargetOccurrences } from './local-target-occurrences.ts';
import { extractWikiLinkMarkup } from './markdown-link-analysis.ts';
import { extractRenameReferences, type RenameReference } from './rename-reference-sites.ts';

export const LINK_INDEX_VERSION = 11;
const LINK_TARGET_MAX_BYTES = 4096;

const utf8 = new TextEncoder();

const KNOWN_EXTENSIONS: ReadonlySet<string> = new Set([
  ...SUPPORTED_DOC_EXTENSIONS.map((extension) => extension.slice(1)),
  ...IMAGE_EXTENSIONS,
  ...VIDEO_EXTENSIONS,
  ...PDF_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
  ...FILE_ATTACHMENT_EXTENSIONS,
]);

function lastToken(text: string): string {
  const slug = toWikiLinkSlug(text);
  return slug.slice(slug.lastIndexOf('-') + 1);
}

function leafOf(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

function decoded(text: string): string {
  if (!text.includes('%')) return text;
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function addTargetKeys(
  keys: Set<string>,
  target: string,
  dropKnownExtension: boolean,
  token: (text: string) => string = lastToken,
): void {
  const bare = target.replace(/[?#].*$/s, '');
  for (const spelling of new Set([target, bare, decoded(target), decoded(bare)])) {
    const extension = /\.([^./]+)$/.exec(spelling)?.[1]?.toLowerCase();
    const stripped = spelling.replace(/\.[^./]+$/, '');
    const variants =
      dropKnownExtension && extension !== undefined && KNOWN_EXTENSIONS.has(extension)
        ? [stripped]
        : [spelling, stripped];
    for (const variant of variants) {
      keys.add(token(variant));
      keys.add(token(leafOf(variant)));
    }
  }
}

function targetKeys(target: string, dropKnownExtension = false): string[] {
  const keys = new Set<string>();
  addTargetKeys(keys, target, dropKnownExtension);
  return [...keys];
}

function overTargetLimit(target: string): boolean {
  return (
    target.length * 3 > LINK_TARGET_MAX_BYTES && utf8.encode(target).length > LINK_TARGET_MAX_BYTES
  );
}

function memoizedLastToken(): (text: string) => string {
  const tokens = new Map<string, string>();
  return (text) => {
    let token = tokens.get(text);
    if (token === undefined) {
      token = lastToken(text);
      tokens.set(text, token);
    }
    return token;
  };
}

function isRewritableTarget({ form, target }: RenameReference): boolean {
  const trimmed = target.trim();
  if (trimmed === '') return false;
  return form === 'jsx-src' || (!trimmed.startsWith('#') && !isExternalHref(trimmed));
}

export function linkIndexKeys(markdown: string): Set<string> {
  const keys = new Set<string>();
  const token = memoizedLastToken();
  const add = (rawTarget: string, keySource: string, local: boolean) => {
    if (overTargetLimit(rawTarget)) return;
    addTargetKeys(keys, keySource, local, token);
  };
  for (const link of extractWikiLinkMarkup(stripFrontmatter(markdown).body))
    add(link.markup, link.target, false);
  for (const occurrence of extractLocalTargetOccurrences(markdown))
    add(occurrence.href, occurrence.href, true);
  for (const reference of extractRenameReferences(markdown)) {
    if (!isRewritableTarget(reference)) continue;
    if (overTargetLimit(reference.value)) continue;
    addTargetKeys(keys, reference.target, true, token);
  }
  return keys;
}

export function linkIndexKeysFor(
  documentPath: string,
  { blankKey = 'always' }: { readonly blankKey?: 'always' | 'when-linkable' } = {},
): string[] {
  const keys = new Set(blankKey === 'always' ? [''] : []);
  for (const key of targetKeys(documentPath)) keys.add(key);
  const slash = documentPath.lastIndexOf('/');
  const leaf = toWikiLinkSlug(documentPath.slice(slash + 1));
  const parent = slash === -1 ? undefined : documentPath.slice(0, slash);
  const folderNote =
    leaf === 'index' || (parent !== undefined && leaf === toWikiLinkSlug(leafOf(parent)));
  if (!folderNote) return [...keys];
  keys.add('');
  if (parent !== undefined) for (const key of targetKeys(parent)) keys.add(key);
  return [...keys];
}
