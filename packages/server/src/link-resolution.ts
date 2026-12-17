import {
  type DependencySlug,
  dependencySlug,
  folderIndexPaths,
  type IdentityKey,
  identityKey,
  JSX_SRC_REF_TAGS,
  leafKey,
  parseGlobalSkillBundleDoc,
  resolveSkillBundleWikiTarget,
  resolveWikiLinkTargetIn,
  stripFrontmatter,
  toWikiLinkSlug,
  type WikiLinkTargetLookup,
} from '@inkeep/openknowledge-core';
import { wikiLinkStem } from './doc-extensions.ts';
import { resolveJsxSrcRefTarget } from './jsx-src-ref-tags.ts';
import {
  classifyMarkdownLink,
  type ExtractedExternalLink,
  type ExtractedWikiLink,
  extractExternalWikiLinksFromMarkdown,
  extractJsxSrcOccurrencesFromMarkdown,
  extractMarkdownLinkOccurrences,
  extractWikiLinksFromMarkdown,
  frontmatterLineCount,
  type GraphFileOracle,
  type LinkSnippets,
  mayNameLocalTarget,
} from './markdown-link-analysis.ts';

export type RawLink =
  | {
      readonly form: 'wiki' | 'asset';
      readonly target: string;
      readonly anchor: string | null;
      readonly snippet: string | null;
    }
  | { readonly form: 'markdown'; readonly href: string; readonly snippet: string | null }
  | {
      readonly form: 'jsx';
      readonly tag: string;
      readonly src: string;
      readonly snippet: string | null;
    }
  | {
      readonly form: 'external';
      readonly url: string;
      readonly label: string | null;
      readonly snippet: string | null;
    };

interface LinkPosition {
  readonly line: number;
  readonly column: number;
}

export type LocatedRawLink = RawLink & Partial<LinkPosition>;

export interface LinkTargetLookup extends WikiLinkTargetLookup {
  readonly isTextDocument: (path: string) => boolean;
  readonly followLinks?: (path: string) => string | undefined;
}

export interface LinkTargetCatalog extends LinkTargetLookup, GraphFileOracle {}

export type DependencyKey =
  | `p:${DependencySlug}`
  | `b:${DependencySlug}`
  | `f:${IdentityKey<'folder'>}`
  | `x:${IdentityKey<'file'>}`;

export interface LinkMeta {
  readonly anchor: string | null;
  readonly snippet: string | null;
  readonly sourceForm?: 'wiki' | 'markdown' | 'jsx';
  readonly line?: number;
  readonly column?: number;
  readonly rawWikiTarget?: boolean;
  readonly textDocumentTarget?: boolean;
}

export interface LinkEdge extends LinkMeta {
  readonly target: string;
  readonly resolved: boolean;
}

export interface ClassifiedLinks {
  readonly links: readonly ExtractedWikiLink[];
  readonly externals: readonly ExtractedExternalLink[];
  readonly dependencies: readonly DependencyKey[];
}

export interface ResolvedLinks {
  readonly edges: readonly LinkEdge[];
  readonly externals: readonly ExtractedExternalLink[];
  readonly dependencies: readonly DependencyKey[];
}

export interface PageCatalogKeys {
  readonly identity: IdentityKey<'document'>;
  readonly pathSlug: string | null;
  readonly basenameSlug: string | null;
}

export function extractLocatedLinksFromBody(
  body: string,
  lineOffset: number,
  snippets: LinkSnippets = 'context',
): LocatedRawLink[] {
  const wiki = extractWikiLinksFromMarkdown(body, '', lineOffset, snippets).map(
    (link): LocatedRawLink => ({
      form: link.rawWikiTarget === true ? 'asset' : 'wiki',
      target: link.target,
      anchor: link.anchor,
      snippet: link.snippet,
      ...positionOf(link),
    }),
  );
  const { hrefs, externals: markdownExternals } = extractMarkdownLinkOccurrences(
    body,
    '',
    lineOffset,
    snippets,
  );
  const markdownLinks = hrefs
    .filter((link) => mayNameLocalTarget(link.href))
    .map(
      (link): LocatedRawLink => ({
        form: 'markdown',
        href: link.href,
        snippet: link.snippet,
        line: link.line,
        column: link.column,
      }),
    );
  const jsx = extractJsxSrcOccurrencesFromMarkdown(body, lineOffset).map(
    (link): LocatedRawLink => ({
      form: 'jsx',
      tag: link.spec.tagName,
      src: link.value,
      snippet: snippets === 'none' ? null : link.snippet,
      line: link.line,
      column: link.column,
    }),
  );
  const wikiExternals = extractExternalWikiLinksFromMarkdown(body, snippets);
  const seenExternals = new Set(wikiExternals.map((link) => link.url));
  const externals = [
    ...wikiExternals,
    ...markdownExternals.filter((link) => !seenExternals.has(link.url)),
  ].map((link): LocatedRawLink => ({ form: 'external', ...link }));
  return [...wiki, ...markdownLinks, ...jsx, ...externals];
}

