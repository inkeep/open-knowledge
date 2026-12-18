import { wikiLinkStem } from '@inkeep/openknowledge-core/constants/doc-extensions';
import {
  type BrainSearchCorpus,
  type BrainSearchDocument,
  type BrainSearchKind,
  createBrainSearchCorpus,
  createBrainSearchDocument,
  MAX_BRAIN_SEARCH_LIMIT,
  searchBrainCorpus,
} from '@inkeep/openknowledge-core/search/brain-search';
import { isHiddenPath } from '@inkeep/openknowledge-core/util/doc-name';
import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { wikiLinkTargetForPage } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { t } from '@lingui/core/macro';
import type { Editor } from '@tiptap/core';
import type { ResolvedPos } from '@tiptap/pm/model';
import { PluginKey } from '@tiptap/pm/state';
import { ReactRenderer } from '@tiptap/react';
import Suggestion, { type SuggestionKeyDownProps, type SuggestionProps } from '@tiptap/suggestion';
import { BrainApiUnavailableError } from '@/lib/brain-api-support';
import { hasLinkGraph } from '@/lib/brain-capabilities';
import { brainSetupUnavailableCopy } from '@/lib/cloud-connection-copy';
import { listWikiLinkTargetHeadings } from '@/lib/document-versions-client';
import { type DocumentListing, fetchDocumentListShared } from '@/lib/documents-fetch';
import { listBacklinks, listForwardLinks } from '@/lib/link-graph-client';
import { readLocalSingleFileHost } from '@/lib/local-single-file-host';
import { WikiLinkSuggestionMenu } from '../wiki-link-suggestion/WikiLinkSuggestionMenu';
import { getEditorPath } from './doc-context';
import { suggestionAllow } from './suggestion-allow';
import {
  createSuggestionPopup,
  destroySuggestionPopup,
  type SuggestionPositionState,
} from './suggestion-floating-ui';
import { buildUnresolvedWikiLinkAttrs } from './wiki-link-helpers';

export const wikiLinkSuggestionKey = new PluginKey('wikiLinkSuggestion');

export interface PageItem {
  kind?: 'page' | 'asset' | 'folder';
  documentPath: string;
  title: string;
}

export type WikiLinkSuggestionItem =
  | { kind: 'page'; documentPath: string; title: string }
  | { kind: 'asset'; target: string; path: string; title: string }
  | { kind: FallbackRowKind; documentPath: string; title: string; actionLabel: string }
  | { kind: 'anchor'; documentPath: string; level: number; text: string; slug: string };

export type FallbackRowKind = 'create' | 'link';

interface ParsedQuery {
  mode: 'page' | 'anchor';
  pageTarget: string;
  anchorQuery: string;
}

const MAX_ITEMS = 8;

export interface WikiLinkContext {
  currentPath: string | null;
  connectedPaths: ReadonlySet<string>;
}

const EMPTY_WIKI_LINK_CONTEXT: WikiLinkContext = {
  currentPath: null,
  connectedPaths: new Set(),
};

const SKILL_FOLDER_SEGMENTS: ReadonlySet<string> = new Set(['.agents', '.claude', '.cursor']);

const SKILL_FOLDER_PENALTY = 200;
const LINK_GRAPH_BOOST = 100;
const CURRENT_PAGE_BOOST = 50;

export function isSkillFolderDoc(documentPath: string): boolean {
  return documentPath.split('/').some((segment) => SKILL_FOLDER_SEGMENTS.has(segment));
}

export function autocompleteBoost(documentPath: string, context: WikiLinkContext): number {
  let boost = 0;
  if (isSkillFolderDoc(documentPath)) boost -= SKILL_FOLDER_PENALTY;
  if (context.currentPath !== null && documentPath === context.currentPath) {
    boost += CURRENT_PAGE_BOOST;
  } else if (context.connectedPaths.has(documentPath)) {
    boost += LINK_GRAPH_BOOST;
  }
  return boost;
}

