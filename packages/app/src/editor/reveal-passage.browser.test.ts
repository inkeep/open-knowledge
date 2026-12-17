import { EditorView } from '@codemirror/view';
import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { cdp } from 'vitest/browser';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { sharedExtensions } from '@/editor/extensions/shared';
import { fullPageCmCommands } from '@/editor/full-page-cm-commands';
import { registerFullPageCmView, unregisterFullPageCmView } from '@/editor/full-page-cm-views';
import { __resetScrollRestoreCoordination } from '@/editor/scroll-restore-coordination';
import { revealPassage } from './reveal-passage';

const DOC = 'guides/setup.md';
const SOURCE = '# Setup\n\nInstall the CLI.\nRun the build.\n\nDone.\n';

const views: EditorView[] = [];

const richEditors: { editor: Editor; scroller: HTMLElement }[] = [];

function shownSourceView(text = SOURCE): EditorView {
  const parent = document.createElement('div');
  document.body.append(parent);
  parent.style.width = '400px';
  const view = new EditorView({ doc: text, parent });
  views.push(view);
  expect(view.dom.getBoundingClientRect().height).toBeGreaterThan(0);
  return view;
}

function selected(view: EditorView): string {
  const { from, to } = view.state.selection.main;
  return view.state.sliceDoc(from, to);
}

afterEach(() => {
  for (const { editor, scroller } of richEditors.splice(0)) {
    unregisterEditor(DOC, editor);
    editor.destroy();
    scroller.remove();
  }
  for (const view of views.splice(0)) {
    unregisterFullPageCmView(DOC, view);
    const host = view.dom.parentElement;
    view.destroy();
    host?.remove();
  }
  __resetScrollRestoreCoordination();
  window.location.hash = '';
});

describe('jumping to a passage card in source mode', () => {
  test('a card made from source lines selects that line range, even after its text was edited', () => {
    const view = shownSourceView();
    registerFullPageCmView(DOC, view, 'sourceEditor', fullPageCmCommands);

    revealPassage({
      documentPath: DOC,
      selection: { kind: 'lines', startLine: 3, endLine: 4 },
      text: 'Install the tool.\nRun the build.',
    });

    expect(selected(view)).toBe('Install the CLI.\nRun the build.');
  });

  test('a card made from the rich editor selects its quoted text', () => {
    const view = shownSourceView();
    registerFullPageCmView(DOC, view, 'sourceEditor', fullPageCmCommands);

    revealPassage({
      documentPath: DOC,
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
      documentPath: DOC,
      selection: { kind: 'inline', markdown: 'Deleted sentence.' },
      text: 'Deleted sentence.',
    });

    expect(view.state.selection.main.toJSON()).toEqual({ anchor: 3, head: 3 });
  });

  test('a card from a document that is not open opens it and lands once it shows', () => {
    revealPassage({
      documentPath: DOC,
      selection: { kind: 'lines', startLine: 6, endLine: 6 },
      text: 'Done.',
    });

    expect(window.location.hash).toBe('#/guides/setup.md');
    const view = shownSourceView();
    registerFullPageCmView(DOC, view, 'sourceEditor', fullPageCmCommands);
    expect(selected(view)).toBe('Done.');
  });
});

function shownRichEditor(html: string): { editor: Editor; scroller: HTMLElement } {
  const scroller = document.createElement('div');
  scroller.style.cssText = 'width: 400px; height: 300px; overflow-y: auto';
  const element = document.createElement('div');
  scroller.append(element);
  document.body.append(scroller);
  const editor = new Editor({ element, extensions: sharedExtensions, content: html });
  richEditors.push({ editor, scroller });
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
  const FILLER = Array.from({ length: 40 }, (_, i) => `<p>Background paragraph ${i + 1}.</p>`).join(
    '',
  );

  test('a card brings its quoted text into view, even when the quote carries markdown emphasis', async () => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await cdp().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);

    const { editor, scroller } = shownRichEditor(
      `${FILLER}<p>Install the <strong>CLI</strong> first.</p>${FILLER}`,
    );
    const quoteAt = positionOfText(editor, 'Install the ');
    expect(quoteAt).toBeGreaterThan(0);
    const scrollport = scroller.getBoundingClientRect();
    expect(editor.view.coordsAtPos(quoteAt).top).toBeGreaterThan(scrollport.bottom);

    revealPassage({
      documentPath: DOC,
      selection: { kind: 'inline', markdown: 'Install the **CLI** first.' },
      text: 'Install the **CLI** first.',
    });

    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(editor.view.coordsAtPos(quoteAt).top - scrollport.top).toBeCloseTo(24, 0);
  });

  test('a card whose passage is gone opens the document at its top', () => {
    const { scroller } = shownRichEditor(`${FILLER}<p>Then run it.</p>`);
    scroller.scrollTop = 500;
    expect(scroller.scrollTop).toBeGreaterThan(0);

    revealPassage({
      documentPath: DOC,
      selection: { kind: 'inline', markdown: 'A sentence that was deleted.' },
      text: 'A sentence that was deleted.',
    });

    expect(scroller.scrollTop).toBe(0);
  });
});
