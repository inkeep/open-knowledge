/**
 * Mounted by `EditorActivityPool` inside the doc's `DocumentBoundary` (peer to the MermaidDocEditor
 * branch), so `provider` is sync-gated and the precedent #activity-suspense-use-promise(warm-activity-cold-suspense) hybrid render tree is preserved.
 */

import { syntaxHighlighting } from '@codemirror/language';
import { Compartment, EditorState, Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  codeLanguageForExtension,
  EDITABLE_TEXT_EXTRA_LANGUAGE,
} from '@inkeep/openknowledge-core/constants/code-languages';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
import { useLingui } from '@lingui/react/macro';
import { useTheme } from 'next-themes';
import { useEffect, useRef } from 'react';
import { codeMirrorContentAttributes } from '@/editor/code-mirror-content-attributes';
import { propEditorHighlight } from '@/editor/components/CodeMirrorPropInput';
import { useDocumentAccess } from '@/editor/document-access';
import { okCmTheme } from '@/editor/extensions/cm-theme';
import { fullPageCmCommands } from '@/editor/full-page-cm-commands';
import { registerFullPageCmView, unregisterFullPageCmView } from '@/editor/full-page-cm-views';
import { claimRenameFocus, finishRenameFocus } from '@/editor/rename-focus-intent';
import { sourceModeSetup } from '@/editor/source-mode-setup';
import { acquireDocUndoManager } from './doc-undo-manager';
import { indentUnitFromDocument } from './indent-unit-from-document';
import { editorTextForSource, textSourceCollab } from './text-source-collab';
import { loadCodeHighlightForExtension } from './text-viewer-languages';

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

export function TextDocEditor({
  docName,
  provider,
  canClaimRenameFocus = false,
}: {
  docName: string;
  provider: HocuspocusProvider;
  canClaimRenameFocus?: boolean;
}) {
  const { t } = useLingui();
  const basename = escapeNameForDisplay(docName.slice(docName.lastIndexOf('/') + 1));
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const { resolvedTheme } = useTheme();
  const ytext = provider.document.getText('source');
  const undoManager = acquireDocUndoManager(provider, ytext);
  const readOnly = !useDocumentAccess(provider).canEdit;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const theme = resolvedTheme === 'dark' ? darkTheme : lightTheme;
    const languageSlot = new Compartment();
    const wrapSlot = new Compartment();
    const hasGrammar =
      (EDITABLE_TEXT_EXTRA_LANGUAGE[extensionOf(docName)] ??
        codeLanguageForExtension(extensionOf(docName))) !== null && extensionOf(docName) !== '';
    const view = new EditorView({
      state: EditorState.create({
        doc: editorTextForSource(ytext.toString()),
        extensions: [
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
          EditorState.transactionFilter.of((transaction) =>
            readOnly &&
            transaction.docChanged &&
            transaction.annotation(Transaction.userEvent) !== undefined
              ? []
              : transaction,
          ),
          codeMirrorContentAttributes(t`${basename} — text editor`),
          sourceModeSetup,
          textSourceCollab(ytext, provider.awareness, { undoManager }),
          languageSlot.of([]),
          syntaxHighlighting(propEditorHighlight),
          indentUnitFromDocument(docName),
          wrapSlot.of(hasGrammar ? [] : EditorView.lineWrapping),
          EditorView.theme({ '&': { height: '100%' } }),
          theme,
        ],
      }),
      parent: el,
    });
    registerFullPageCmView(docName, view, 'textDocEditor', fullPageCmCommands);
    viewRef.current = view;
    let disposed = false;
    const extension = extensionOf(docName) || null;
    if (extension) {
      void loadCodeHighlightForExtension(
        extension,
        EDITABLE_TEXT_EXTRA_LANGUAGE[extension] ?? codeLanguageForExtension(extension),
      ).then((highlight) => {
        if (disposed || !highlight) return;
        view.dispatch({ effects: languageSlot.reconfigure(highlight) });
      });
    }
    return () => {
      disposed = true;
      if (viewRef.current === view) viewRef.current = null;
      unregisterFullPageCmView(docName, view);
      view.destroy();
    };
  }, [ytext, provider, resolvedTheme, docName, undoManager, basename, t, readOnly]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view?.dom.isConnected) return;
    claimRenameFocus(docName, 'text', canClaimRenameFocus, view, view.contentDOM, true, () =>
      view.focus(),
    );
    if (canClaimRenameFocus) finishRenameFocus(view, view.contentDOM);
  }, [docName, canClaimRenameFocus]);

  return (
    <section
      className="flex h-full min-h-0 flex-col bg-background"
      aria-label={t`${basename} — text editor`}
      data-text-doc-editor=""
    >
      <div ref={containerRef} className="min-h-0 flex-1 overflow-auto" />
    </section>
  );
}
