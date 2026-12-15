import type { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  applyRemoteSourceEdit,
  mountSourceUndoEditor,
  runSourceRedo,
  runSourceUndo,
  typeInSource,
} from './source-undo-rig.test-helper';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

interface Rig {
  doc: Y.Doc;
  ytext: Y.Text;
  view: EditorView;
}

function mountMarkdown(source: string): Rig {
  const doc = new Y.Doc();
  const ytext = doc.getText('source');
  ytext.insert(0, source);
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const { view, destroy } = mountSourceUndoEditor({ ytext, wiring: 'production', parent });
  cleanups.push(() => {
    destroy();
    parent.remove();
    doc.destroy();
  });
  return { doc, ytext, view };
}

function selectForwards(view: EditorView, text: string): void {
  const from = view.state.doc.toString().indexOf(text);
  view.dispatch({ selection: { anchor: from, head: from + text.length }, userEvent: 'select' });
}

function selectBackwards(view: EditorView, text: string): void {
  const from = view.state.doc.toString().indexOf(text);
  view.dispatch({ selection: { anchor: from + text.length, head: from }, userEvent: 'select' });
}

function selectionOf(view: EditorView): { anchor: number; head: number } {
  const { anchor, head } = view.state.selection.main;
  return { anchor, head };
}

function selectedText(view: EditorView): string {
  const { from, to } = view.state.selection.main;
  return view.state.sliceDoc(from, to);
}

function insertXBeforeB(doc: Y.Doc): void {
  applyRemoteSourceEdit(doc, (text) => text.insert(text.toString().indexOf('b'), 'X'));
}

function joinCrBeforeLineFeed(doc: Y.Doc): void {
  applyRemoteSourceEdit(doc, (text) => text.insert(text.toString().indexOf('\n'), '\r'));
}

function typeOverSelection(view: EditorView, text: string): void {
  view.dispatch(view.state.replaceSelection(text), { userEvent: 'input.type' });
}

describe('Markdown Source Redo restores the selection the person had when Undo began', () => {
  test('a peer insert at the selection edge before Undo stays outside the selection Redo restores', () => {
    const { doc, ytext, view } = mountMarkdown('p\r\nabc');
    typeInSource(view, '!');
    selectForwards(view, 'b');
    insertXBeforeB(doc);
    expect(view.state.doc.toString()).toBe('p\naXbc!');
    expect(selectedText(view)).toBe('b');

    runSourceUndo(view, 'production');
    expect(ytext.toString()).toBe('p\r\naXbc');
    runSourceRedo(view);
    expect(ytext.toString()).toBe('p\r\naXbc!');

    expect(selectedText(view)).toBe('b');
    typeOverSelection(view, 'Q');
    expect(ytext.toString()).toBe('p\r\naXQc!');
  });

  test('a peer insert at the selection edge between Undo and Redo stays outside the selection Redo restores', () => {
    const { doc, ytext, view } = mountMarkdown('p\r\nabc');
    typeInSource(view, '!');
    selectForwards(view, 'b');

    runSourceUndo(view, 'production');
    expect(ytext.toString()).toBe('p\r\nabc');
    insertXBeforeB(doc);
    expect(ytext.toString()).toBe('p\r\naXbc');
    runSourceRedo(view);
    expect(ytext.toString()).toBe('p\r\naXbc!');

    expect(selectedText(view)).toBe('b');
    typeOverSelection(view, 'Q');
    expect(ytext.toString()).toBe('p\r\naXQc!');
  });

  test('a selected line break a peer joins into CRLF before Undo stays selected after Redo', () => {
    const { doc, ytext, view } = mountMarkdown('a\nb');
    typeInSource(view, '!');
    selectForwards(view, '\n');
    joinCrBeforeLineFeed(doc);
    expect(ytext.toString()).toBe('a\r\nb!');
    expect(view.state.doc.toString()).toBe('a\nb!');
    expect(selectedText(view)).toBe('\n');

    runSourceUndo(view, 'production');
    expect(ytext.toString()).toBe('a\r\nb');
    runSourceRedo(view);
    expect(ytext.toString()).toBe('a\r\nb!');

    expect(selectionOf(view)).toEqual({ anchor: 1, head: 2 });
    typeOverSelection(view, 'Q');
    expect(ytext.toString()).toBe('aQb!');
  });

  test('a selected line break a peer joins into CRLF between Undo and Redo stays selected after Redo', () => {
    const { doc, ytext, view } = mountMarkdown('a\nb');
    typeInSource(view, '!');
    selectForwards(view, '\n');

    runSourceUndo(view, 'production');
    expect(ytext.toString()).toBe('a\nb');
    joinCrBeforeLineFeed(doc);
    expect(ytext.toString()).toBe('a\r\nb');
    expect(view.state.doc.toString()).toBe('a\nb');
    runSourceRedo(view);
    expect(ytext.toString()).toBe('a\r\nb!');

    expect(selectionOf(view)).toEqual({ anchor: 1, head: 2 });
    typeOverSelection(view, 'Q');
    expect(ytext.toString()).toBe('aQb!');
  });

  test('a backwards-selected line break a peer joins into CRLF between Undo and Redo stays selected backwards after Redo', () => {
    const { doc, ytext, view } = mountMarkdown('a\nb');
    typeInSource(view, '!');
    selectBackwards(view, '\n');

    runSourceUndo(view, 'production');
    expect(ytext.toString()).toBe('a\nb');
    joinCrBeforeLineFeed(doc);
    expect(ytext.toString()).toBe('a\r\nb');
    runSourceRedo(view);
    expect(ytext.toString()).toBe('a\r\nb!');

    expect(selectionOf(view)).toEqual({ anchor: 2, head: 1 });
    typeOverSelection(view, 'Q');
    expect(ytext.toString()).toBe('aQb!');
  });

  test('a peer replacing the selected character before Undo leaves Redo on the selection Undo began with', () => {
    const { doc, view } = mountMarkdown('p\r\nabc');
    typeInSource(view, '!');
    selectForwards(view, 'b');
    applyRemoteSourceEdit(doc, (text) => {
      const at = text.toString().indexOf('b');
      text.delete(at, 1);
      text.insert(at, 'YZ');
    });
    expect(selectedText(view)).toBe('YZ');
    const whenUndoBegan = selectionOf(view);

    runSourceUndo(view, 'production');
    runSourceRedo(view);

    expect(selectionOf(view)).toEqual(whenUndoBegan);
  });
});
