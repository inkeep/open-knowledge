import { Extension } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { EDITOR_BUBBLE_MENU_KEY } from '../bubble-menu/bubble-menu-key';
import { paintNodeMatchHighlights } from './find-node-highlights';
import { findRenderedNodeText } from './find-node-text';
import {
  EMPTY_FIND_STATE,
  type FindCommentText,
  type FindMatch,
  type FindMatchRange,
  type FindMatchTarget,
  type FindOptions,
  type FindReplacePluginState,
} from './find-types';
import { findLiteralMatchesInComments, findLiteralMatchesInDoc } from './literal-matcher';

interface SetFindQueryMeta {
  type: 'setQuery';
  query: string;
  options?: Partial<FindOptions>;
  activeIndex?: number;
  comments?: readonly FindCommentText[];
}

interface SetFindOptionsMeta {
  type: 'setOptions';
  options: Partial<FindOptions>;
  activeIndex?: number;
}

interface SetActiveIndexMeta {
  type: 'setActiveIndex';
  activeIndex: number;
}

interface ClearFindMatchesMeta {
  type: 'clear';
}

type FindReplaceMeta =
  | SetFindQueryMeta
  | SetFindOptionsMeta
  | SetActiveIndexMeta
  | ClearFindMatchesMeta;

export const findReplacePluginKey = new PluginKey<FindReplacePluginState>('findReplace');

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    findReplace: {
      setFindQuery: (
        query: string,
        payload?: {
          options?: Partial<FindOptions>;
          activeIndex?: number;
          comments?: readonly FindCommentText[];
        },
      ) => ReturnType;
      setFindOptions: (options: Partial<FindOptions>, activeIndex?: number) => ReturnType;
      setActiveFindIndex: (activeIndex: number) => ReturnType;
      selectNextFindMatch: () => ReturnType;
      selectPreviousFindMatch: () => ReturnType;
      replaceCurrentFindMatch: (replacement: string) => ReturnType;
      replaceAllFindMatches: (replacement: string) => ReturnType;
      clearFindMatches: () => ReturnType;
    };
  }
}

function findMatches(
  doc: ProseMirrorNode,
  query: string,
  options: FindOptions,
  comments: readonly FindCommentText[],
): FindMatch[] {
  return [
    ...findLiteralMatchesInDoc(doc, query, options, findRenderedNodeText),
    ...findLiteralMatchesInComments(comments, query, options),
  ];
}

function matchSelection(doc: ProseMirrorNode, match: FindMatch): Selection | null {
  switch (match.target) {
    case 'comment':
      return null;
    case 'text':
      return TextSelection.create(doc, match.from, match.to);
    case 'atom':
      return NodeSelection.create(doc, match.from);
    case 'prop':
      return (
        Selection.findFrom(doc.resolve(match.from + 1), 1, true) ??
        Selection.findFrom(doc.resolve(match.from), -1, true)
      );
  }
}

function selectMatch(tr: Transaction, match: FindMatch | undefined): Transaction {
  const selection = match ? matchSelection(tr.doc, match) : null;
  return selection ? tr.setSelection(selection).setMeta(EDITOR_BUBBLE_MENU_KEY, 'hide') : tr;
}

const MATCH_CLASS: Record<FindMatchTarget, string> = {
  text: 'ok-find-match',
  atom: 'ok-find-atom-match',
  prop: 'ok-find-prop-match',
};

function matchDecoration(match: FindMatchRange, active: boolean): Decoration {
  const base = MATCH_CLASS[match.target];
  const attrs = { class: active ? `${base} ${base}-active` : base };
  return match.target === 'text'
    ? Decoration.inline(match.from, match.to, attrs)
    : Decoration.node(match.from, match.to, attrs);
}

function normalizeActiveIndex(activeIndex: number, total: number): number {
  if (total <= 0) return 0;
  if (!Number.isFinite(activeIndex)) return 0;
  return Math.min(Math.max(Math.trunc(activeIndex), 0), total - 1);
}

function recomputeState(
  state: EditorState,
  query: string,
  options: FindOptions,
  activeIndex: number,
  comments: readonly FindCommentText[],
): Omit<FindReplacePluginState, 'ownedSelection'> {
  const matches = findMatches(state.doc, query, options, comments);
  return {
    query,
    options,
    activeIndex: normalizeActiveIndex(activeIndex, matches.length),
    matches,
    comments,
  };
}

function nextIndex(current: number, total: number, direction: 1 | -1): number {
  if (total <= 0) return 0;
  return (normalizeActiveIndex(current, total) + direction + total) % total;
}

