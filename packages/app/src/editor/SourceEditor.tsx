import { search } from '@codemirror/search';
import {
  Compartment,
  EditorSelection,
  EditorState,
  StateEffect,
  Transaction,
} from '@codemirror/state';
import { placeholder as cmPlaceholder, EditorView, ViewPlugin } from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { useLingui } from '@lingui/react/macro';
import { useTheme } from 'next-themes';
import { useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import {
  OUTLINE_NAV_BREADCRUMB,
  OUTLINE_NAV_EVENT,
  type OutlineNavDetail,
} from '@/components/OutlinePanel';
import { markdownSourceCollab } from '@/components/text-source-collab';
import {
  createNestedCMExtensions,
  darkTheme,
  lightTheme,
} from '@/editor/extensions/nested-cm-extensions';
import type { RawMdxNavDetail } from '@/editor/extensions/raw-mdx-nav-event';
import { LINT_NAV_EVENT, type LintNavDetail } from '@/editor/lint-nav';
import { currentDocumentIndex } from '@/editor/page-list-cache';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { emitDiagnosticBreadcrumb } from '@/lib/diagnostic-breadcrumb';
import { anchorFromHash, documentPathFromHash } from '@/lib/doc-hash';
import { claimNoteWindowInitialFocus } from '@/lib/note-window-focus';
import { useSettingValue } from '@/settings/root/use-setting';
import { publishedAskComposerHeightPx } from './ask-composer-inset';
import { createSourceClipboardExtension } from './clipboard/source-clipboard.ts';
import {
  codeMirrorContentAttributes,
  relabelCodeMirrorContent,
} from './code-mirror-content-attributes';
import { useDocumentAccess } from './document-access';
import { SLIDE_DECK_EDITOR_SELECTOR } from './document-scrollports';
import { type CmCacheEntry, mountCmEditor, parkCmEditor } from './editor-cache';
import { fullPageCmCommands } from './full-page-cm-commands';
import { registerFullPageCmView, unregisterFullPageCmView } from './full-page-cm-views';
import { markHumanPresenceActivity } from './human-presence-activity';
import { getMountId } from './mount-id-registry';
import { markUserTyping } from './observers';
import { landingFlashSource } from './plugins/landing-flash-source';
import { requestPreviewTabPromotion } from './preview-tab-promotion';
import {
  isReadOnlyDocumentProvider,
  isReceivingReadOnlyDocumentUpdate,
} from './read-only-document';
import { claimRenameFocus, finishRenameFocus } from './rename-focus-intent';
import { claimScrollerForNavigation, runScrollNavigation } from './scroll-restore-coordination';
import {
  markSelectionContextPending,
  publishSelectionContext,
  selectionSnapshotFromSource,
} from './selection-context';
import {
  publishSelectionStats,
  SELECTION_STATS_DEBOUNCE_MS,
  selectionStatsFromSource,
} from './selection-stats';
import { applySidebarDropSlideDeck, createSidebarDropSourceExtension } from './sidebar-drop-source';
import { createSkillPathLinksSourceExtension } from './skill-path-links-source';
import { sourceEditOperationRecorder } from './source-diagnostic-edit-operations';
import {
  clearPendingSourceNavigation,
  consumePendingSourceNavigation,
  peekPendingSourceNavigation,
} from './source-editor-navigation';
import { sourceHeadingLines } from './source-heading-lines';
import { sourceLineDirection } from './source-line-direction';
import { startSourceLanding } from './source-mode-landing';
import { sourceModeSetup } from './source-mode-setup';
import { createSourcePolishExtension } from './source-polish';
import { applySourceReadOnly, sourceReadOnly } from './source-read-only';
import {
  createSourceUndoFlipExtension,
  setSourceViewUndoFlipActive,
} from './source-undo-mode-flip';
import { isUserIntentCmUpdate } from './source-user-intent';
import { attachTypingBurstDetector } from './typing-burst-detector';

const noScrollEffect = StateEffect.define<null>();

const sourceScrollMargins = ViewPlugin.define(
  (view) => {
    const doc = view.contentDOM.ownerDocument;
    let listeners: AbortController | null = null;
    let move: MouseEvent | null = null;
    function reset() {
      listeners?.abort();
      listeners = null;
      move = null;
    }
    return {
      start(event: MouseEvent) {
        reset();
        if (event.button !== 0 || view.dom.closest(SLIDE_DECK_EDITOR_SELECTOR)) return;
        listeners = new AbortController();
        const options = { capture: true, passive: true, signal: listeners.signal };
        doc.addEventListener(
          'mousemove',
          (e) => {
            if (e.buttons & 1) move = e;
            else reset();
          },
          options,
        );
        doc.addEventListener(
          'mouseup',
          (e) => {
            if (e.button === 0) reset();
          },
          options,
        );
        doc.addEventListener(
          'pointercancel',
          (e) => {
            if (e.pointerType === 'mouse') reset();
          },
          options,
        );
        view.contentDOM.addEventListener('dragstart', reset, options);
        doc.defaultView?.addEventListener('blur', reset, { signal: listeners.signal });
      },
      duringDragMove: () => move?.currentTarget === doc,
      revealTarget() {
        move = null;
      },
      reset,
      destroy: reset,
    };
  },
  {
    provide: (plugin) => [
      EditorView.mouseSelectionStyle.of((view, event) => {
        view.plugin(plugin)?.start(event);
        return null;
      }),
      EditorView.scrollHandler.of((view) => {
        view.plugin(plugin)?.revealTarget();
        return false;
      }),
      EditorView.scrollMargins.of((view) => ({
        bottom:
          view.dom.closest(SLIDE_DECK_EDITOR_SELECTOR) || view.plugin(plugin)?.duringDragMove()
            ? 0
            : publishedAskComposerHeightPx(),
      })),
    ],
  },
);

interface SourceEditorProps {
  documentPath: string;
  ytext: Y.Text;
  provider: HocuspocusProvider;
  placeholder?: string;
  isSourceModeActive: boolean;
  isSlideDeck: boolean;
  canClaimRenameFocus?: boolean;
}

function cleanupSourceEditorEntry(documentPath: string, entry: CmCacheEntry): void {
  entry.view.plugin(sourceScrollMargins)?.reset();
  try {
    setSourceViewUndoFlipActive(entry.view, false);
  } finally {
    try {
      parkCmEditor(entry);
    } finally {
      unregisterFullPageCmView(documentPath, entry.view);
    }
  }
}

function applyOutlineNavigation(
  view: EditorView,
  detail: OutlineNavDetail,
  documentPath: string,
): boolean {
  const lines = sourceHeadingLines(view.state.doc);
  const heading = lines[detail.index];
  const trace = {
    documentPath,
    mode: 'source',
    index: detail.index,
    sourceHeadingCount: lines.length,
  };
  if (!heading) {
    emitDiagnosticBreadcrumb(OUTLINE_NAV_BREADCRUMB, { ...trace, outcome: 'no-target' });
    return false;
  }

  const claimed = runScrollNavigation(documentPath, 'outline', () => {
    view.dispatch({
      selection: EditorSelection.cursor(heading.from),
      effects: EditorView.scrollIntoView(heading.from, { y: 'start' }),
    });
    view.focus();
  });
  emitDiagnosticBreadcrumb(OUTLINE_NAV_BREADCRUMB, {
    ...trace,
    outcome: claimed ? 'scrolled' : 'declined',
    targetLine: view.state.doc.lineAt(heading.from).number,
  });
  return claimed;
}

export function applyRawMdxNavigation(
  view: EditorView,
  detail: RawMdxNavDetail,
  stillInSourceMode: () => boolean,
  documentPath: string,
): void {
  requestAnimationFrame(() => {
    if (!stillInSourceMode()) return;
    const doc = view.state.doc;
    const pos = Math.min(detail.offset, doc.length);
    runScrollNavigation(documentPath, 'raw-mdx', () => {
      view.dispatch({
        selection: EditorSelection.cursor(pos),
        effects: EditorView.scrollIntoView(pos, { y: 'center' }),
      });
      view.focus();
    });
  });
}

function applyLintNavigation(
  view: EditorView,
  detail: LintNavDetail,
  documentPath: string,
): boolean {
  const doc = view.state.doc;
  const lineNumber = Math.min(Math.max(detail.line, 1), doc.lines);
  const line = doc.line(lineNumber);
  const pos = Math.min(line.from + Math.max(0, detail.column - 1), line.to);
  return runScrollNavigation(documentPath, 'problems-row', () => {
    view.dispatch({
      selection: EditorSelection.cursor(pos),
      effects: EditorView.scrollIntoView(pos, { y: 'start' }),
    });
    view.focus();
  });
}

export function SourceEditor({
  documentPath,
  ytext,
  provider,
  placeholder,
  isSourceModeActive,
  isSlideDeck,
  canClaimRenameFocus = false,
}: SourceEditorProps) {
  const fileView = isReadOnlyDocumentProvider(provider);
  const readOnly = !useDocumentAccess(provider).canEdit;
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [mountError, setMountError] = useState<Error | null>(null);
  if (mountError) throw mountError;
  const { resolvedTheme } = useTheme();
  const { t } = useLingui();
  const contentLabel = t`Markdown source`;
  const sourceModeActiveRef = useRef(isSourceModeActive);
  const wordWrap = useSettingValue('editor.wordWrap');

  const cmEntryRef = useRef<CmCacheEntry | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: ytext and provider are the remount keys; docName is fixed for the lifetime of a mounted SourceEditor, and read-only, slide-deck, theme, wrap, placeholder and content label update the live view through a state field or compartments
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const resolvedPath = provider.configuration.name ?? '';

    let entry: CmCacheEntry | null = null;
    const mark = () => markUserTyping();

    try {
      const bytes = ytext.length;
      const sizeStats = { viewCount: 0, bytes };
      entry = mountCmEditor({
        documentPath: resolvedPath,
        container,
        sizeStats,
        factory: (el) => {
          let selectionStatsTimer: ReturnType<typeof setTimeout> | null = null;
          const undoManager = new Y.UndoManager(ytext);
          try {
            const sourceClipboard = createSourceClipboardExtension({
              ydoc: provider.document,
              ytext,
              documentPath: resolvedPath,
            });
            const themeCompartment = new Compartment();
            const wordWrapCompartment = new Compartment();
            const placeholderCompartment = new Compartment();
            const state = EditorState.create({
              doc: ytext.toString(),
              extensions: [
                sourceReadOnly.init(() => readOnly),
                EditorState.transactionFilter.of((transaction) =>
                  transaction.startState.field(sourceReadOnly) &&
                  transaction.docChanged &&
                  (fileView
                    ? !isReceivingReadOnlyDocumentUpdate(provider)
                    : transaction.annotation(Transaction.userEvent) !== undefined)
                    ? []
                    : transaction,
                ),
                codeMirrorContentAttributes(contentLabel),
                sourceScrollMargins,
                sourceModeSetup,
                sourceLineDirection,
                search({
                  scrollToMatch: (range) =>
                    claimScrollerForNavigation(resolvedPath, 'find-match')
                      ? EditorView.scrollIntoView(range, { y: 'start' })
                      : noScrollEffect.of(null),
                }),
                markdownSourceCollab(ytext, undoManager),
                createSourceUndoFlipExtension({ documentPath: resolvedPath, ytext, undoManager }),
                ...createNestedCMExtensions({
                  themeCompartment,
                  resolvedTheme,
                  ydoc: provider.document,
                  wordWrapCompartment,
                  wordWrap,
                  currentPath: resolvedPath,
                }),
                createSourcePolishExtension(),
                createSkillPathLinksSourceExtension(resolvedPath),
                landingFlashSource(),
                sourceClipboard,
                createSidebarDropSourceExtension({
                  documentPath: resolvedPath,
                  undoManager,
                  slideDeck: isSlideDeck,
                }),
                sourceEditOperationRecorder(resolvedPath),
                EditorView.updateListener.of((update) => {
                  if (!isUserIntentCmUpdate(update)) return;
                  requestPreviewTabPromotion(resolvedPath);
                }),
                EditorView.updateListener.of((update) => {
                  if (!update.selectionSet && !update.docChanged) return;
                  if (update.selectionSet && sourceModeActiveRef.current) {
                    markHumanPresenceActivity(resolvedPath);
                  }
                  if (selectionStatsTimer !== null) clearTimeout(selectionStatsTimer);
                  selectionStatsTimer = setTimeout(() => {
                    selectionStatsTimer = null;
                    publishSelectionStats(
                      resolvedPath,
                      'source',
                      selectionStatsFromSource(update.view),
                    );
                    publishSelectionContext(
                      resolvedPath,
                      'source',
                      selectionSnapshotFromSource(update.view, resolvedPath),
                    );
                  }, SELECTION_STATS_DEBOUNCE_MS);
                  markSelectionContextPending(resolvedPath, 'source', () =>
                    selectionSnapshotFromSource(update.view, resolvedPath),
                  );
                }),
                placeholderCompartment.of(cmPlaceholder(placeholder ?? '')),
                EditorView.theme({
                  '&': {
                    height: '100%',
                  },
                }),
              ],
            });
            const view = new EditorView({ state, parent: el });
            publishSelectionStats(resolvedPath, 'source', selectionStatsFromSource(view));
            publishSelectionContext(
              resolvedPath,
              'source',
              selectionSnapshotFromSource(view, resolvedPath),
            );
            const dom = view.contentDOM;
            dom.addEventListener('keydown', mark);
            dom.addEventListener('paste', mark);
            dom.addEventListener('drop', mark);
            dom.addEventListener('cut', mark);
            return {
              view,
              ydoc: provider.document,
              ytext,
              provider,
              undoManager,
              themeCompartment,
              wordWrapCompartment,
              placeholderCompartment,
            };
          } catch (err) {
            undoManager.destroy();
            throw err;
          }
        },
      });
      cmEntryRef.current = entry;
      viewRef.current = entry.view;
      setSourceViewUndoFlipActive(entry.view, isSourceModeActive);
      registerFullPageCmView(documentPath, entry.view, 'sourceEditor', fullPageCmCommands);
      if (claimNoteWindowInitialFocus()) entry.view.focus();
    } catch (err) {
      console.error('[SourceEditor] mountCmEditor failed', err);
      cmEntryRef.current = null;
      viewRef.current = null;
      setMountError(err instanceof Error ? err : new Error(String(err)));
    }

    return () => {
      const cur = cmEntryRef.current;
      cmEntryRef.current = null;
      viewRef.current = null;
      if (!cur) return;
      cleanupSourceEditorEntry(documentPath, cur);
    };
  }, [ytext, provider]);

  useEffect(() => {
    const view = viewRef.current;
    if (view) applySourceReadOnly(view, readOnly);
  }, [readOnly]);

  useEffect(() => {
    const view = viewRef.current;
    if (view) applySidebarDropSlideDeck(view, isSlideDeck);
  }, [isSlideDeck]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view?.dom.isConnected) return;
    claimRenameFocus(documentPath, 'source', canClaimRenameFocus, view, view.contentDOM, true, () =>
      view.focus(),
    );
    if (canClaimRenameFocus) finishRenameFocus(view, view.contentDOM);
  }, [documentPath, canClaimRenameFocus]);

  useEffect(() => {
    sourceModeActiveRef.current = isSourceModeActive;
    const view = viewRef.current;
    if (!view) return;
    if (!isSourceModeActive) view.plugin(sourceScrollMargins)?.reset();
    setSourceViewUndoFlipActive(view, isSourceModeActive);
  }, [isSourceModeActive]);

  useEffect(() => {
    if (import.meta.env.PROD) return;
    const view = viewRef.current;
    if (!view) return;
    const mountId = getMountId(documentPath);
    if (!mountId) return;
    const sampler = attachTypingBurstDetector({
      mode: 'Source',
      documentPath,
      mountId,
    });
    const updateExtension = EditorView.updateListener.of((update) => {
      if (!update.docChanged) return;
      let charsDelta = 0;
      update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
        charsDelta += inserted.length - (toA - fromA);
      });
      if (charsDelta === 0) return;
      sampler.recordUserInput(0, charsDelta);
    });
    const onInput = () => sampler.recordUserInput(0, 1);
    view.dom.addEventListener('input', onInput);
    void updateExtension;
    return () => {
      view.dom.removeEventListener('input', onInput);
      sampler.detach();
    };
  }, [documentPath]);

  useEffect(() => {
    const entry = cmEntryRef.current;
    if (!entry) return;
    entry.view.dispatch({
      effects: entry.themeCompartment.reconfigure(
        resolvedTheme === 'dark' ? darkTheme : lightTheme,
      ),
    });
  }, [resolvedTheme]);

  useEffect(() => {
    const entry = cmEntryRef.current;
    if (!entry) return;
    entry.view.dispatch({
      effects: entry.wordWrapCompartment.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap]);

  useEffect(() => {
    const entry = cmEntryRef.current;
    if (!entry) return;
    entry.view.dispatch({
      effects: entry.placeholderCompartment.reconfigure(cmPlaceholder(placeholder ?? '')),
    });
  }, [placeholder]);

  useEffect(() => {
    const entry = cmEntryRef.current;
    if (!entry) return;
    relabelCodeMirrorContent(entry.view, contentLabel);
  }, [contentLabel]);

  useEffect(() => {
    let handledHash: string | null = null;
    function onNav(e: Event) {
      const detail = (e as CustomEvent<OutlineNavDetail>).detail;
      if (
        !detail ||
        detail.documentPath !== documentPath ||
        detail.mode !== 'source' ||
        !isSourceModeActive
      )
        return;
      handledHash = currentRoute();
      const view = viewRef.current;
      if (!view) {
        emitDiagnosticBreadcrumb(OUTLINE_NAV_BREADCRUMB, {
          documentPath,
          mode: 'source',
          index: detail.index,
          outcome: 'no-view',
        });
        return;
      }
      if (applyOutlineNavigation(view, detail, documentPath)) detail.onNavigated?.(view.contentDOM);
      clearPendingSourceNavigation(documentPath);
    }
    window.addEventListener(OUTLINE_NAV_EVENT, onNav);
    function onHashChange() {
      const hash = currentRoute();
      if (handledHash === hash) return;
      if (
        !isSourceModeActive ||
        documentPathFromHash(hash, currentDocumentIndex()) !== documentPath
      )
        return;
      const view = viewRef.current;
      const slug = anchorFromHash(hash);
      if (!view || !slug) return;
      const index = sourceHeadingLines(view.state.doc).findIndex(
        (heading) => heading.slug === slug,
      );
      if (index < 0) return;
      handledHash = hash;
      applyOutlineNavigation(
        view,
        { documentPath, index, slug, occurrence: 0, mode: 'source' },
        documentPath,
      );
    }
    let disposed = false;
    const onSourceChange = () =>
      queueMicrotask(() => {
        if (!disposed) onHashChange();
      });
    if (peekPendingSourceNavigation(documentPath)) {
      handledHash = currentRoute();
    } else {
      onHashChange();
    }
    ytext.observe(onSourceChange);
    const unsubscribeRoute = subscribeRoute(onHashChange);
    return () => {
      disposed = true;
      ytext.unobserve(onSourceChange);
      window.removeEventListener(OUTLINE_NAV_EVENT, onNav);
      unsubscribeRoute();
    };
  }, [documentPath, isSourceModeActive, ytext]);

  useEffect(() => {
    function onLintNav(e: Event) {
      const detail = (e as CustomEvent<LintNavDetail>).detail;
      if (!detail || detail.documentPath !== documentPath || !isSourceModeActive) return;
      const view = viewRef.current;
      if (!view) return;
      if (applyLintNavigation(view, detail, documentPath)) {
        clearPendingSourceNavigation(documentPath);
        detail.onNavigated?.(view.contentDOM);
      }
    }
    window.addEventListener(LINT_NAV_EVENT, onLintNav);
    return () => window.removeEventListener(LINT_NAV_EVENT, onLintNav);
  }, [documentPath, isSourceModeActive]);

  useEffect(() => {
    if (!isSourceModeActive) return;
    const view = viewRef.current;
    if (!view) return;

    const pendingNavigation = peekPendingSourceNavigation(documentPath);
    if (!pendingNavigation) return;

    if (pendingNavigation.kind !== 'selection-offset') {
      consumePendingSourceNavigation(documentPath);
      if (pendingNavigation.kind === 'focus') {
        view.focus();
      } else if (pendingNavigation.kind === 'outline') {
        if (applyOutlineNavigation(view, pendingNavigation.detail, documentPath)) {
          pendingNavigation.detail.onNavigated?.(view.contentDOM);
        }
      } else if (pendingNavigation.kind === 'lint') {
        if (applyLintNavigation(view, pendingNavigation.detail, documentPath)) {
          pendingNavigation.detail.onNavigated?.(view.contentDOM);
        }
      } else if (pendingNavigation.kind === 'raw-mdx') {
        applyRawMdxNavigation(
          view,
          pendingNavigation.detail,
          () => sourceModeActiveRef.current,
          documentPath,
        );
      }
      return;
    }

    let cancelled = false;
    let landing: ReturnType<typeof startSourceLanding> = null;
    queueMicrotask(() => {
      if (cancelled) return;
      const navigation = peekPendingSourceNavigation(documentPath);
      if (navigation?.kind !== 'selection-offset') return;
      landing = startSourceLanding({
        view,
        documentPath,
        navigation,
        ydoc: provider.document,
        transition: { from: 'wysiwyg', to: 'source' },
      });
      if (landing) consumePendingSourceNavigation(documentPath);
    });
    return () => {
      cancelled = true;
      landing?.cancel('mode-flip');
    };
  }, [documentPath, isSourceModeActive, provider]);

  return <div ref={containerRef} className="source-editor h-full pb-3" />;
}
