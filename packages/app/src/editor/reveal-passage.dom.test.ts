import { EditorView } from '@codemirror/view';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, test } from 'vitest';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { documentIndexOf } from '@/editor/document-index';
import { sharedExtensions } from '@/editor/extensions/shared';
import { fullPageCmCommands } from '@/editor/full-page-cm-commands';
import { registerFullPageCmView, unregisterFullPageCmView } from '@/editor/full-page-cm-views';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { __resetScrollRestoreCoordination } from '@/editor/scroll-restore-coordination';
import { revealPassage } from './reveal-passage';

const DOC = 'guides/setup';
const SOURCE = '# Setup\n\nInstall the CLI.\nRun the build.\n\nDone.\n';

const views: EditorView[] = [];

const richEditors: Editor[] = [];

function shownSourceView(text = SOURCE): EditorView {
  const parent = document.createElement('div');
  document.body.append(parent);
  const view = new EditorView({ doc: text, parent });
  view.dom.getClientRects = () => [new DOMRect(0, 0, 400, 300)] as unknown as DOMRectList;
  views.push(view);
  return view;
}

function selected(view: EditorView): string {
  const { from, to } = view.state.selection.main;
  return view.state.sliceDoc(from, to);
}

afterEach(() => {
  __resetPageListCacheForTests();
  for (const editor of richEditors.splice(0)) {
    unregisterEditor(DOC, editor);
    editor.destroy();
  }
  document.body.replaceChildren();
  for (const view of views.splice(0)) {
    unregisterFullPageCmView(DOC, view);
    view.dom.parentElement?.remove();
    view.destroy();
  }
  __resetScrollRestoreCoordination();
  window.location.hash = '';
});

describe('jumping to a passage card in source mode', () => {
  test('a card made from source lines selects that line range, even after its text was edited', () => {
    const view = shownSourceView();
    registerFullPageCmView(DOC, view, 'sourceEditor', fullPageCmCommands);

    revealPassage({
      docName: DOC,
      selection: { kind: 'lines', startLine: 3, endLine: 4 },
      text: 'Install the tool.\nRun the build.',
    });

    expect(selected(view)).toBe('Install the CLI.\nRun the build.');
  });

  test('a card made from the rich editor selects its quoted text', () => {
    const view = shownSourceView();
    registerFullPageCmView(DOC, view, 'sourceEditor', fullPageCmCommands);

    revealPassage({
      docName: DOC,
      selection: { kind: 'inline', markdown: 'Run the build.' },
      text: 'Run the build.',
    });

    expect(selected(view)).toBe('Run the build.');
  });

  test('a card whose passage is gone leaves the cursor where it was', () => {
    const view = shownSourceView();
    view.dispatch({ selection: { anchor: 3 } });
    registerFullPageCmView(DOC, view, 'sourceEditor', fullPageCmCommands);

    revealPassage({
      docName: DOC,
      selection: { kind: 'inline', markdown: 'Deleted sentence.' },
      text: 'Deleted sentence.',
    });

    expect(view.state.selection.main.toJSON()).toEqual({ anchor: 3, head: 3 });
  });

  test('a card from a document that is not open opens it and lands once it shows', () => {
    setPageListCache({
      pages: new Set([DOC]),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(new Map([[DOC, storedDocumentPath('guides/setup.md')]]), true),
    });
    revealPassage({
      docName: DOC,
      selection: { kind: 'lines', startLine: 6, endLine: 6 },
      text: 'Done.',
    });

    expect(window.location.hash).toBe('#/guides/setup.md');
    const view = shownSourceView();
    registerFullPageCmView(DOC, view, 'sourceEditor', fullPageCmCommands);
    expect(selected(view)).toBe('Done.');
  });
});

const LINE_PX = 10;

function shownRichEditor(html: string): { editor: Editor; scroller: HTMLElement } {
  const scroller = document.createElement('div');
  scroller.style.overflowY = 'auto';
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 400, 400);
  scroller.scrollTo = (options?: ScrollToOptions | number) => {
    if (typeof options === 'object' && options.top !== undefined) scroller.scrollTop = options.top;
  };
  const element = document.createElement('div');
  scroller.append(element);
  document.body.append(scroller);
  const editor = new Editor({ element, extensions: sharedExtensions, content: html });
  editor.view.dom.getClientRects = () => [new DOMRect(0, 0, 400, 300)] as unknown as DOMRectList;
  editor.view.coordsAtPos = (pos: number) => ({
    top: pos * LINE_PX,
    bottom: pos * LINE_PX + 8,
    left: 0,
    right: 0,
  });
  richEditors.push(editor);
  registerEditor(DOC, editor);
  return { editor, scroller };
}

function positionOfText(editor: Editor, text: string): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found < 0 && node.isText && node.text?.includes(text)) {
      found = pos + node.text.indexOf(text);
    }
  });
  return found;
}

describe('jumping to a passage card in the rich editor', () => {
  const FILLER = Array.from({ length: 6 }, (_, i) => `<p>Background paragraph ${i + 1}.</p>`).join(
    '',
  );

  test('a card brings its quoted text into view, even when the quote carries markdown emphasis', () => {
    const { editor, scroller } = shownRichEditor(
      `${FILLER}<p>Install the <strong>CLI</strong> first.</p><p>Then run it.</p>`,
    );
    const quoteAt = positionOfText(editor, 'Install the ');

    revealPassage({
      docName: DOC,
      selection: { kind: 'inline', markdown: 'Install the **CLI** first.' },
      text: 'Install the **CLI** first.',
    });

    expect(scroller.scrollTop).toBe(quoteAt * LINE_PX - 24);
  });

  test('a card whose passage is gone opens the document at its top', () => {
    const { scroller } = shownRichEditor(`${FILLER}<p>Then run it.</p>`);
    scroller.scrollTop = 500;

    revealPassage({
      docName: DOC,
      selection: { kind: 'inline', markdown: 'A sentence that was deleted.' },
      text: 'A sentence that was deleted.',
    });

    expect(scroller.scrollTop).toBe(0);
  });
});
