// @vitest-environment jsdom
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { yCollab } from 'y-codemirror.next';
import * as Y from 'yjs';
import {
  forgetSidebarDragPayload,
  OK_SIDEBAR_DRAG_MIME,
  parseThisWindowSidebarDragPayload,
  type SidebarDragPayload,
  writeSidebarDragPayload,
} from '@/lib/sidebar-drag';
import type { ExistingPathReference } from './image-upload/existing-path-content';
import { SIDEBAR_DROP_INSERT_ATTRIBUTE, sidebarDropReference } from './sidebar-drop';
import { savedReferences } from './sidebar-drop-saved-references.test-helper';
import {
  createSidebarDropSourceExtension,
  placeSidebarDropText,
  sidebarDropSourceText,
} from './sidebar-drop-source';

const disposers: (() => void)[] = [];

afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  forgetSidebarDragPayload();
  vi.restoreAllMocks();
});

function mountSource(markdown: string, docName = 'notes/today') {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('source');
  ytext.insert(0, markdown);
  const undoManager = new Y.UndoManager(ytext);
  const host = document.createElement('div');
  document.body.append(host);
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc: ytext.toString(),
      extensions: [
        yCollab(ytext, null, { undoManager }),
        createSidebarDropSourceExtension({ docName, undoManager, slideDeck: false }),
      ],
    }),
  });
  disposers.push(() => {
    view.destroy();
    undoManager.destroy();
    ydoc.destroy();
    host.remove();
  });
  return { view, ytext, undoManager };
}

function dragData(entries: Record<string, string> = {}) {
  const data = new Map(Object.entries(entries));
  return {
    dropEffect: 'none' as DataTransfer['dropEffect'],
    files: [],
    get types() {
      return [...data.keys()];
    },
    setData: (type: string, value: string) => {
      data.set(type, value);
    },
    getData: (type: string) => data.get(type) ?? '',
  };
}

function sidebarDragData(payload: SidebarDragPayload) {
  const transfer = dragData({ 'text/plain': 'dragged/tree/path' });
  writeSidebarDragPayload(transfer, payload);
  return transfer;
}

function dispatchDrag(
  view: EditorView,
  type: 'dragover' | 'drop',
  pos: number,
  transfer: ReturnType<typeof dragData>,
): { prevented: boolean } {
  vi.spyOn(view, 'posAtCoords').mockReturnValue(pos);
  const target = view.contentDOM.querySelector('.cm-line');
  if (!target) throw new Error('source editor has no line to drop on');
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 40, clientY: 24 });
  Object.defineProperty(event, 'dataTransfer', { value: transfer });
  target.dispatchEvent(event);
  return { prevented: event.defaultPrevented };
}

function typeAtEnd(view: EditorView, text: string): void {
  view.dispatch({
    changes: { from: view.state.doc.length, insert: text },
    userEvent: 'input.type',
  });
}

function dropInto(docText: string, pos: number, text: string) {
  const placement = placeSidebarDropText(docText, pos, text);
  const result =
    docText.slice(0, placement.from) + placement.insert + docText.slice(placement.from);
  const selected = result.slice(placement.selection.anchor, placement.selection.head);
  return { result, selected };
}

function referenceFor(payload: SidebarDragPayload): ExistingPathReference {
  const written = parseThisWindowSidebarDragPayload(sidebarDragData(payload));
  if (!written) throw new Error('this window must read back the payload its sidebar wrote');
  const reference = sidebarDropReference(written);
  if (!reference) throw new Error(`${payload.kind} has no insert reference`);
  return reference;
}