interface SuggestionSearchCorpus<T> {
  fingerprint: string;
  byId: ReadonlyMap<string, T>;
  corpus: BrainSearchCorpus;
}

const PAGE_SEARCH_CORPUS_CACHE_SLOTS = 2;
const cachedPageSearchCorpora = new Map<string, SuggestionSearchCorpus<PageItem>>();
let cachedHeadingSearchCorpus: SuggestionSearchCorpus<HeadingEntry> | null = null;

export function parseQuery(query: string): ParsedQuery {
  const hashIdx = query.indexOf('#');
  if (hashIdx > 0) {
    return {
      mode: 'anchor',
      pageTarget: query.slice(0, hashIdx),
      anchorQuery: query.slice(hashIdx + 1),
    };
  }
  return { mode: 'page', pageTarget: '', anchorQuery: '' };
}

export function filterPages(
  pages: PageItem[],
  query: string,
  context: WikiLinkContext = EMPTY_WIKI_LINK_CONTEXT,
  limit: number = MAX_ITEMS,
): PageItem[] {
  if (!query) {
    return pages
      .map((page, index) => ({ page, index, boost: autocompleteBoost(page.documentPath, context) }))
      .sort((a, b) => b.boost - a.boost || a.index - b.index)
      .slice(0, limit)
      .map((entry) => entry.page);
  }
  const searchCorpus = getCachedPageSearchCorpus(pages);
  return searchBrainCorpus(searchCorpus.corpus, query, {
    intent: 'autocomplete',
    scopes: ['page', 'folder', 'file'],
    limit: MAX_BRAIN_SEARCH_LIMIT,
  })
    .flatMap((result) => {
      const page = searchCorpus.byId.get(result.document.id);
      return page === undefined
        ? []
        : [
            {
              page,
              result,
              adjusted: result.score + autocompleteBoost(page.documentPath, context),
            },
          ];
    })
    .sort(
      (a, b) =>
        b.adjusted - a.adjusted || a.result.document.path.localeCompare(b.result.document.path),
    )
    .slice(0, limit)
    .map((entry) => entry.page);
}

function pageSearchKind(item: PageItem): BrainSearchKind {
  if (item.kind === 'folder') return 'folder';
  if (item.kind === 'asset') return 'file';
  return 'page';
}

function pageSearchId(item: PageItem): string {
  return `${pageSearchKind(item)}:${item.documentPath}`;
}

function pageSearchDocument(item: PageItem): BrainSearchDocument {
  const kind = pageSearchKind(item);
  const document = createBrainSearchDocument({
    kind,
    path: kind === 'page' ? wikiLinkStem(item.documentPath) : item.documentPath,
    title: item.title,
  });
  return { ...document, id: pageSearchId(item) };
}

function getCachedPageSearchCorpus(pages: readonly PageItem[]): SuggestionSearchCorpus<PageItem> {
  const fingerprint = pages
    .map((page) => `${page.kind ?? 'page'}\u0000${page.documentPath}\u0000${page.title}`)
    .join('\u0001');
  const cached = cachedPageSearchCorpora.get(fingerprint);
  if (cached) {
    cachedPageSearchCorpora.delete(fingerprint);
    cachedPageSearchCorpora.set(fingerprint, cached);
    return cached;
  }
  const built: SuggestionSearchCorpus<PageItem> = {
    fingerprint,
    byId: new Map(pages.map((page) => [pageSearchId(page), page])),
    corpus: createBrainSearchCorpus(pages.map(pageSearchDocument)),
  };
  cachedPageSearchCorpora.set(fingerprint, built);
  while (cachedPageSearchCorpora.size > PAGE_SEARCH_CORPUS_CACHE_SLOTS) {
    const oldest = cachedPageSearchCorpora.keys().next().value;
    if (oldest === undefined) break;
    cachedPageSearchCorpora.delete(oldest);
  }
  return built;
}

