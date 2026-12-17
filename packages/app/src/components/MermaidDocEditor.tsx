/**
 * Mounted by `EditorActivityPool` inside the doc's `DocumentBoundary` (the conflict
 * `DiffViewBoundary` renders beside it, not inside), so `provider` is sync-gated and the
 * precedent #activity-suspense-use-promise(warm-activity-cold-suspense) hybrid render tree is preserved.
 */

import { syntaxHighlighting } from '@codemirror/language';
import { Compartment, EditorState, Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { useLingui } from '@lingui/react/macro';
import type { TextEdit } from '@visimer/core';
import { mermaid } from 'codemirror-lang-mermaid';
import { useTheme } from 'next-themes';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type * as Y from 'yjs';
import {
  codeMirrorContentAttributes,
  relabelCodeMirrorContent,
} from '@/editor/code-mirror-content-attributes';
import { propEditorHighlight } from '@/editor/components/CodeMirrorPropInput';
import { type MermaidSourceBinding, MermaidView } from '@/editor/components/Mermaid';
import { useDocumentAccess } from '@/editor/document-access';
import { type CmCacheEntry, mountCmEditor, parkCmEditor } from '@/editor/editor-cache';
import { okCmTheme } from '@/editor/extensions/cm-theme';
import { registerFullPageCmView, unregisterFullPageCmView } from '@/editor/full-page-cm-views';
import { sourceModeSetup } from '@/editor/source-mode-setup';
import { applySourceReadOnly, sourceReadOnly } from '@/editor/source-read-only';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { acquireDocUndoManager } from './doc-undo-manager';
import {
  editorTextForSource,
  isHighSurrogate,
  sourceEditsForEditorChange,
  textSourceCollab,
} from './text-source-collab';

interface TextSplice {
  from: number;
  to: number;
  insertTo: number;
}

const darkTheme = okCmTheme({
  dark: true,
  background: 'var(--background)',
  gutterBackground: 'var(--muted)',
});
const lightTheme = okCmTheme({
  dark: false,
  background: 'var(--background)',
  gutterBackground: 'var(--muted)',
});

// precedent #project-scope-as-one-unit app-wide: keyed by editor view, so a project's entries go with its views.
const lastScrollSnapshots = new WeakMap<
  EditorView,
  ReturnType<EditorView['scrollSnapshot']> | undefined
>();

const mapScrollSnapshotThroughEdits = EditorView.updateListener.of((update) => {
  const snapshot = lastScrollSnapshots.get(update.view);
  if (snapshot && update.docChanged) {
    lastScrollSnapshots.set(update.view, snapshot.map(update.changes));
  }
});

function textSplice(current: string, next: string): TextSplice {
  let start = 0;
  const minLen = Math.min(current.length, next.length);
  while (start < minLen && current[start] === next[start]) start += 1;
  while (start > 0 && isHighSurrogate(current.charCodeAt(start - 1))) start -= 1;
  let endCur = current.length;
  let endNext = next.length;
  while (endCur > start && endNext > start && current[endCur - 1] === next[endNext - 1]) {
    endCur -= 1;
    endNext -= 1;
  }
  while (endCur < current.length && isHighSurrogate(current.charCodeAt(endCur - 1))) {
    endCur += 1;
    endNext += 1;
  }
  return { from: start, to: endCur, insertTo: endNext };
}

function applyDiagramEdits(ytext: Y.Text, next: string, edits: readonly TextEdit[]): string {
  const current = ytext.toString();
  const prepared = sourceEditsForEditorChange(current, next, edits);
  if (!prepared) return editorTextForSource(current);
  const apply = () => {
    for (const edit of prepared.slice().reverse()) {
      if (edit.end > edit.start) ytext.delete(edit.start, edit.end - edit.start);
      if (edit.text) ytext.insert(edit.start, edit.text);
    }
  };
  const doc = ytext.doc;
  if (doc) doc.transact(apply, MERMAID_DIAGRAM_EDIT_ORIGIN);
  else apply();
  return editorTextForSource(ytext.toString());
}

export function replaceYText(ytext: Y.Text, next: string, origin?: unknown): void {
  const current = ytext.toString();
  if (current === next) return;
  const splice = textSplice(current, next);
  const apply = () => {
    if (splice.to > splice.from) ytext.delete(splice.from, splice.to - splice.from);
    if (splice.insertTo > splice.from) {
      ytext.insert(splice.from, next.slice(splice.from, splice.insertTo));
    }
  };
  const doc = ytext.doc;
  if (doc) doc.transact(apply, origin);
  else apply();
}

function MermaidSourcePane({
  contentLabel,
  documentPath,
  ytext,
  provider,
  undoManager,
  readOnly,
}: {
  contentLabel: string;
  documentPath: string;
  ytext: Y.Text;
  provider: HocuspocusProvider;
  undoManager: Y.UndoManager;
  readOnly: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const cmEntryRef = useRef<CmCacheEntry | null>(null);
  const { resolvedTheme } = useTheme();
  const theme = resolvedTheme === 'dark' ? darkTheme : lightTheme;

  // biome-ignore lint/correctness/useExhaustiveDependencies: read-only, theme and content label update the live view in the effects below
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const entry = mountCmEditor({
      documentPath,
      container,
      sizeStats: { viewCount: 0, bytes: ytext.length },
      factory: (parent) => {
        const themeCompartment = new Compartment();
        const view = new EditorView({
          state: EditorState.create({
            doc: editorTextForSource(ytext.toString()),
            extensions: [
              sourceReadOnly.init(() => readOnly),
              EditorState.transactionFilter.of((transaction) =>
                transaction.startState.field(sourceReadOnly) &&
                transaction.docChanged &&
                transaction.annotation(Transaction.userEvent) !== undefined
                  ? []
                  : transaction,
              ),
              codeMirrorContentAttributes(contentLabel),
              sourceModeSetup,
              textSourceCollab(ytext, provider.awareness, { undoManager }),
              mermaid(),
              syntaxHighlighting(propEditorHighlight),
              EditorView.lineWrapping,
              EditorView.theme({ '&': { height: '100%' } }),
              mapScrollSnapshotThroughEdits,
              themeCompartment.of(theme),
            ],
          }),
          parent,
        });
        view.scrollDOM.addEventListener(
          'scroll',
          () => {
            if (view.scrollDOM.clientHeight > 0) {
              lastScrollSnapshots.set(view, view.scrollSnapshot());
            }
          },
          { passive: true },
        );
        return {
          view,
          ydoc: provider.document,
          ytext,
          provider,
          themeCompartment,
          wordWrapCompartment: new Compartment(),
          placeholderCompartment: new Compartment(),
        };
      },
    });
    const lastScroll = lastScrollSnapshots.get(entry.view);
    if (lastScroll) entry.view.dispatch({ effects: lastScroll });
    cmEntryRef.current = entry;
    registerFullPageCmView(documentPath, entry.view, 'mermaidDocEditor');
    return () => {
      cmEntryRef.current = null;
      unregisterFullPageCmView(documentPath, entry.view);
      parkCmEditor(entry);
    };
  }, [documentPath, ytext, provider, undoManager]);

  useLayoutEffect(() => {
    const entry = cmEntryRef.current;
    if (entry) applySourceReadOnly(entry.view, readOnly);
  }, [readOnly]);

  useEffect(() => {
    const entry = cmEntryRef.current;
    if (entry?.hadFocus) entry.view.focus();
  }, []);

  useLayoutEffect(() => {
    const entry = cmEntryRef.current;
    if (!entry) return;
    entry.view.dispatch({ effects: entry.themeCompartment.reconfigure(theme) });
  }, [theme]);

  useLayoutEffect(() => {
    const entry = cmEntryRef.current;
    if (!entry) return;
    relabelCodeMirrorContent(entry.view, contentLabel);
  }, [contentLabel]);

  return <div ref={containerRef} className="h-full min-h-0 overflow-auto" />;
}

