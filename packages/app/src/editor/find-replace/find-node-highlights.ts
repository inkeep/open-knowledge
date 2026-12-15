import type { EditorView } from '@tiptap/pm/view';
import type { FindRenderedMatch, FindReplacePluginState } from './find-types';

const MATCH_HIGHLIGHT = 'ok-find-node-match';
const ACTIVE_HIGHLIGHT = 'ok-find-node-match-active';

function renderedTextNode(view: EditorView, match: FindRenderedMatch): Text | null {
  const dom = view.nodeDOM(match.from);
  if (!(dom instanceof HTMLElement)) return null;
  const host =
    match.target === 'prop' ? dom.querySelector(`[data-find-prop="${match.prop}"]`) : dom;
  if (host === null) return null;
  const text = document.createTreeWalker(host, NodeFilter.SHOW_TEXT).nextNode();
  return text instanceof Text && text.data.slice(match.start, match.end) === match.text
    ? text
    : null;
}

function matchRange(view: EditorView, match: FindRenderedMatch): StaticRange | null {
  const text = renderedTextNode(view, match);
  if (text === null) return null;
  return new StaticRange({
    startContainer: text,
    startOffset: match.start,
    endContainer: text,
    endOffset: match.end,
  });
}

function noop(): void {}

export function paintNodeMatchHighlights(
  view: EditorView,
  state: FindReplacePluginState,
): () => void {
  if (typeof CSS === 'undefined' || !('highlights' in CSS)) return noop;
  const resting: StaticRange[] = [];
  const active: StaticRange[] = [];
  state.matches.forEach((match, index) => {
    if (match.target === 'text' || match.target === 'comment') return;
    const range = matchRange(view, match);
    if (range === null) return;
    (index === state.activeIndex ? active : resting).push(range);
  });
  if (resting.length === 0 && active.length === 0) return noop;

  const restingHighlight = new Highlight(...resting);
  const activeHighlight = new Highlight(...active);
  activeHighlight.priority = 1;
  CSS.highlights.set(MATCH_HIGHLIGHT, restingHighlight);
  CSS.highlights.set(ACTIVE_HIGHLIGHT, activeHighlight);
  return () => {
    if (CSS.highlights.get(MATCH_HIGHLIGHT) === restingHighlight) {
      CSS.highlights.delete(MATCH_HIGHLIGHT);
    }
    if (CSS.highlights.get(ACTIVE_HIGHLIGHT) === activeHighlight) {
      CSS.highlights.delete(ACTIVE_HIGHLIGHT);
    }
  };
}