export function findNextActiveIndexAfterReplacement(
  matches: readonly FindMatch[],
  replacedFrom: number,
  replacementLength: number,
): number {
  if (matches.length === 0) return 0;
  const replacementEnd = replacedFrom + replacementLength;
  const nextIndex = matches.findIndex(
    (match) => match.target !== 'comment' && match.from >= replacementEnd,
  );
  return nextIndex === -1 ? 0 : nextIndex;
}

export function createReplaceAllFindMatchesTransaction(
  state: EditorState,
  pluginState: FindReplacePluginState,
  replacement: string,
): Transaction | null {
  const textMatches = pluginState.matches.filter((match) => match.target === 'text');
  if (textMatches.length === 0) return null;

  const tr = state.tr;
  for (const match of textMatches.reverse()) {
    tr.insertText(replacement, match.from, match.to);
  }
  const nextMatches = findMatches(
    tr.doc,
    pluginState.query,
    pluginState.options,
    pluginState.comments,
  );
  const activeIndex = normalizeActiveIndex(0, nextMatches.length);
  const nextMatch = nextMatches[activeIndex];
  tr.setMeta(findReplacePluginKey, {
    type: 'setActiveIndex',
    activeIndex,
  } satisfies FindReplaceMeta);
  return selectMatch(tr, nextMatch).scrollIntoView();
}

function selectMatchTransaction(state: EditorState, activeIndex: number): Transaction | null {
  const pluginState = findReplacePluginKey.getState(state);
  const match = pluginState?.matches[activeIndex];
  if (!match) return null;
  const tr = selectMatch(
    state.tr.setMeta(findReplacePluginKey, {
      type: 'setActiveIndex',
      activeIndex,
    } satisfies FindReplaceMeta),
    match,
  );
  return match.target === 'comment' ? tr : tr.scrollIntoView();
}

export function getFindReplaceState(state: EditorState) {
  return findReplacePluginKey.getState(state) ?? EMPTY_FIND_STATE;
}

export function findOwnsSelection(state: EditorState): boolean {
  return getFindReplaceState(state).ownedSelection !== null;
}

function isRemoteDocumentChange(tr: Transaction): boolean {
  const sync = tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined;
  return sync?.isChangeOrigin === true;
}

function ownedSelectionAfter(
  tr: Transaction,
  meta: FindReplaceMeta | undefined,
  owned: Selection | null,
  selection: Selection,
): Selection | null {
  if (meta && tr.selectionSet) return selection;
  if (!owned) return null;
  if (isRemoteDocumentChange(tr)) return selection;
  const mapped = tr.docChanged ? owned.map(tr.doc, tr.mapping) : owned;
  return mapped.eq(selection) ? mapped : null;
}

function applyFindMeta(
  previous: FindReplacePluginState,
  meta: FindReplaceMeta | undefined,
  docChanged: boolean,
  newState: EditorState,
) {
  let { query, options, activeIndex, comments } = previous;

  if (meta?.type === 'setQuery') {
    query = meta.query;
    options = { ...options, ...meta.options };
    activeIndex = meta.activeIndex ?? 0;
    comments = meta.comments ?? comments;
  } else if (meta?.type === 'setOptions') {
    options = { ...options, ...meta.options };
    activeIndex = meta.activeIndex ?? activeIndex;
  } else if (meta?.type === 'setActiveIndex') {
    activeIndex = meta.activeIndex;
  } else if (!docChanged) {
    return previous;
  }

  if (query.length === 0) return { query, options, activeIndex: 0, matches: [], comments };
  return recomputeState(newState, query, options, activeIndex, comments);
}

export function findReplacePlugin(): Plugin {
  return new Plugin({
    key: findReplacePluginKey,
    state: {
      init: () => EMPTY_FIND_STATE,
      apply(tr, previous, _oldState, newState) {
        const meta = tr.getMeta(findReplacePluginKey) as FindReplaceMeta | undefined;
        if (meta?.type === 'clear') return EMPTY_FIND_STATE;

        const next = applyFindMeta(previous, meta, tr.docChanged, newState);
        const ownedSelection = ownedSelectionAfter(
          tr,
          meta,
          previous.ownedSelection,
          newState.selection,
        );
        if (next === previous && ownedSelection === previous.ownedSelection) return previous;
        return { ...next, ownedSelection };
      },
    },
    view(editorView) {
      let clear = () => {};
      const repaint = () => {
        clear();
        clear = paintNodeMatchHighlights(editorView, getFindReplaceState(editorView.state));
      };
      repaint();
      const nodeViewRewrites = new MutationObserver(repaint);
      nodeViewRewrites.observe(editorView.dom, {
        childList: true,
        characterData: true,
        subtree: true,
      });
      return {
        update: repaint,
        destroy() {
          nodeViewRewrites.disconnect();
          clear();
        },
      };
    },
    props: {
      decorations(state) {
        const pluginState = findReplacePluginKey.getState(state);
        if (!pluginState || pluginState.matches.length === 0) return null;

        return DecorationSet.create(
          state.doc,
          pluginState.matches.flatMap((match, index) =>
            match.target === 'comment'
              ? []
              : [matchDecoration(match, index === pluginState.activeIndex)],
          ),
        );
      },
    },
  });
}