export const MERMAID_DIAGRAM_EDIT_ORIGIN = Symbol('mermaid-diagram-edit');

const mermaidUndoResetByManager = new WeakMap<Y.UndoManager, () => void>();

function insertedDeltaLength(insert: unknown): number {
  if (typeof insert === 'string' || Array.isArray(insert)) return insert.length;
  return 1;
}

function isUntrackedFullTextReplacement(
  event: Y.YTextEvent,
  transaction: Y.Transaction,
  undoManager: Y.UndoManager,
): boolean {
  const origin = transaction.origin;
  if (
    undoManager.trackedOrigins.has(origin) ||
    (origin != null &&
      undoManager.trackedOrigins.has((origin as { constructor?: unknown }).constructor))
  ) {
    return false;
  }

  let deleted = 0;
  let inserted = 0;
  let retained = 0;
  for (const delta of event.delta) {
    deleted += delta.delete ?? 0;
    inserted += delta.insert === undefined ? 0 : insertedDeltaLength(delta.insert);
    retained += delta.retain ?? 0;
  }
  const beforeLength = event.target.length + deleted - inserted;
  return retained === 0 && deleted === beforeLength && deleted + inserted > 0;
}

function installMermaidUndoReset(
  provider: HocuspocusProvider,
  ytext: Y.Text,
  undoManager: Y.UndoManager,
): void {
  if (mermaidUndoResetByManager.has(undoManager)) return;

  const resetStaleHistory = (event: Y.YTextEvent, transaction: Y.Transaction): void => {
    if (isUntrackedFullTextReplacement(event, transaction, undoManager)) undoManager.clear();
  };
  let released = false;
  const doc = ytext.doc;
  const release = (): void => {
    if (released) return;
    released = true;
    ytext.unobserve(resetStaleHistory);
    provider.off('destroy', release);
    doc?.off('destroy', release);
    if (mermaidUndoResetByManager.get(undoManager) === release) {
      mermaidUndoResetByManager.delete(undoManager);
    }
  };

  mermaidUndoResetByManager.set(undoManager, release);
  ytext.observe(resetStaleHistory);
  provider.on('destroy', release);
  doc?.on('destroy', release);
}