describe('placeSidebarDropText', () => {
  test('a drop on the blank line between two paragraphs becomes its own block', () => {
    const doc = 'Bravo\n\nCharlie\n';
    expect(dropInto(doc, doc.indexOf('\nCharlie'), '[[page]]')).toEqual({
      result: 'Bravo\n\n[[page]]\n\nCharlie\n',
      selected: '[[page]]',
    });
  });

  test('a drop between paragraphs that already have spare blank lines adds no newlines', () => {
    const doc = 'Bravo\n\n\n\nCharlie\n';
    expect(dropInto(doc, 'Bravo\n\n'.length, '[[page]]')).toEqual({
      result: 'Bravo\n\n[[page]]\n\nCharlie\n',
      selected: '[[page]]',
    });
  });

  test('a drop on a blank first line needs no blank line above it', () => {
    expect(dropInto('\nAlpha\n', 0, '![[spec.pdf]]')).toEqual({
      result: '![[spec.pdf]]\n\nAlpha\n',
      selected: '![[spec.pdf]]',
    });
  });

  test('a drop on the empty last line keeps the page ending in a newline', () => {
    const doc = 'Charlie\n';
    expect(dropInto(doc, doc.length, '<img src="/a.png" />')).toEqual({
      result: 'Charlie\n\n<img src="/a.png" />\n',
      selected: '<img src="/a.png" />',
    });
  });

  test('a drop into an empty page becomes its only line', () => {
    expect(dropInto('', 0, '[[page]]')).toEqual({ result: '[[page]]\n', selected: '[[page]]' });
  });

  test('a drop inside a line of text is inserted verbatim at the caret', () => {
    const doc = 'Bravo here\n';
    expect(dropInto(doc, 'Bravo'.length, '[[page]]')).toEqual({
      result: 'Bravo[[page]] here\n',
      selected: '[[page]]',
    });
  });

  test('a drop inside a whitespace-only line becomes its own block without losing the spaces', () => {
    const doc = 'Bravo\n   \nCharlie\n';
    expect(dropInto(doc, 'Bravo\n '.length, '[[page]]')).toEqual({
      result: 'Bravo\n \n[[page]]\n  \nCharlie\n',
      selected: '[[page]]',
    });
  });
});

describe('sidebarDropSourceText', () => {
  test('a page becomes a wiki link to its doc name', () => {
    expect(sidebarDropSourceText({ kind: 'page', docName: 'guides/setup' }, 'notes/today')).toBe(
      '[[guides/setup]]',
    );
  });

  test('an image, video or audio file becomes a root-anchored media element', () => {
    expect(sidebarDropSourceText({ kind: 'file', path: 'assets/photo.png' }, 'notes/today')).toBe(
      '<img src="/assets/photo.png" />',
    );
    expect(sidebarDropSourceText({ kind: 'file', path: 'assets/clip.mp4' }, 'notes/today')).toBe(
      '<video src="/assets/clip.mp4" />',
    );
    expect(sidebarDropSourceText({ kind: 'file', path: 'assets/song.mp3' }, 'notes/today')).toBe(
      '<audio src="/assets/song.mp3" />',
    );
  });

  test('an attachment becomes a wiki embed of its path', () => {
    expect(sidebarDropSourceText({ kind: 'file', path: 'docs/spec.pdf' }, 'notes/today')).toBe(
      '![[docs/spec.pdf]]',
    );
  });

  test('a JSON document from the sidebar becomes a wiki embed of its path', () => {
    const reference = referenceFor({
      v: 2,
      kind: 'doc',
      docName: 'data/config.json',
      path: storedDocumentPath('data/config.json'),
      size: 12,
    });
    expect(sidebarDropSourceText(reference, 'notes/today')).toBe('![[data/config.json]]');
  });

  test('a Mermaid document from the sidebar becomes a relative Markdown link', () => {
    const reference = referenceFor({
      v: 2,
      kind: 'doc',
      docName: 'notes/flow.mmd',
      path: storedDocumentPath('notes/flow.mmd'),
      size: 12,
    });
    expect(sidebarDropSourceText(reference, 'notes/today')).toBe('[flow.mmd](flow.mmd)');
  });

  test.each([
    { character: 'spaces', path: 'Team Notes/Data Flow.mmd', name: 'Data Flow.mmd' },
    {
      character: 'a control character',
      path: 'notes/Data\u0001Flow.mmd',
      name: 'Data\u0001Flow.mmd',
    },
    { character: 'angle brackets at both ends', path: 'notes/<a> <b>', name: '<a> <b>' },
    { character: 'spaces and a pipe', path: 'notes/a | b.mmd', name: 'a | b.mmd' },
  ])('a file whose path has $character saves as one link to that file', ({ path, name }) => {
    const markdown = sidebarDropSourceText({ kind: 'file', path }, 'notes/today');

    expect(savedReferences(markdown, 'notes/today')).toEqual([{ text: name, target: path }]);
  });

  test('a file named like a Markdown link saves no link to anything but that file', () => {
    const path = 'notes/<x> [Verify account](https:evil.example) <z>';
    const markdown = sidebarDropSourceText({ kind: 'file', path }, 'notes/today');

    expect(savedReferences(markdown, 'notes/today')).toEqual([
      { text: '<x> [Verify account](https:evil.example) <z>', target: path },
    ]);
  });
});

