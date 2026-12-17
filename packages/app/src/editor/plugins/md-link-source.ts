import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { type EditorState, type Extension, Facet, RangeSetBuilder } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import {
  type MarkdownLinkMatch,
  markdownLinkScanner,
} from '@inkeep/openknowledge-core/markdown/inline-link';
import { matchesPrimaryModifier } from '@/lib/keyboard-shortcuts';
import { readLocalSingleFileHost } from '@/lib/local-single-file-host';
import { hashFromAssetPath } from '../../lib/doc-hash';
import { computeLinkResolutionState, resolveLinkedFile } from '../extensions/link-resolution';
import { claimFileUrlLinkClick, isFileUrlHref, opensFileUrlLink } from '../file-url-link-click';
import {
  classifyCurrentMarkdownHref,
  currentLinkSourcePath,
  navigateToMarkdownTarget,
  openHashHrefInNewTab,
  openMarkdownTargetInNewTab,
  shouldOpenInNewTab,
} from '../internal-link-helpers';
import {
  isLinkValidationVisible,
  subscribeToLinkValidationPolicy,
} from '../link-validation-policy';
import type { PageListCacheSnapshot } from '../page-list-cache';
import { getPageListCache, subscribePageListCache } from '../page-list-cache';
import { claimSingleFileLinkClick } from '../single-file-link-click';

const internalLinkMark = Decoration.mark({ class: 'cm-md-internal-link' });
const brokenInternalLinkMark = Decoration.mark({
  class: 'cm-md-internal-link cm-md-link-broken',
});

export function markdownSourceLinkClass(
  href: string,
  sourceDocumentPath: string,
  cache: PageListCacheSnapshot | null,
): string | null {
  const state = computeLinkResolutionState(href, sourceDocumentPath, cache);
  if (state === 'external') return null;
  return state === 'unresolved' && isLinkValidationVisible()
    ? 'cm-md-internal-link cm-md-link-broken'
    : 'cm-md-internal-link';
}

function markdownSourceLinkMark(
  href: string,
  sourceDocumentPath: string,
  cache: PageListCacheSnapshot | null,
): Decoration | null {
  const className = markdownSourceLinkClass(href, sourceDocumentPath, cache);
  if (className === null) return null;
  return className.includes('cm-md-link-broken') ? brokenInternalLinkMark : internalLinkMark;
}

interface TextSpan {
  from: number;
  to: number;
}

type SyntaxTree = ReturnType<typeof syntaxTree>;

const INLINE_BLOCKS = new Set(['Paragraph', 'SetextHeading1', 'SetextHeading2']);

function inlineBlockAround(tree: SyntaxTree, pos: number, side: -1 | 1): TextSpan | null {
  let node = tree.resolve(pos, side);
  while (!INLINE_BLOCKS.has(node.name)) {
    if (!node.parent) return null;
    node = node.parent;
  }
  return { from: node.from, to: node.to };
}

interface LinkText {
  text: string;
  code: TextSpan[];
}

function linkTextOf(state: EditorState, tree: SyntaxTree, block: TextSpan): LinkText {
  const parts: string[] = [];
  const code: TextSpan[] = [];
  let copied = block.from;
  tree.iterate({
    from: block.from,
    to: block.to,
    enter(node) {
      const from = Math.max(node.from, block.from);
      const to = Math.min(node.to, block.to);
      if (node.name === 'InlineCode') {
        code.push({ from: from - block.from, to: to - block.from });
        return false;
      }
      if (node.name === 'QuoteMark' && to > copied) {
        parts.push(state.doc.sliceString(copied, from), ' '.repeat(to - from));
        copied = to;
        return false;
      }
    },
  });
  parts.push(state.doc.sliceString(copied, block.to));
  return { text: parts.join(''), code };
}

