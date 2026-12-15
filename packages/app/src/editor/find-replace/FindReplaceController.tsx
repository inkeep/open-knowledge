import type { Editor } from '@tiptap/core';
import {
  type Dispatch,
  type Ref,
  type SetStateAction,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import {
  commentFindTexts,
  requestCommentFindScroll,
  showCommentFindMatches,
} from '@/comments/comment-find';
import { useCommentsAvailable } from '@/comments/provider';
import { revealComments } from '@/comments/reveal-queue';
import { useCommentThreads } from '@/comments/v1-store';
import { getEditorForDoc, subscribeEditorRegistry } from '@/editor/active-editor';
import { getEditorPageId, subscribeEditorPageId } from '@/editor/extensions/doc-context';
import { getFullPageCmEntryForDoc } from '@/editor/full-page-cm-views';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { DIAGNOSTIC_PAGE, noteFindForDiagnostics } from '@/lib/local-diagnostics/page-lifecycle';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { mark } from '@/lib/perf/mark';
import { getEditorView } from '../utils/get-editor-view';
import { FindReplaceBar } from './FindReplaceBar';
import { EMPTY_FIND_STATE, type FindCommentText } from './find-types';
import { getFindReplaceState } from './tiptap-find-replace-extension';

export interface FindReplaceHandle {
  openFind(docName: string): void;
}

export interface FindReplaceCover {
  readonly host: HTMLElement;
  readonly onPageMatch: () => void;
  readonly onFindClose: () => void;
}

interface FindReplaceControllerProps {
  ref?: Ref<FindReplaceHandle>;
  activeDocName: string | null;
  isSourceMode: boolean;
  cover?: FindReplaceCover | null;
}

interface FindReplaceUiState {
  open: boolean;
  replaceOpen: boolean;
  query: string;
  replacement: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  activeIndex: number;
}

interface MatchSummary {
  current: number;
  total: number;
  replaceable: boolean;
  inComment: boolean;
}

const EMPTY_MATCH_SUMMARY: MatchSummary = {
  current: 0,
  total: 0,
  replaceable: false,
  inComment: false,
};
const NO_COMMENTS: readonly FindCommentText[] = [];
const MAX_SELECTION_PREFILL_LENGTH = 120;
const FIND_QUERY_DISPATCH_DELAY_MS = 100;

function useActiveEditor(activeDocName: string | null): Editor | null {
  return useSyncExternalStore(
    subscribeEditorRegistry,
    () => (activeDocName ? getEditorForDoc(activeDocName) : null),
    () => null,
  );
}

function useEditorPageId(editor: Editor | null): string | null {
  return useSyncExternalStore(
    (listener) => (editor === null ? () => {} : subscribeEditorPageId(editor, listener)),
    () => (editor === null ? null : getEditorPageId(editor)),
    () => null,
  );
}

function useFindCommentTexts(editor: Editor | null, open: boolean): readonly FindCommentText[] {
  const available = useCommentsAvailable();
  const pageId = useEditorPageId(editor);
  const reads = open && available && pageId !== null;
  const snapshot = useCommentThreads(pageId, { enabled: reads });
  return reads ? commentFindTexts(snapshot.threads) : NO_COMMENTS;
}

function selectedTextForFind(editor: Editor | null): string | null {
  if (!editor || editor.isDestroyed) return null;
  const { from, to, empty } = editor.state.selection;
  if (empty) return null;
  const text = editor.state.doc.textBetween(from, to, '\n', '\n').trim();
  if (text.length === 0 || text.length > MAX_SELECTION_PREFILL_LENGTH) return null;
  if (text.includes('\n')) return null;
  return text;
}

function matchSummaryFromEditor(editor: Editor): MatchSummary {
  const pluginState = getFindReplaceState(editor.state);
  return {
    current: pluginState.matches.length === 0 ? 0 : pluginState.activeIndex + 1,
    total: pluginState.matches.length,
    replaceable: pluginState.matches.some((match) => match.target === 'text'),
    inComment: pluginState.matches[pluginState.activeIndex]?.target === 'comment',
  };
}

type FindQuery = Pick<FindReplaceUiState, 'query' | 'caseSensitive' | 'wholeWord'> & {
  comments: readonly FindCommentText[];
};

function dispatchFindQuery(
  editor: Editor,
  { query, caseSensitive, wholeWord, comments }: FindQuery,
  activeIndex: number,
) {
  const docSize = editor.state.doc.content.size;
  const finished =
    query === '' ? null : noteFindForDiagnostics({ queryLength: query.length, docSize });
  const startTime = performance.now();
  editor.commands.setFindQuery(query, {
    options: { caseSensitive, wholeWord },
    activeIndex,
    comments,
  });
  const duration = performance.now() - startTime;
  if (finished === null) return;
  const matches = getFindReplaceState(editor.state).matches.length;
  finished(matches);
  mark(
    'ok/find/query',
    {
      source: 'editor',
      page: DIAGNOSTIC_PAGE,
      queryLength: query.length,
      matches,
      docSize,
      caseSensitive,
      wholeWord,
    },
    { startTime, duration },
  );
}

function isSameMatchSummary(a: MatchSummary, b: MatchSummary): boolean {
  return (
    a.current === b.current &&
    a.total === b.total &&
    a.replaceable === b.replaceable &&
    a.inComment === b.inComment
  );
}

function openFindForEditor(
  editor: Editor | null,
  replaceOpen: boolean,
  setFindState: Dispatch<SetStateAction<FindReplaceUiState>>,
): void {
  const selectedText = selectedTextForFind(editor);
  setFindState((prev) => ({
    ...prev,
    open: true,
    replaceOpen,
    query: selectedText ?? prev.query,
    activeIndex: 0,
  }));
}

function closeFindForEditor(
  editor: Editor | null,
  setFindState: Dispatch<SetStateAction<FindReplaceUiState>>,
  setMatchSummary: Dispatch<SetStateAction<MatchSummary>>,
  cover: FindReplaceCover | null,
): void {
  const findHadFocus = document.activeElement?.closest('[data-find-overlay]') != null;
  if (editor && !editor.isDestroyed) {
    editor.commands.clearFindMatches();
    editor.commands.focus(null, { scrollIntoView: false });
  }
  setFindState((prev) => ({ ...prev, open: false, activeIndex: 0 }));
  setMatchSummary(EMPTY_MATCH_SUMMARY);
  if (findHadFocus) cover?.onFindClose();
}

function focusAndSelect(input: HTMLInputElement | null): void {
  input?.focus();
  input?.select();
}

function activeMatchIsInComment(editor: Editor): boolean {
  const { matches, activeIndex } = getFindReplaceState(editor.state);
  return matches[activeIndex]?.target === 'comment';
}

function showActivePageMatch(editor: Editor | null, cover: FindReplaceCover | null): void {
  if (!editor || editor.isDestroyed || activeMatchIsInComment(editor)) return;
  cover?.onPageMatch();
  scrollActiveFindMatchIntoView(editor);
}

function showActiveFindMatch(editor: Editor | null, cover: FindReplaceCover | null): void {
  if (!editor || editor.isDestroyed) return;
  if (!activeMatchIsInComment(editor)) {
    showActivePageMatch(editor, cover);
    return;
  }
  revealComments('doc');
  requestCommentFindScroll();
}

function scrollActiveFindMatchIntoView(editor: Editor | null): void {
  if (!editor || editor.isDestroyed || typeof window === 'undefined') return;

  window.requestAnimationFrame(() => {
    if (editor.isDestroyed) return;

    const view = getEditorView(editor);
    if (!view) return;

    const activeMatch = view.dom.querySelector(
      '.ok-find-match-active, .ok-find-atom-match-active, .ok-find-prop-match-active [data-find-prop]',
    );
    if (activeMatch instanceof HTMLElement) {
      activeMatch.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'auto' });
    }
  });
}