export const TiptapFindReplace = Extension.create({
  name: 'findReplace',

  addCommands() {
    return {
      setFindQuery:
        (query, payload) =>
        ({ state, dispatch }) => {
          if (!dispatch) return true;
          dispatch(
            state.tr.setMeta(findReplacePluginKey, {
              type: 'setQuery',
              query,
              options: payload?.options,
              activeIndex: payload?.activeIndex,
              comments: payload?.comments,
            } satisfies FindReplaceMeta),
          );
          return true;
        },

      setFindOptions:
        (options, activeIndex) =>
        ({ state, dispatch }) => {
          if (!dispatch) return true;
          dispatch(
            state.tr.setMeta(findReplacePluginKey, {
              type: 'setOptions',
              options,
              activeIndex,
            } satisfies FindReplaceMeta),
          );
          return true;
        },

      setActiveFindIndex:
        (activeIndex) =>
        ({ state, dispatch }) => {
          if (!dispatch) return true;
          dispatch(
            state.tr.setMeta(findReplacePluginKey, {
              type: 'setActiveIndex',
              activeIndex,
            } satisfies FindReplaceMeta),
          );
          return true;
        },

      selectNextFindMatch:
        () =>
        ({ state, dispatch }) => {
          const pluginState = getFindReplaceState(state);
          const activeIndex = nextIndex(pluginState.activeIndex, pluginState.matches.length, 1);
          const tr = selectMatchTransaction(state, activeIndex);
          if (!tr) return false;
          dispatch?.(tr);
          return true;
        },

      selectPreviousFindMatch:
        () =>
        ({ state, dispatch }) => {
          const pluginState = getFindReplaceState(state);
          const activeIndex = nextIndex(pluginState.activeIndex, pluginState.matches.length, -1);
          const tr = selectMatchTransaction(state, activeIndex);
          if (!tr) return false;
          dispatch?.(tr);
          return true;
        },

      replaceCurrentFindMatch:
        (replacement) =>
        ({ state, dispatch }) => {
          const pluginState = getFindReplaceState(state);
          const match = pluginState.matches[pluginState.activeIndex];
          if (!match || !dispatch) return false;
          if (match.target !== 'text') {
            const skipped = selectMatchTransaction(
              state,
              nextIndex(pluginState.activeIndex, pluginState.matches.length, 1),
            );
            if (!skipped) return false;
            dispatch(skipped);
            return true;
          }

          const tr = state.tr.insertText(replacement, match.from, match.to);
          const nextMatches = findMatches(
            tr.doc,
            pluginState.query,
            pluginState.options,
            pluginState.comments,
          );
          const activeIndex = findNextActiveIndexAfterReplacement(
            nextMatches,
            match.from,
            replacement.length,
          );
          const nextMatch = nextMatches[activeIndex];
          tr.setMeta(findReplacePluginKey, {
            type: 'setActiveIndex',
            activeIndex,
          } satisfies FindReplaceMeta);
          selectMatch(tr, nextMatch).scrollIntoView();
          dispatch(tr);
          return true;
        },

      replaceAllFindMatches:
        (replacement) =>
        ({ state, dispatch }) => {
          const pluginState = getFindReplaceState(state);
          if (!dispatch) return false;
          const tr = createReplaceAllFindMatchesTransaction(state, pluginState, replacement);
          if (!tr) return false;
          dispatch(tr);
          return true;
        },

      clearFindMatches:
        () =>
        ({ state, dispatch }) => {
          if (!dispatch) return true;
          dispatch(
            state.tr.setMeta(findReplacePluginKey, {
              type: 'clear',
            } satisfies FindReplaceMeta),
          );
          return true;
        },
    };
  },

  addProseMirrorPlugins() {
    return [findReplacePlugin()];
  },
});
