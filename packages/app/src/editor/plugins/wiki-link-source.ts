import type { CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { markdownLanguage } from '@codemirror/lang-markdown';
import { type Extension, RangeSetBuilder } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import {
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  buildWikiLinkAssetTargetKeys,
  isResolvedWikiLinkTarget,
  resolveWikiLinkTarget,
  resolveWikiLinkTargetPath,
  type WikiLinkLookupIndex,
} from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { pushRoute } from '@/lib/app-route';
import { getBrainScopeGeneration, registerBrainScopeReset } from '@/lib/brain-scope';
import { listWikiLinkTargetHeadings } from '@/lib/document-versions-client';
import { openExternalUrl } from '@/lib/external-link';
import { hashFromAssetPath, hashFromListedDocOrNewPage } from '../../lib/doc-hash';
import type { DocumentIndex } from '../document-index';
import { resolveWikiLinkAssetTarget, toWikiLinkSlug } from '../extensions/wiki-link-helpers';
import {
  fetchPages,
  filterHeadings,
  filterPages,
  loadWikiLinkContext,
  type PageItem,
  type WikiLinkContext,
} from '../extensions/wiki-link-suggestion';
import {
  currentLinkSourcePath,
  openHashHrefInNewTab,
  shouldOpenInNewTab,
} from '../internal-link-helpers';
import {
  isLinkValidationVisible,
  subscribeToLinkValidationPolicy,
} from '../link-validation-policy';
import { currentDocumentIndex } from '../page-list-cache';
import { claimSingleFileLinkClick } from '../single-file-link-click';

const PAGES_CACHE_TTL_MS = 5_000;

let pagesCache: PageItem[] | null = null;
let pagesCacheTime = 0;
let knownTargetSet: Set<string> | null = null;
let wikiLinkLookup: WikiLinkLookupIndex | null = null;
const resolvedSourceTargets = new WeakMap<WikiLinkLookupIndex, Map<string, boolean>>();

const EMPTY_WIKI_LINK_LOOKUP: WikiLinkLookupIndex = {
  pages: new Set(),
  pagesBySlug: new Map(),
  pagesByBasename: new Map(),
  assetPaths: new Set(),
};
const headingsCache = new Map<string, { headings: HeadingEntry[]; time: number }>();
const contextCache = new Map<string, { context: WikiLinkContext; time: number }>();

registerBrainScopeReset(() => {
  pagesCache = null;
  pagesCacheTime = 0;
  knownTargetSet = null;
  wikiLinkLookup = null;
  headingsCache.clear();
  contextCache.clear();
});

async function getWikiLinkContext(documentPath: string | null): Promise<WikiLinkContext> {
  if (!documentPath) return loadWikiLinkContext(null);
  const now = Date.now();
  const cached = contextCache.get(documentPath);
  if (cached !== undefined && now - cached.time < PAGES_CACHE_TTL_MS) return cached.context;
  const scopeGeneration = getBrainScopeGeneration();
  const context = await loadWikiLinkContext(documentPath);
  if (scopeGeneration === getBrainScopeGeneration()) {
    contextCache.set(documentPath, { context, time: now });
  }
  return context;
}

async function getPages(): Promise<PageItem[]> {
  const now = Date.now();
  if (pagesCache && now - pagesCacheTime < PAGES_CACHE_TTL_MS) return pagesCache;
  const scopeGeneration = getBrainScopeGeneration();
  const pages = await fetchPages({ includeFolders: true });
  if (scopeGeneration !== getBrainScopeGeneration()) return pages;
  pagesCache = pages;
  pagesCacheTime = now;
  knownTargetSet = buildKnownWikilinkTargetSet(pages);
  wikiLinkLookup = buildSourceWikiLinkLookup(pages);
  return pages;
}

async function getHeadings(target: string): Promise<HeadingEntry[]> {
  const now = Date.now();
  const cached = headingsCache.get(target);
  if (cached !== undefined && now - cached.time < PAGES_CACHE_TTL_MS) {
    return cached.headings;
  }
  const scopeGeneration = getBrainScopeGeneration();
  const cacheHeadings = (headings: HeadingEntry[]): HeadingEntry[] => {
    if (scopeGeneration === getBrainScopeGeneration()) {
      headingsCache.set(target, { headings, time: now });
    }
    return headings;
  };
  try {
    return cacheHeadings(await listWikiLinkTargetHeadings(target));
  } catch (err) {
    console.warn('[wiki-link-source] heading fetch failed:', err);
    return cacheHeadings([]);
  }
}

const WIKI_LINK_RE = /\[\[[^\]]*?\]\]/g;
const wikiLinkMark = Decoration.mark({ class: 'cm-wiki-link' });
const wikiLinkBrokenMark = Decoration.mark({
  class: 'cm-wiki-link cm-wiki-link-broken',
});