function getCachedHeadingSearchCorpus(
  headings: readonly HeadingEntry[],
): SuggestionSearchCorpus<HeadingEntry> {
  const fingerprint = headings
    .map((heading) => `${heading.slug}\u0000${heading.level}\u0000${heading.text}`)
    .join('\u0001');
  if (cachedHeadingSearchCorpus?.fingerprint === fingerprint) return cachedHeadingSearchCorpus;
  cachedHeadingSearchCorpus = {
    fingerprint,
    byId: new Map(headings.map((heading) => [`page:${heading.slug}`, heading])),
    corpus: createBrainSearchCorpus(
      headings.map((heading) =>
        createBrainSearchDocument({
          kind: 'page',
          path: heading.slug,
          title: heading.text,
        }),
      ),
    ),
  };
  return cachedHeadingSearchCorpus;
}

export function filterHeadings(headings: HeadingEntry[], anchorQuery: string): HeadingEntry[] {
  if (!anchorQuery) return headings.slice(0, MAX_ITEMS);
  const searchCorpus = getCachedHeadingSearchCorpus(headings);
  return searchBrainCorpus(searchCorpus.corpus, anchorQuery, {
    intent: 'autocomplete',
    limit: MAX_ITEMS,
  })
    .map((result) => searchCorpus.byId.get(result.document.id))
    .filter((heading) => !!heading);
}