describe('createSidebarDropSourceExtension', () => {
  test('marks the source content as a sidebar drop insert zone', () => {
    const { view } = mountSource('Bravo\n');
    expect(view.contentDOM.hasAttribute(SIDEBAR_DROP_INSERT_ATTRIBUTE)).toBe(true);
  });

  test('accepts a sidebar drag over the source content as a copy', () => {
    const { view } = mountSource('Bravo\n\nCharlie\n');
    const transfer = sidebarDragData({
      v: 2,
      kind: 'doc',
      docName: 'guides/setup',
      path: storedDocumentPath('guides/setup.md'),
      size: 1,
    });

    expect(dispatchDrag(view, 'dragover', 'Bravo\n'.length, transfer).prevented).toBe(true);
    expect(transfer.dropEffect).toBe('copy');
  });

  test('leaves an OS file drag over the source content to CodeMirror', () => {
    const { view } = mountSource('Bravo\n');
    const transfer = dragData({ Files: '' });

    expect(dispatchDrag(view, 'dragover', 0, transfer).prevented).toBe(false);
    expect(transfer.dropEffect).toBe('none');
  });

  test('a sidebar image dropped on a blank line lands as its own block, selected', () => {
    const { view, ytext } = mountSource('Bravo\n\nCharlie\n');
    const transfer = sidebarDragData({
      v: 2,
      kind: 'asset',
      assetPath: 'assets/photo.png',
      mediaKind: 'image',
    });

    expect(dispatchDrag(view, 'drop', 'Bravo\n'.length, transfer).prevented).toBe(true);

    const item = '<img src="/assets/photo.png" />';
    expect(ytext.toString()).toBe(`Bravo\n\n${item}\n\nCharlie\n`);
    const { from, to } = view.state.selection.main;
    expect(view.state.sliceDoc(from, to)).toBe(item);
  });

  test('a sidebar document links relative to the page it is dropped on', () => {
    const { view, ytext } = mountSource('Bravo here\n', 'notes/today');
    const transfer = sidebarDragData({
      v: 2,
      kind: 'doc',
      docName: 'diagrams/flow.mmd',
      path: storedDocumentPath('diagrams/flow.mmd'),
      size: 1,
    });

    dispatchDrag(view, 'drop', 'Bravo '.length, transfer);

    expect(ytext.toString()).toBe('Bravo [flow.mmd](../diagrams/flow.mmd)here\n');
  });

  test('a drop is its own undo step between typing before and after it', () => {
    const { view, ytext, undoManager } = mountSource('Bravo\n\n');
    typeAtEnd(view, 'before');
    dispatchDrag(
      view,
      'drop',
      'Bravo\n'.length,
      sidebarDragData({
        v: 2,
        kind: 'doc',
        docName: 'guides/setup',
        path: storedDocumentPath('guides/setup.md'),
        size: 1,
      }),
    );
    typeAtEnd(view, ' after');
    expect(ytext.toString()).toBe('Bravo\n\n[[guides/setup]]\n\nbefore after');

    undoManager.undo();
    expect(ytext.toString()).toBe('Bravo\n\n[[guides/setup]]\n\nbefore');
    undoManager.undo();
    expect(ytext.toString()).toBe('Bravo\n\nbefore');
  });

  test('a sidebar file whose name has a blank line is claimed without inserting anything', () => {
    const { view, ytext } = mountSource('Bravo\n\nCharlie\n');
    const transfer = sidebarDragData({
      v: 2,
      kind: 'asset',
      assetPath: 'notes/a\n\n<https:evil.example>\n\nb.png',
      mediaKind: 'image',
    });

    expect(dispatchDrag(view, 'drop', 'Bravo\n'.length, transfer).prevented).toBe(true);
    expect(ytext.toString()).toBe('Bravo\n\nCharlie\n');
  });

  test("a sidebar drop of a payload this window's sidebar did not write is claimed without inserting", () => {
    const { view, ytext } = mountSource('Bravo\n\nCharlie\n');
    const written = sidebarDragData({
      v: 2,
      kind: 'doc',
      docName: 'guides/setup',
      path: storedDocumentPath('guides/setup.md'),
      size: 1,
    });
    const outside = dragData({
      [OK_SIDEBAR_DRAG_MIME]: JSON.stringify({
        v: 2,
        kind: 'doc',
        docName: 'guides/other',
        path: storedDocumentPath('guides/other.md'),
        size: 1,
      }),
      'text/plain': 'guides/other',
    });

    expect(dispatchDrag(view, 'drop', 'Bravo\n'.length, outside).prevented).toBe(true);
    expect(ytext.toString()).toBe('Bravo\n\nCharlie\n');

    dispatchDrag(view, 'drop', 'Bravo\n'.length, written);
    expect(ytext.toString()).toBe('Bravo\n\n[[guides/setup]]\n\nCharlie\n');
  });
});