export function extractRawLinks(markdown: string): RawLink[] {
  const { frontmatter, body } = stripFrontmatter(markdown);
  return extractLocatedLinksFromBody(body, frontmatterLineCount(frontmatter), 'none').map(
    withoutPosition,
  );
}

export function classifyRawLinks(
  raw: readonly LocatedRawLink[],
  sourceDocumentPath: string,
  files: GraphFileOracle | undefined,
): ClassifiedLinks {
  const links: ExtractedWikiLink[] = [];
  const externals: ExtractedExternalLink[] = [];
  const dependencies = new Set<DependencyKey>();
  for (const link of raw) {
    switch (link.form) {
      case 'wiki':
        links.push({
          target: resolveSkillBundleWikiTarget(link.target, sourceDocumentPath) ?? link.target,
          anchor: link.anchor,
          snippet: link.snippet,
          sourceForm: 'wiki',
          ...positionOf(link),
        });
        break;
      case 'asset':
        links.push({
          target: link.target,
          anchor: link.anchor,
          snippet: link.snippet,
          sourceForm: 'wiki',
          ...positionOf(link),
          rawWikiTarget: true,
        });
        break;
      case 'markdown': {
        const classified = classifyMarkdownLink(link.href, sourceDocumentPath, files);
        if (classified === null) break;
        if (classified.kind === 'text-document') {
          links.push({
            target: classified.target,
            anchor: null,
            snippet: link.snippet,
            sourceForm: 'markdown',
            ...positionOf(link),
            textDocumentTarget: true,
          });
          break;
        }
        if (classified.filePath !== null)
          dependencies.add(`x:${identityKey('file', classified.filePath)}`);
        if (classified.kind !== 'doc') break;
        links.push({
          target: classified.target,
          anchor: classified.anchor,
          snippet: link.snippet,
          sourceForm: 'markdown',
          ...positionOf(link),
        });
        break;
      }
      case 'jsx': {
        const spec = JSX_SRC_REF_TAGS.find((candidate) => candidate.tagName === link.tag);
        const target = spec ? resolveJsxSrcRefTarget(spec, link.src, sourceDocumentPath) : null;
        if (target === null) break;
        links.push({
          target,
          anchor: null,
          snippet: link.snippet,
          sourceForm: 'jsx',
          ...positionOf(link),
        });
        break;
      }
      case 'external':
        externals.push({ url: link.url, label: link.label, snippet: link.snippet });
        break;
      default:
        assertNeverRawLink(link);
    }
  }
  return { links, externals, dependencies: [...dependencies] };
}

export function classifyPageLinks(
  markdown: string,
  sourceDocumentPath: string,
  files: GraphFileOracle | undefined,
): ClassifiedLinks & { readonly body: string; readonly linksByTarget: ExtractedWikiLink[] } {
  const { frontmatter, body } = stripFrontmatter(markdown);
  const classified = classifyRawLinks(
    extractLocatedLinksFromBody(body, frontmatterLineCount(frontmatter)),
    sourceDocumentPath,
    files,
  );
  return { ...classified, body, linksByTarget: firstLinkPerTarget(classified.links) };
}

function firstLinkPerTarget(links: readonly ExtractedWikiLink[]): ExtractedWikiLink[] {
  const seen = new Set(links.filter((l) => l.sourceForm === 'wiki').map((l) => l.target));
  const merged = [
    ...links.filter((l) => l.sourceForm === 'wiki'),
    ...links.filter((l) => l.sourceForm === 'markdown' && !seen.has(l.target)),
  ];
  for (const link of merged) seen.add(link.target);
  for (const link of links) {
    if (link.sourceForm === 'jsx' && !seen.has(link.target)) merged.push(link);
  }
  return merged;
}

function assertNeverRawLink(link: never): never {
  throw new Error(`Unhandled raw link form: ${JSON.stringify(link)}`);
}

export function resolveClassifiedLinks(
  links: readonly ExtractedWikiLink[],
  lookup: LinkTargetLookup,
): Omit<ResolvedLinks, 'externals'> {
  const edges = new Map<string, LinkEdge>();
  const dependencies = new Set<DependencyKey>();
  for (const link of links) {
    const rawTarget = link.target;
    if (!rawTarget) continue;
    let resolved: string | undefined;
    if (link.sourceForm === 'wiki' || link.sourceForm === undefined) {
      const trimmed = rawTarget.trim();
      addWikiDependencies(dependencies, trimmed);
      resolved = resolveWikiLinkTargetIn(rawTarget, lookup);
      const real = resolved === undefined ? lookup.followLinks?.(trimmed) : undefined;
      if (real !== undefined) {
        addWikiDependencies(dependencies, real);
        resolved = resolveWikiLinkTargetIn(real, lookup);
      }
      if (link.rawWikiTarget === true && resolved === undefined) continue;
    } else if (link.textDocumentTarget === true) {
      dependencies.add(`p:${dependencySlug(rawTarget)}`);
      resolved = lookup.resolvePage(rawTarget);
      if (resolved === undefined || !lookup.isTextDocument(resolved)) continue;
    } else {
      dependencies.add(`p:${dependencySlug(wikiLinkStem(rawTarget))}`);
      resolved = lookup.resolvePage(rawTarget);
      const real = resolved === undefined ? lookup.followLinks?.(rawTarget) : undefined;
      if (real !== undefined) {
        dependencies.add(`p:${dependencySlug(wikiLinkStem(real))}`);
        resolved = lookup.resolvePage(real);
      }
    }
    const target = resolved ?? rawTarget;
    const existing = edges.get(target);
    edges.set(target, {
      ...mergeLinkMeta(existing, link),
      target,
      resolved: existing?.resolved === true || resolved !== undefined,
    });
  }
  return { edges: [...edges.values()], dependencies: [...dependencies] };
}