export function buildSuggestionItems(
  pages: PageItem[],
  query: string,
  context: WikiLinkContext = EMPTY_WIKI_LINK_CONTEXT,
  fallbackRow: FallbackRowKind = 'create',
): WikiLinkSuggestionItem[] {
  const filtered = filterPages(pages, query, context).filter((item) => item.kind !== 'folder');
  if (filtered.length > 0) {
    return filtered.map((item) =>
      item.kind === 'asset'
        ? {
            kind: 'asset',
            target: item.documentPath,
            path: item.documentPath.replace(/^\//, ''),
            title: item.title,
          }
        : { kind: 'page', documentPath: item.documentPath, title: item.title },
    );
  }

  const attrs = buildUnresolvedWikiLinkAttrs(query);
  if (!attrs) return [];

  const title = query.trim();
  return [
    {
      kind: fallbackRow,
      documentPath: attrs.target,
      title,
      actionLabel:
        fallbackRow === 'link'
          ? t`Insert link to “${title}”`
          : t`Insert unresolved link "${title}"`,
    },
  ];
}

export function buildAnchorItems(
  documentPath: string,
  headings: HeadingEntry[],
  anchorQuery: string,
): WikiLinkSuggestionItem[] {
  return filterHeadings(headings, anchorQuery).map((h) => ({
    kind: 'anchor',
    documentPath,
    level: h.level,
    text: h.text,
    slug: h.slug,
  }));
}

export function computeFallbackAttrs(
  query: string,
): { target: string; alias: string | null; anchor: string | null } | null {
  const { mode, pageTarget, anchorQuery } = parseQuery(query);
  if (mode === 'anchor' && pageTarget) {
    return { target: pageTarget, alias: null, anchor: anchorQuery.trim() || null };
  }
  return buildUnresolvedWikiLinkAttrs(query);
}

export function wikiLinkMatcher(config: {
  $position: ResolvedPos;
}): { range: { from: number; to: number }; query: string; text: string } | null {
  const { $position } = config;
  const textBefore = $position.parent.textBetween(0, $position.parentOffset, undefined, '\ufffc');
  const match = textBefore.match(/\[\[([^\]]*)$/);
  if (!match) return null;

  const query = match[1];
  const blockStart = $position.start();
  const triggerPos = blockStart + textBefore.lastIndexOf('[[');

  return {
    range: { from: triggerPos, to: $position.pos },
    query,
    text: match[0],
  };
}

export interface FetchPagesOptions {
  includeFolders?: boolean;
}

export async function fetchPages(options: FetchPagesOptions = {}): Promise<PageItem[]> {
  const { entries } = await fetchDocumentListShared();
  return pageItemsOf(entries, options);
}

export function pageItemsOf(
  entries: DocumentListing['entries'],
  options: FetchPagesOptions,
): PageItem[] {
  const pages: PageItem[] = [];
  const assets: PageItem[] = [];
  const files: PageItem[] = [];
  const folders: PageItem[] = [];
  for (const entry of entries) {
    if (entry.kind === 'document') {
      if (entry.isSymlink === true || typeof entry.documentPath !== 'string') continue;
      pages.push({
        kind: 'page',
        documentPath: entry.documentPath,
        title: entry.title ?? entry.documentPath,
      });
      continue;
    }
    if (typeof entry.path !== 'string' || entry.path.length === 0) continue;
    const title = entry.path.split('/').pop() ?? entry.path;
    if (entry.kind === 'asset')
      assets.push({ kind: 'asset', documentPath: `/${entry.path}`, title });
    else if (entry.kind === 'file' && !isHiddenPath(entry.path))
      files.push({ kind: 'asset', documentPath: `/${entry.path}`, title });
    else if (entry.kind === 'folder')
      folders.push({ kind: 'folder', documentPath: entry.path, title });
  }
  return options.includeFolders
    ? [...pages, ...assets, ...files, ...folders]
    : [...pages, ...assets, ...files];
}

async function fetchForwardLinkTargets(documentPath: string): Promise<string[]> {
  try {
    const { items } = await listForwardLinks(documentPath);
    return items.flatMap((link) => (link.kind === 'document' ? [link.path] : []));
  } catch (err) {
    console.warn('[wiki-link-suggestion] Failed to fetch forward links:', err);
    return [];
  }
}

async function fetchBacklinkSources(documentPath: string): Promise<string[]> {
  try {
    const { items } = await listBacklinks(documentPath);
    return items.map((link) => link.path);
  } catch (err) {
    console.warn('[wiki-link-suggestion] Failed to fetch backlinks:', err);
    return [];
  }
}

export async function loadWikiLinkContext(currentPath: string | null): Promise<WikiLinkContext> {
  if (!currentPath || !hasLinkGraph()) return EMPTY_WIKI_LINK_CONTEXT;
  const [outgoing, incoming] = await Promise.all([
    fetchForwardLinkTargets(currentPath),
    fetchBacklinkSources(currentPath),
  ]);
  const connectedPaths = new Set<string>([...outgoing, ...incoming]);
  connectedPaths.delete(currentPath);
  return { currentPath, connectedPaths };
}

export function configureWikiLinkSuggestion(editor: Editor) {
  let cachedPages: PageItem[] = [];
  let pagesLoaded = false;
  let pagesPromise: Promise<PageItem[]> | null = null;
  let cachedContext: WikiLinkContext = EMPTY_WIKI_LINK_CONTEXT;
  let contextPromise: Promise<WikiLinkContext> | null = null;
  let cachedHeadings = new Map<string, HeadingEntry[]>();
  let anchorFetchingFor: string | null = null;
  let fetchError: string | null = null;
  let anchorFetchError: string | null = null;

  return Suggestion<WikiLinkSuggestionItem>({
    editor,
    pluginKey: wikiLinkSuggestionKey,
    char: '[[',
    allowedPrefixes: null,
    findSuggestionMatch: wikiLinkMatcher,
    allow: suggestionAllow,

    items: async ({ query }) => {
      const { mode, pageTarget, anchorQuery } = parseQuery(query);

      if (mode === 'anchor') {
        if (!cachedHeadings.has(pageTarget) && anchorFetchingFor !== pageTarget) {
          anchorFetchingFor = pageTarget;
          try {
            const headings = await listWikiLinkTargetHeadings(pageTarget);
            cachedHeadings.set(pageTarget, headings);
            anchorFetchError = null;
          } catch (err) {
            cachedHeadings.set(pageTarget, []);
            if (err instanceof BrainApiUnavailableError && err.reason === 'brain-setting-up') {
              anchorFetchError = brainSetupUnavailableCopy();
            } else {
              console.error('[wiki-link-suggestion] Failed to fetch headings:', err);
              anchorFetchError = t`Failed to load headings for ${pageTarget}. Press Escape and type [[ again to retry.`;
            }
          } finally {
            anchorFetchingFor = null;
          }
        }
        const headings = cachedHeadings.get(pageTarget) ?? [];
        return buildAnchorItems(pageTarget, headings, anchorQuery);
      }

      if (!pagesLoaded) {
        pagesPromise ||= fetchPages();
        contextPromise ||= loadWikiLinkContext(getEditorPath(editor));
        const [pagesResult, contextResult] = await Promise.allSettled([
          pagesPromise,
          contextPromise,
        ]);
        if (pagesResult.status === 'fulfilled') {
          cachedPages = pagesResult.value;
          fetchError = null;
        } else {
          console.error('[wiki-link-suggestion] Failed to fetch pages:', pagesResult.reason);
          fetchError =
            readLocalSingleFileHost() === null
              ? t`Failed to load pages. Press Escape and type [[ again to retry, or continue typing to insert an unresolved link.`
              : t`Failed to load pages. Press Escape and type [[ again to retry, or continue typing to insert a link.`;
          cachedPages = [];
        }
        if (contextResult.status === 'fulfilled') {
          cachedContext = contextResult.value;
        } else {
          console.warn('[wiki-link-suggestion] link context load rejected:', contextResult.reason);
          cachedContext = EMPTY_WIKI_LINK_CONTEXT;
        }
        pagesLoaded = true;
        pagesPromise = null;
        contextPromise = null;
      }
      return buildSuggestionItems(
        cachedPages,
        query,
        cachedContext,
        readLocalSingleFileHost() === null ? 'create' : 'link',
      );
    },

    command: ({ editor, range, props: item }) => {
      try {
        let attrs: { target: string; alias: string | null; anchor: string | null } | null = null;

        if (item.kind === 'page') {
          attrs = {
            target: wikiLinkTargetForPage(
              item.documentPath,
              cachedPages
                .filter((page) => page.kind !== 'folder' && page.kind !== 'asset')
                .map((page) => page.documentPath),
            ),
            alias: null,
            anchor: null,
          };
        } else if (item.kind === 'asset') {
          attrs = { target: item.target, alias: item.title, anchor: null };
        } else if (item.kind === 'anchor') {
          attrs = { target: item.documentPath, alias: null, anchor: item.slug };
        } else if (item.kind === 'create' || item.kind === 'link') {
          attrs = buildUnresolvedWikiLinkAttrs(item.title);
        }

        if (!attrs) return;

        editor.chain().focus().deleteRange(range).insertContent({ type: 'wikiLink', attrs }).run();
      } catch (err) {
        console.error('[wiki-link-suggestion] command failed', { item, range }, err);
      }
    },

    render: () => {
      let renderer: ReactRenderer<typeof WikiLinkSuggestionMenu> | null = null;
      let currentProps: SuggestionProps<WikiLinkSuggestionItem> | null = null;
      let selectedIndex = 0;
      const posState: SuggestionPositionState = { popup: null, stopAutoUpdate: null };

      let doPosition: (() => void) | null = null;
      let reveal: (() => void) | null = null;

      const onSelect = (item: WikiLinkSuggestionItem) => {
        currentProps?.command(item);
      };

      function computeMenuProps(
        props: SuggestionProps<WikiLinkSuggestionItem>,
        loadingOverride: boolean | null,
        onSelectCb: (item: WikiLinkSuggestionItem) => void,
      ) {
        const { mode, pageTarget, anchorQuery } = parseQuery(props.query ?? '');
        const loading =
          loadingOverride !== null
            ? loadingOverride
            : mode === 'anchor'
              ? !cachedHeadings.has(pageTarget)
              : !pagesLoaded;
        const items = props.items ?? [];
        const onlyCreateFallback =
          items.length === 1 && (items[0]?.kind === 'create' || items[0]?.kind === 'link');
        return {
          items,
          query: props.query ?? '',
          selectedIndex,
          onSelect: onSelectCb,
          loading,
          error: mode === 'page' ? fetchError : anchorFetchError,
          mode,
          pageTarget,
          anchorQuery,
          hasMore: !onlyCreateFallback && items.length >= MAX_ITEMS,
        };
      }

      const rerender = (loadingOverride: boolean | null) => {
        if (!renderer || !currentProps) return;
        renderer.updateProps(computeMenuProps(currentProps, loadingOverride, onSelect));
      };

      const fallbackInsert = () => {
        if (!currentProps) return;
        const { editor, range } = currentProps;
        const attrs = computeFallbackAttrs(currentProps.query ?? '');
        if (!attrs) return;

        try {
          editor
            .chain()
            .focus()
            .deleteRange(range)
            .insertContent({ type: 'wikiLink', attrs })
            .run();
        } catch (err) {
          console.error('[wiki-link-suggestion] fallback insert error:', err);
        }
      };

      return {
        onBeforeStart(props: SuggestionProps<WikiLinkSuggestionItem>) {
          currentProps = props;
          selectedIndex = 0;

          const result = createSuggestionPopup(() => currentProps, 'wiki-link-suggestion', {
            clipToEditorPane: true,
          });
          posState.popup = result.popup;
          doPosition = result.doPosition;
          reveal = result.reveal;

          renderer = new ReactRenderer(WikiLinkSuggestionMenu, {
            props: computeMenuProps(props, true, onSelect),
            editor: props.editor,
          });
          result.popup.appendChild(renderer.element);
          posState.stopAutoUpdate = result.startAutoUpdate();
        },

        onBeforeUpdate(props: SuggestionProps<WikiLinkSuggestionItem>) {
          const prevMode = currentProps ? parseQuery(currentProps.query ?? '').mode : null;
          const nextMode = parseQuery(props.query ?? '').mode;
          currentProps = props;
          if (prevMode !== nextMode) {
            selectedIndex = 0;
            rerender(true);
          }
        },

        onStart(props: SuggestionProps<WikiLinkSuggestionItem>) {
          currentProps = props;
          selectedIndex = 0;
          rerender(null);
          reveal?.();
        },

        onUpdate(props: SuggestionProps<WikiLinkSuggestionItem>) {
          currentProps = props;
          selectedIndex = Math.min(selectedIndex, Math.max(0, props.items.length - 1));
          rerender(null);
          doPosition?.();
        },

        onKeyDown({ event }: SuggestionKeyDownProps) {
          if (!currentProps) return false;
          const items = currentProps.items;

          if (event.key === 'ArrowDown') {
            if (items.length === 0) return false;
            selectedIndex = (selectedIndex + 1) % items.length;
            rerender(null);
            return true;
          }
          if (event.key === 'ArrowUp') {
            if (items.length === 0) return false;
            selectedIndex = (selectedIndex - 1 + items.length) % items.length;
            rerender(null);
            return true;
          }
          if (event.key === 'Enter' || event.key === 'Tab') {
            const item = items[selectedIndex];
            if (item) {
              currentProps.command(item);
            } else {
              fallbackInsert();
            }
            return true;
          }
          if (event.key === 'Escape') {
            return false;
          }
          return false;
        },

        onExit() {
          destroySuggestionPopup(posState);
          doPosition = null;
          reveal = null;
          renderer?.destroy();
          renderer = null;
          currentProps = null;
          selectedIndex = 0;
          cachedPages = [];
          cachedContext = EMPTY_WIKI_LINK_CONTEXT;
          cachedHeadings = new Map();
          fetchError = null;
          anchorFetchError = null;
          pagesLoaded = false;
          pagesPromise = null;
          contextPromise = null;
          anchorFetchingFor = null;
        },
      };
    },
  });
}