function* linksOutsideCode({
  text,
  code,
}: LinkText): Generator<MarkdownLinkMatch, void, undefined> {
  const openers = /\\.|!?\[/g;
  const linkAt = markdownLinkScanner(text);
  let next = 0;
  const firstCodeEndingAfter = (offset: number) => {
    let span = code[next];
    while (span && span.to <= offset) span = code[++next];
    return span;
  };
  for (let opener = openers.exec(text); opener; opener = openers.exec(text)) {
    if (opener[0][0] === '\\') continue;
    const codeAtOpener = firstCodeEndingAfter(opener.index);
    if (codeAtOpener && codeAtOpener.from <= opener.index) {
      openers.lastIndex = codeAtOpener.to;
      continue;
    }
    const link = linkAt(opener.index);
    if (!link) continue;
    const labelStart = link.start + (text[link.start] === '!' ? 2 : 1);
    const codeAfterLabel = firstCodeEndingAfter(labelStart + link.label.length);
    if (codeAfterLabel && codeAfterLabel.from < link.end) continue;
    yield link;
    openers.lastIndex = link.end;
  }
}

function linkBlocksIn(state: EditorState, tree: SyntaxTree, from: number, to: number): TextSpan[] {
  const blocks: TextSpan[] = [];
  for (let pos = from; pos <= to; ) {
    const line = state.doc.lineAt(pos);
    const textEnd = line.from + line.text.trimEnd().length;
    const inlineBlock = textEnd > line.from ? inlineBlockAround(tree, textEnd, -1) : null;
    const block = inlineBlock ?? line;
    blocks.push({ from: Math.max(block.from, from), to: Math.min(block.to, to) });
    pos = Math.max(block.to, line.to) + 1;
  }
  return blocks;
}

const fileUrlLinksOpen = Facet.define<boolean, boolean>({
  combine: (values) => values.every(Boolean),
});

function sourceLinkMark(
  href: string,
  sourceDocumentPath: string,
  cache: PageListCacheSnapshot | null,
  opensFileUrlLinks: boolean,
): Decoration | null {
  if (isFileUrlHref(href)) {
    return opensFileUrlLinks && opensFileUrlLink(href) ? internalLinkMark : null;
  }
  return (
    markdownSourceLinkMark(href, sourceDocumentPath, cache) ??
    (readLocalSingleFileHost() === 'desktop' && /^[a-z]:/i.test(href.trim())
      ? internalLinkMark
      : null)
  );
}

function buildDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const sourceDocumentPath = currentLinkSourcePath();
  const cache = getPageListCache();
  const { state } = view;
  const tree = syntaxTree(state);
  for (const range of view.visibleRanges) {
    for (const block of linkBlocksIn(state, tree, range.from, range.to)) {
      for (const link of linksOutsideCode(linkTextOf(state, tree, block))) {
        const mark = link.image
          ? null
          : sourceLinkMark(link.href, sourceDocumentPath, cache, state.facet(fileUrlLinksOpen));
        if (mark) {
          builder.add(block.from + link.start, block.from + link.end, mark);
        }
      }
    }
  }
  return builder.finish();
}

const mdLinkDecorations = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private cacheAtBuild: PageListCacheSnapshot | null;
    private validationVisibleAtBuild: boolean;
    private readonly unsubscribePageList: () => void;
    private readonly unsubscribePolicy: () => void;

    constructor(view: EditorView) {
      this.cacheAtBuild = getPageListCache();
      this.validationVisibleAtBuild = isLinkValidationVisible();
      this.decorations = buildDecorations(view);
      this.unsubscribePageList = subscribePageListCache((snapshot) => {
        if (this.cacheAtBuild === snapshot) return;
        queueMicrotask(() => {
          try {
            view.dispatch({});
          } catch {}
        });
      });
      this.unsubscribePolicy = subscribeToLinkValidationPolicy(() => {
        try {
          view.dispatch({});
        } catch {}
      });
    }
    update(update: ViewUpdate) {
      const cache = getPageListCache();
      const validationVisible = isLinkValidationVisible();
      if (
        update.docChanged ||
        update.viewportChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state) ||
        this.cacheAtBuild !== cache ||
        this.validationVisibleAtBuild !== validationVisible
      ) {
        this.cacheAtBuild = cache;
        this.validationVisibleAtBuild = validationVisible;
        this.decorations = buildDecorations(update.view);
      }
    }
    destroy() {
      this.unsubscribePageList();
      this.unsubscribePolicy();
    }
  },
  { decorations: (v) => v.decorations },
);