export function FindReplaceController({
  ref,
  activeDocName,
  isSourceMode,
  cover = null,
}: FindReplaceControllerProps) {
  const coverHost = cover?.host ?? null;
  const editor = useActiveEditor(activeDocName);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const previousEditorRef = useRef<Editor | null>(null);
  const previousDocNameRef = useRef<string | null>(activeDocName);
  const activeIndexRef = useRef(0);
  const [findState, setFindState] = useState<FindReplaceUiState>({
    open: false,
    replaceOpen: false,
    query: '',
    replacement: '',
    caseSensitive: false,
    wholeWord: false,
    activeIndex: 0,
  });
  const [matchSummary, setMatchSummary] = useState<MatchSummary>(EMPTY_MATCH_SUMMARY);
  const findComments = useFindCommentTexts(editor, findState.open && !isSourceMode);

  useEffect(() => {
    if (previousDocNameRef.current === activeDocName) return;
    previousDocNameRef.current = activeDocName;
    setFindState((prev) => ({ ...prev, activeIndex: 0 }));
  }, [activeDocName]);

  useEffect(() => {
    activeIndexRef.current = findState.activeIndex;
  }, [findState.activeIndex]);

  useEffect(() => {
    const previousEditor = previousEditorRef.current;
    if (previousEditor && previousEditor !== editor && !previousEditor.isDestroyed) {
      previousEditor.commands.clearFindMatches();
    }
    previousEditorRef.current = editor;
  }, [editor]);

  useLayoutEffect(() => {
    void coverHost;
    if (!findState.open) return;
    const focused = document.activeElement;
    if (focused === null || focused === document.body) findInputRef.current?.focus();
  }, [coverHost, findState.open]);

  useEffect(() => {
    if (!findState.open || !findInputRef.current) return;
    const handle = requestAnimationFrame(() => focusAndSelect(findInputRef.current));
    return () => cancelAnimationFrame(handle);
  }, [findState.open]);

  useEffect(() => {
    if (!findState.open || !isSourceMode) return;
    setFindState((prev) => ({ ...prev, open: false, activeIndex: 0 }));
  }, [findState.open, isSourceMode]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      setMatchSummary(EMPTY_MATCH_SUMMARY);
      return;
    }

    if (!findState.open || isSourceMode) {
      editor.commands.clearFindMatches();
      setMatchSummary(EMPTY_MATCH_SUMMARY);
      return;
    }

    const handle = window.setTimeout(() => {
      if (editor.isDestroyed) return;
      dispatchFindQuery(
        editor,
        {
          query: findState.query,
          caseSensitive: findState.caseSensitive,
          wholeWord: findState.wholeWord,
          comments: findComments,
        },
        activeIndexRef.current,
      );

      const nextSummary = matchSummaryFromEditor(editor);
      setMatchSummary((prev) => (isSameMatchSummary(prev, nextSummary) ? prev : nextSummary));
    }, FIND_QUERY_DISPATCH_DELAY_MS);

    return () => window.clearTimeout(handle);
  }, [
    editor,
    findState.open,
    findState.query,
    findState.caseSensitive,
    findState.wholeWord,
    findComments,
    isSourceMode,
  ]);

  useEffect(() => {
    if (!editor || editor.isDestroyed || !findState.open || isSourceMode) return;
    showCommentFindMatches(getFindReplaceState(editor.state));
    const onTransaction = () => {
      const pluginState = getFindReplaceState(editor.state);
      showCommentFindMatches(pluginState);
      const nextSummary = matchSummaryFromEditor(editor);
      setMatchSummary((prev) => (isSameMatchSummary(prev, nextSummary) ? prev : nextSummary));
      setFindState((prev) =>
        prev.activeIndex === pluginState.activeIndex
          ? prev
          : { ...prev, activeIndex: pluginState.activeIndex },
      );
    };
    editor.on('transaction', onTransaction);
    return () => {
      editor.off('transaction', onTransaction);
      showCommentFindMatches(EMPTY_FIND_STATE);
    };
  }, [editor, findState.open, isSourceMode]);

  const showFoundMatch = useEffectEvent(() => showActiveFindMatch(editor, cover));
  const closeFindFromKeyboard = useEffectEvent(() =>
    closeFindForEditor(editor, setFindState, setMatchSummary, cover),
  );

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!activeDocName || isSourceMode || event.defaultPrevented) return;
      if (matchesKeyboardShortcut(event, 'find')) {
        if (isOverlayLayerOpen()) return;
        event.preventDefault();
        if (findState.open) {
          focusAndSelect(findInputRef.current);
        } else {
          openFindForEditor(editor, false, setFindState);
        }
        return;
      }

      if (matchesKeyboardShortcut(event, 'replace')) {
        if (isOverlayLayerOpen()) return;
        event.preventDefault();
        if (findState.open) {
          setFindState((prev) => ({ ...prev, replaceOpen: true }));
          focusAndSelect(findInputRef.current);
        } else {
          openFindForEditor(editor, true, setFindState);
        }
        return;
      }

      if (findState.open) {
        const isFindNext = matchesKeyboardShortcut(event, 'find-next');
        const isFindPrevious = matchesKeyboardShortcut(event, 'find-previous');
        if (isFindNext || isFindPrevious) {
          if (isOverlayLayerOpen()) return;
          event.preventDefault();
          const didSelect = isFindPrevious
            ? editor?.commands.selectPreviousFindMatch()
            : editor?.commands.selectNextFindMatch();
          if (didSelect) showFoundMatch();
          return;
        }
      }

      if (event.key === 'Escape' && findState.open) {
        if (isOverlayLayerOpen()) return;
        event.preventDefault();
        closeFindFromKeyboard();
      }
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeDocName, editor, findState.open, isSourceMode]);

  useImperativeHandle(
    ref,
    () => ({
      openFind(docName) {
        if (docName !== activeDocName) return;
        if (isSourceMode || editor === null) {
          const source = getFullPageCmEntryForDoc(docName);
          source?.commands?.openFind(source.view);
          return;
        }
        if (!findState.open) flushSync(() => openFindForEditor(editor, false, setFindState));
        focusAndSelect(findInputRef.current);
      },
    }),
    [activeDocName, editor, findState.open, isSourceMode],
  );

  function applyFindQueryToEditor(): boolean {
    if (!editor || editor.isDestroyed) return false;
    dispatchFindQuery(editor, { ...findState, comments: findComments }, activeIndexRef.current);
    return true;
  }

  function syncSummaryFromEditor() {
    if (!editor || editor.isDestroyed) return;
    const pluginState = getFindReplaceState(editor.state);
    const nextSummary = matchSummaryFromEditor(editor);
    setMatchSummary((prev) => (isSameMatchSummary(prev, nextSummary) ? prev : nextSummary));
    setFindState((prev) =>
      prev.activeIndex === pluginState.activeIndex
        ? prev
        : { ...prev, activeIndex: pluginState.activeIndex },
    );
  }

  function closeFind() {
    closeFindForEditor(editor, setFindState, setMatchSummary, cover);
  }

  function selectNext() {
    if (!editor || editor.isDestroyed) return;
    applyFindQueryToEditor();
    const didSelect = editor.commands.selectNextFindMatch();
    if (didSelect) showActiveFindMatch(editor, cover);
    syncSummaryFromEditor();
  }

  function selectPrevious() {
    if (!editor || editor.isDestroyed) return;
    applyFindQueryToEditor();
    const didSelect = editor.commands.selectPreviousFindMatch();
    if (didSelect) showActiveFindMatch(editor, cover);
    syncSummaryFromEditor();
  }

  function replaceCurrent() {
    if (!editor || editor.isDestroyed) return;
    applyFindQueryToEditor();
    const didReplace = editor.commands.replaceCurrentFindMatch(findState.replacement);
    if (didReplace) showActivePageMatch(editor, cover);
    syncSummaryFromEditor();
  }

  function replaceAll() {
    if (!editor || editor.isDestroyed) return;
    applyFindQueryToEditor();
    const didReplace = editor.commands.replaceAllFindMatches(findState.replacement);
    if (didReplace) showActivePageMatch(editor, cover);
    syncSummaryFromEditor();
  }

  if (!findState.open || !activeDocName || isSourceMode) return null;

  const overlay = (
    <div
      data-find-overlay=""
      className={
        coverHost === null ? 'editor-content-aligned z-30 shrink-0 px-2 pt-2' : 'shrink-0 px-2 pb-2'
      }
    >
      <div className="flex justify-end">
        <FindReplaceBar
          findInputRef={findInputRef}
          query={findState.query}
          replacement={findState.replacement}
          replaceOpen={findState.replaceOpen}
          caseSensitive={findState.caseSensitive}
          wholeWord={findState.wholeWord}
          current={matchSummary.current}
          total={matchSummary.total}
          canReplace={matchSummary.replaceable}
          inComment={matchSummary.inComment}
          onQueryChange={(query) => setFindState((prev) => ({ ...prev, query, activeIndex: 0 }))}
          onReplacementChange={(replacement) => setFindState((prev) => ({ ...prev, replacement }))}
          onReplaceOpenChange={(replaceOpen) => setFindState((prev) => ({ ...prev, replaceOpen }))}
          onCaseSensitiveChange={(caseSensitive) =>
            setFindState((prev) => ({ ...prev, caseSensitive }))
          }
          onWholeWordChange={(wholeWord) => setFindState((prev) => ({ ...prev, wholeWord }))}
          onNext={selectNext}
          onPrevious={selectPrevious}
          onReplaceCurrent={replaceCurrent}
          onReplaceAll={replaceAll}
          onClose={closeFind}
        />
      </div>
    </div>
  );
  return coverHost === null ? overlay : createPortal(overlay, coverHost);
}