export function buildKnownWikilinkTargetSet(pages: PageItem[]): Set<string> {
  const s = new Set<string>();
  for (const page of pages) {
    if (page.kind === 'asset') continue;
    if (page.kind === 'folder') s.add(page.documentPath.toLowerCase());
    const segments = page.documentPath.split('/');
    segments.pop();
    let folderPath = '';
    for (const segment of segments) {
      folderPath = folderPath ? `${folderPath}/${segment}` : segment;
      s.add(folderPath.toLowerCase());
    }
  }
  return s;
}

export function buildSourceWikiLinkLookup(pages: PageItem[]): WikiLinkLookupIndex {
  const documentPaths = createTargetNamespace('document');
  const assetPaths = createTargetNamespace('file');
  for (const page of pages) {
    if (page.kind === 'asset') assetPaths.add(page.documentPath.replace(/^\//, ''));
    else if (page.kind !== 'folder') documentPaths.add(page.documentPath);
  }
  return {
    pages: documentPaths,
    assetPaths,
    assetTargetKeys: buildWikiLinkAssetTargetKeys(assetPaths),
    pagesBySlug: buildPagesBySlugIndex(documentPaths, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(documentPaths, toWikiLinkSlug),
  };
}

export type SourceWikiLinkDestination =
  | { kind: 'external'; url: string }
  | { kind: 'hash'; href: string };

export function resolveSourceWikiLinkDestination(
  target: string,
  anchor: string | null,
  lookup: WikiLinkLookupIndex,
  index: DocumentIndex,
): SourceWikiLinkDestination | null {
  const classified = resolveWikiLinkTarget(target, anchor, lookup);
  if (!classified) return null;
  if (classified.kind === 'external') return { kind: 'external', url: classified.url };
  if (classified.kind === 'asset') {
    const assetPath =
      resolveWikiLinkAssetTarget(classified.url, lookup.assetPaths ?? new Set<string>()) ??
      classified.url.replace(/^\//, '');
    return { kind: 'hash', href: hashFromAssetPath(assetPath) };
  }
  const documentPath =
    resolveWikiLinkTargetPath(classified.documentPath, lookup) ?? classified.documentPath;
  const href = hashFromListedDocOrNewPage(index, lookup.pages, documentPath, classified.anchor);
  return href === null ? null : { kind: 'hash', href };
}

export function wikiLinkSourceClass(
  inner: string,
  lookup: WikiLinkLookupIndex | null,
  knownTargets?: ReadonlySet<string> | null,
): string {
  if (lookup === null) return 'cm-wiki-link';
  const target = inner.split(/[#|]/)[0].trim();
  let resolved = resolvedSourceTargets.get(lookup);
  if (!resolved) {
    resolved = new Map();
    resolvedSourceTargets.set(lookup, resolved);
  }
  let targetResolved = resolved.get(target);
  if (target && targetResolved === undefined) {
    targetResolved = isResolvedWikiLinkTarget(target, lookup);
    resolved.set(target, targetResolved);
  }
  return target &&
    !targetResolved &&
    !knownTargets?.has(target.toLowerCase()) &&
    isLinkValidationVisible()
    ? 'cm-wiki-link cm-wiki-link-broken'
    : 'cm-wiki-link';
}

function buildDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const targetSet = pagesCache ? knownTargetSet : null;

  for (const { from, to } of view.visibleRanges) {
    const text = view.state.doc.sliceString(from, to);
    WIKI_LINK_RE.lastIndex = 0;
    let m = WIKI_LINK_RE.exec(text);
    while (m !== null) {
      const className = wikiLinkSourceClass(m[0].slice(2, -2), wikiLinkLookup, targetSet);
      const mark = className.includes('cm-wiki-link-broken') ? wikiLinkBrokenMark : wikiLinkMark;
      builder.add(from + m.index, from + m.index + m[0].length, mark);
      m = WIKI_LINK_RE.exec(text);
    }
  }
  return builder.finish();
}

const wikiLinkDecorations = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private cacheWarmAtBuild: boolean;
    private validationVisibleAtBuild: boolean;
    private readonly unsubscribePolicy: () => void;

    constructor(view: EditorView) {
      this.cacheWarmAtBuild = pagesCache !== null;
      this.validationVisibleAtBuild = isLinkValidationVisible();
      this.decorations = buildDecorations(view);
      this.unsubscribePolicy = subscribeToLinkValidationPolicy(() => {
        try {
          view.dispatch({});
        } catch {}
      });
      if (!this.cacheWarmAtBuild) this.warmCache(view);
    }

    update(update: ViewUpdate) {
      const cacheNowWarm = pagesCache !== null;
      const validationVisible = isLinkValidationVisible();
      if (
        update.docChanged ||
        update.viewportChanged ||
        (!this.cacheWarmAtBuild && cacheNowWarm) ||
        this.validationVisibleAtBuild !== validationVisible
      ) {
        this.cacheWarmAtBuild = cacheNowWarm;
        this.validationVisibleAtBuild = validationVisible;
        this.decorations = buildDecorations(update.view);
      }
    }

    private warmCache(view: EditorView) {
      getPages()
        .then(() => {
          try {
            view.dispatch({});
          } catch {}
        })
        .catch((err) => {
          console.warn('[wiki-link-source] warmCache fetch failed:', err);
        });
    }

    destroy() {
      this.unsubscribePolicy();
    }
  },
  { decorations: (v) => v.decorations },
);

const WIKI_LINK_FULL_RE = /\[\[([^[\]|#]+?)(?:#([^\]|]+?))?(?:\|([^\]]+?))?\]\]/g;

const wikiLinkClickHandler = EditorView.domEventHandlers({
  mousedown(event: MouseEvent, view: EditorView) {
    if (!event.ctrlKey && !event.metaKey) return false;
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos === null) return false;

    const line = view.state.doc.lineAt(pos);
    WIKI_LINK_FULL_RE.lastIndex = 0;
    let m = WIKI_LINK_FULL_RE.exec(line.text);
    while (m !== null) {
      const start = line.from + m.index;
      const end = start + m[0].length;
      if (pos >= start && pos <= end) {
        const target = m[1]?.trim();
        const anchor = m[2]?.trim() || null;
        if (target) {
          const claimed = claimSingleFileLinkClick(
            { text: target, kind: 'wiki' },
            currentLinkSourcePath(),
            { repeat: event.detail > 1 },
          );
          if (claimed !== null) {
            if (claimed) event.preventDefault();
            return claimed;
          }
          const destination = resolveSourceWikiLinkDestination(
            target,
            anchor,
            wikiLinkLookup ?? EMPTY_WIKI_LINK_LOOKUP,
            currentDocumentIndex(),
          );
          if (!destination) return false;
          event.preventDefault();
          if (destination.kind === 'external') {
            openExternalUrl(destination.url, { newWindow: shouldOpenInNewTab(event) });
          } else if (shouldOpenInNewTab(event)) {
            openHashHrefInNewTab(destination.href);
          } else {
            pushRoute(destination.href);
          }
        }
        return true;
      }
      m = WIKI_LINK_FULL_RE.exec(line.text);
    }
    return false;
  },
});

async function wikiLinkCompletionSource(
  context: CompletionContext,
  currentPath: string | null,
): Promise<CompletionResult | null> {
  const textBefore = context.state.doc.sliceString(0, context.pos);

  const match = textBefore.match(/\[\[([^\]]*)$/);
  if (!match) return null;

  const query = match[1];
  const triggerPos = context.pos - query.length;
  const hashIdx = query.indexOf('#');

  if (hashIdx > 0) {
    const pageTarget = query.slice(0, hashIdx);
    const anchorQuery = query.slice(hashIdx + 1);
    const anchorPos = triggerPos + hashIdx + 1;

    const headings = await getHeadings(pageTarget);
    if (!headings.length) return null;

    const filtered = filterHeadings(headings, anchorQuery);
    if (!filtered.length) return null;

    return {
      from: anchorPos,
      filter: false,
      options: filtered.map((h) => ({
        label: h.text,
        detail: `H${h.level}`,
        apply(view: EditorView, _c: unknown, from: number, to: number) {
          const suffix = view.state.doc.sliceString(to, to + 2) === ']]' ? '' : ']]';
          view.dispatch({
            changes: { from, to, insert: h.slug + suffix },
            selection: { anchor: from + h.slug.length + suffix.length },
          });
        },
      })),
    };
  }

  const [pages, linkContext] = await Promise.all([
    getPages().catch((err) => {
      console.warn('[wiki-link-source] Failed to fetch pages:', err);
      return [] as PageItem[];
    }),
    getWikiLinkContext(currentPath),
  ]);
  const filtered = filterPages(
    pages.filter((p) => p.kind !== 'folder'),
    query,
    linkContext,
  );

  return {
    from: triggerPos,
    filter: false,
    options: filtered.map((p) => ({
      label: p.title,
      detail: p.title !== p.documentPath ? p.documentPath : undefined,
      apply(view: EditorView, _c: unknown, from: number, to: number) {
        const suffix = view.state.doc.sliceString(to, to + 2) === ']]' ? '' : ']]';
        const insert =
          p.kind === 'asset' ? `${p.documentPath}|${p.title}${suffix}` : p.documentPath + suffix;
        view.dispatch({
          changes: { from, to, insert },
          selection: { anchor: from + insert.length },
        });
      },
    })),
  };
}

const wikiLinkTheme = EditorView.theme({
  '.cm-wiki-link': {
    color: 'var(--link-color)',
    fontWeight: '500',
  },
  '.cm-wiki-link:hover': {
    textDecoration: 'underline',
    cursor: 'pointer',
  },
});

export function createWikiLinkSourceExtension(currentPath: string | null = null): Extension {
  return [
    wikiLinkDecorations,
    wikiLinkClickHandler,
    wikiLinkTheme,
    markdownLanguage.data.of({
      autocomplete: (context: CompletionContext) => wikiLinkCompletionSource(context, currentPath),
    }),
  ];
}