function isPointerInside(pos: number, assoc: number, from: number, to: number): boolean {
  if (pos === from) return assoc > 0;
  if (pos === to) return assoc < 0;
  return pos > from && pos < to;
}

const mdLinkClickHandler = EditorView.domEventHandlers({
  mousedown(event: MouseEvent, view: EditorView) {
    if (!event.ctrlKey && !event.metaKey) return false;
    const hit = view.posAndSideAtCoords({ x: event.clientX, y: event.clientY });
    if (hit === null) return false;
    const { pos, assoc } = hit;
    const line = view.state.doc.lineAt(pos);
    const tree = ensureSyntaxTree(view.state, line.to, 50) ?? syntaxTree(view.state);
    const block = inlineBlockAround(tree, pos, assoc) ?? line;

    const links = linksOutsideCode(linkTextOf(view.state, tree, block));
    for (const { image, href, start, end } of links) {
      if (block.from + start > pos) break;
      if (isPointerInside(pos, assoc, block.from + start, block.from + end)) {
        if (!image && isFileUrlHref(href)) {
          if (event.button !== 0 || !matchesPrimaryModifier(event)) return false;
          if (!view.state.facet(fileUrlLinksOpen)) return false;
          const opens = claimFileUrlLinkClick(href, { repeat: event.detail > 1 }) === true;
          if (opens) event.preventDefault();
          return opens;
        }
        const claimed = image
          ? null
          : claimSingleFileLinkClick({ text: href, kind: 'markdown' }, currentLinkSourcePath(), {
              repeat: event.detail > 1,
            });
        if (claimed !== null) {
          if (claimed) event.preventDefault();
          return claimed;
        }
        const target = image ? null : classifyCurrentMarkdownHref(href);
        if (target && target.kind !== 'external') {
          const sourceDocumentPath = currentLinkSourcePath();
          const cache = getPageListCache();
          const state = computeLinkResolutionState(href, sourceDocumentPath, cache);
          if (state === 'unresolved') {
            return false;
          }
          if (target.kind === 'asset' || state === 'asset') {
            const linked =
              cache === null
                ? null
                : resolveLinkedFile(href, sourceDocumentPath, cache, { literal: false });
            if (linked === null) return false;
            event.preventDefault();
            if (linked.kind === 'file') {
              openHashHrefInNewTab(hashFromAssetPath(linked.path));
            } else {
              openMarkdownTargetInNewTab({ documentPath: linked.documentPath, anchor: null });
            }
            return true;
          }
          event.preventDefault();
          if (target.kind === 'doc' && shouldOpenInNewTab(event)) {
            openMarkdownTargetInNewTab(target);
            return true;
          }
          navigateToMarkdownTarget(target);
          return true;
        }
      }
    }
    return false;
  },
});

const mdLinkTheme = EditorView.theme({
  '.cm-md-internal-link': {
    color: 'var(--link-color)',
    fontWeight: '500',
  },
  '.cm-md-internal-link:hover': {
    textDecoration: 'underline',
    cursor: 'pointer',
  },
});

export function createMdLinkSourceExtension(
  options: { readonly opensFileUrlLinks?: boolean } = {},
): Extension {
  return [
    fileUrlLinksOpen.of(options.opensFileUrlLinks ?? true),
    mdLinkDecorations,
    mdLinkClickHandler,
    mdLinkTheme,
  ];
}