export function acquireMermaidUndoManager(
  provider: HocuspocusProvider,
  ytext: Y.Text,
): Y.UndoManager {
  const undoManager = acquireDocUndoManager(provider, ytext);
  undoManager.removeTrackedOrigin(null);
  undoManager.addTrackedOrigin(MERMAID_DIAGRAM_EDIT_ORIGIN);
  installMermaidUndoReset(provider, ytext, undoManager);
  return undoManager;
}

export function MermaidDocEditor({
  documentPath,
  provider,
  isSourceMode,
}: {
  documentPath: string;
  provider: HocuspocusProvider;
  isSourceMode: boolean;
}) {
  const { t } = useLingui();
  const ytext = provider.document.getText('source');

  const [source, setSource] = useState(() => ytext.toString());
  useEffect(() => {
    const sync = () => setSource(ytext.toString());
    ytext.observe(sync);
    sync();
    return () => ytext.unobserve(sync);
  }, [ytext]);

  const undoManager = acquireMermaidUndoManager(provider, ytext);
  const readOnly = !useDocumentAccess(provider).canEdit;

  const editBinding: MermaidSourceBinding = {
    canEdit: !readOnly,
    commitChart: (next, edits) =>
      readOnly ? editorTextForSource(ytext.toString()) : applyDiagramEdits(ytext, next, edits),
    onHistoryShortcut: (direction) => {
      if (readOnly) return;
      if (direction === 'redo') undoManager.redo();
      else undoManager.undo();
    },
  };

  useEffect(() => {
    if (isSourceMode || readOnly) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod || e.key.toLowerCase() !== 'z') return;
      if (isOverlayLayerOpen()) return;
      const target = e.target;
      if (target instanceof HTMLElement) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable) return;
      }
      e.preventDefault();
      if (e.shiftKey) undoManager.redo();
      else undoManager.undo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isSourceMode, readOnly, undoManager]);

  return (
    <section
      className="flex h-full min-h-0 flex-col bg-background"
      aria-label={t`Mermaid diagram`}
      data-mermaid-doc-editor=""
      data-mermaid-doc-editor-mode={isSourceMode ? 'source' : 'diagram'}
    >
      <div className="min-h-0 flex-1 overflow-hidden">
        {isSourceMode ? (
          <MermaidSourcePane
            contentLabel={t`Mermaid diagram`}
            documentPath={documentPath}
            ytext={ytext}
            provider={provider}
            undoManager={undoManager}
            readOnly={readOnly}
          />
        ) : (
          <div className="flex h-full min-h-0 flex-col p-3">
            <MermaidView
              chart={editorTextForSource(source)}
              editBinding={editBinding}
              className="min-h-0 flex-1"
            />
          </div>
        )}
      </div>
    </section>
  );
}