function addWikiDependencies(dependencies: Set<DependencyKey>, target: string): void {
  const stem = wikiLinkStem(target);
  const trimmedStem = stem.trim();
  if (stem !== trimmedStem) dependencies.add(`p:${dependencySlug(stem)}`);
  for (const form of [target, trimmedStem]) {
    const slug = dependencySlug(form);
    dependencies.add(`p:${slug}`);
    if (!form.includes('/')) dependencies.add(`b:${slug}`);
    dependencies.add(`f:${identityKey('folder', form)}`);
    for (const name of folderIndexPaths(form)) {
      dependencies.add(`p:${dependencySlug(name)}`);
      const indexStem = wikiLinkStem(name);
      if (indexStem !== name) dependencies.add(`p:${dependencySlug(indexStem)}`);
    }
  }
}

export function resolveRawLinks(
  raw: readonly RawLink[],
  sourceDocumentPath: string,
  catalog: LinkTargetCatalog,
): ResolvedLinks {
  const classified = classifyRawLinks(raw, sourceDocumentPath, catalog);
  const { edges, dependencies } = resolveClassifiedLinks(classified.links, catalog);
  return {
    edges,
    externals: lastExternalPerUrl(classified.externals),
    dependencies: [...new Set([...classified.dependencies, ...dependencies])].sort(),
  };
}

export function mergeLinkMeta(existing: LinkMeta | undefined, next: LinkMeta): LinkMeta {
  if (!existing) return next;
  const positioned = existing.line !== undefined ? existing : next;
  return {
    anchor: existing.anchor ?? next.anchor,
    snippet: existing.snippet ?? next.snippet,
    sourceForm: existing.sourceForm ?? next.sourceForm,
    line: positioned.line,
    column: positioned.column,
    rawWikiTarget: existing.rawWikiTarget === true && next.rawWikiTarget === true,
    textDocumentTarget: existing.textDocumentTarget === true && next.textDocumentTarget === true,
  };
}

export function pageDependencyKeys(path: string): DependencyKey[] {
  const stem = wikiLinkStem(path);
  const slash = stem.lastIndexOf('/');
  const keys: DependencyKey[] = [
    `p:${dependencySlug(stem)}`,
    `b:${dependencySlug(stem.slice(slash + 1))}`,
  ];
  if (slash !== -1) {
    const parent = stem.slice(0, slash);
    const leaf = leafKey('document', stem.slice(slash + 1));
    const parentLeaf = leafKey('document', parent.slice(parent.lastIndexOf('/') + 1));
    if (leaf === leafKey('document', 'index') || leaf === parentLeaf)
      keys.push(`f:${identityKey('folder', parent)}`);
  }
  return keys;
}

export function fileDependencyKeys(contentRootRelativePath: string): DependencyKey[] {
  return [`x:${identityKey('file', contentRootRelativePath)}`];
}

export function pageCatalogKeys(path: string): PageCatalogKeys {
  const stem = wikiLinkStem(path);
  const identity = identityKey('document', stem);
  if (parseGlobalSkillBundleDoc(path)) return { identity, pathSlug: null, basenameSlug: null };
  return {
    identity,
    pathSlug: toWikiLinkSlug(stem) || null,
    basenameSlug: toWikiLinkSlug(stem.slice(stem.lastIndexOf('/') + 1)) || null,
  };
}

function lastExternalPerUrl(externals: readonly ExtractedExternalLink[]): ExtractedExternalLink[] {
  const byUrl = new Map<string, ExtractedExternalLink>();
  for (const link of externals) if (link.url) byUrl.set(link.url, link);
  return [...byUrl.values()];
}

function positionOf(link: Partial<LinkPosition>): Partial<LinkPosition> {
  return link.line === undefined || link.column === undefined
    ? {}
    : { line: link.line, column: link.column };
}

function withoutPosition(link: LocatedRawLink): RawLink {
  switch (link.form) {
    case 'wiki':
    case 'asset':
      return { form: link.form, target: link.target, anchor: link.anchor, snippet: link.snippet };
    case 'markdown':
      return { form: 'markdown', href: link.href, snippet: link.snippet };
    case 'jsx':
      return { form: 'jsx', tag: link.tag, src: link.src, snippet: link.snippet };
    case 'external':
      return { form: 'external', url: link.url, label: link.label, snippet: link.snippet };
  }
}
