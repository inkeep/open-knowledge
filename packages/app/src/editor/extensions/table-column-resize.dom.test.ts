import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor, Extension, type Extensions, type JSONContent } from '@tiptap/core';
import { columnResizingPluginKey } from '@tiptap/pm/tables';
import { ySyncPlugin } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { sharedExtensions } from './shared';

const mdManager = new MarkdownManager({ extensions: coreExtensions });

const TRACKER_TABLE_MD = [
  '| WS | Workstream | Progress |',
  '| - | - | - |',
  '| 1 | **DO performance** | `▰▰▰▱▱▱▱▱▱▱ 35%` |',
  '| 2 | **Sharing** | `▱▱▱▱▱▱▱▱▱▱ 0%` |',
  '',
].join('\n');

const CELL_NODES = new Set(['tableCell', 'tableHeader']);

const FIRST_COLUMN_RESIZED_TO_177 = [[177], null, null, [177], null, null, [177], null, null];

const LEGACY_PRESSED_BUTTON_KEY = 'which';

let renderedCellWidth = 137;
let offsetWidthDescriptor: PropertyDescriptor | undefined;
const editors: Editor[] = [];

beforeEach(() => {
  renderedCellWidth = 137;
  offsetWidthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() {
      return renderedCellWidth;
    },
  });
});

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  document.body.replaceChildren();
  if (offsetWidthDescriptor) {
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', offsetWidthDescriptor);
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, 'offsetWidth');
  }
});

function mountBound(ydoc: Y.Doc, extensions: Extensions = sharedExtensions): Editor {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    extensions: [
      ...extensions,
      Extension.create({
        name: 'testYSync',
        addProseMirrorPlugins: () => [ySyncPlugin(ydoc.getXmlFragment('default'))],
      }),
    ],
  });
  editors.push(editor);
  return editor;
}

function storedTrackerDoc(): Y.Doc {
  const author = new Y.Doc();
  const editor = mountBound(author);
  editor.commands.setContent(mdManager.parse(TRACKER_TABLE_MD) as JSONContent);
  const stored = new Y.Doc();
  Y.applyUpdate(stored, Y.encodeStateAsUpdate(author));
  return stored;
}

function countUpdates(ydoc: Y.Doc): { readonly count: number } {
  const counter = { count: 0 };
  ydoc.on('update', () => {
    counter.count += 1;
  });
  return counter;
}

function storedColumnWidths(ydoc: Y.Doc): unknown[] {
  const widths: unknown[] = [];
  const walk = (node: Y.XmlElement | Y.XmlFragment) => {
    for (const child of node.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (CELL_NODES.has(child.nodeName)) widths.push(child.getAttribute('colwidth') ?? null);
      walk(child);
    }
  };
  walk(ydoc.getXmlFragment('default'));
  return widths;
}

function firstColumnHandle(editor: Editor): number {
  let handle = -1;
  editor.state.doc.descendants((node, pos) => {
    if (handle !== -1) return false;
    if (node.type.name === 'tableHeader') handle = pos;
    return undefined;
  });
  if (handle === -1) throw new Error('The document has no table header cell');
  return handle;
}

function hoverColumnBorder(editor: Editor, handle: number): HTMLElement {
  editor.view.dispatch(editor.state.tr.setMeta(columnResizingPluginKey, { setHandle: handle }));
  const cell = editor.view.nodeDOM(handle);
  if (!(cell instanceof HTMLElement)) throw new Error('The header cell is not rendered');
  return cell;
}

function mouse(target: EventTarget, type: string, clientX: number, held: boolean): void {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    button: 0,
    buttons: held ? 1 : 0,
  });
  Object.defineProperty(event, LEGACY_PRESSED_BUTTON_KEY, { value: held ? 1 : 0 });
  target.dispatchEvent(event);
}

function firstRenderedColumn(editor: Editor): HTMLTableColElement {
  const col = editor.view.dom.querySelector('table colgroup col');
  if (!(col instanceof HTMLTableColElement)) throw new Error('The table has no colgroup');
  return col;
}

test('an untouched table loads, reflows and gets clicked on its column border without writing to the document', () => {
  const stored = storedTrackerDoc();
  const editor = mountBound(stored);
  const updates = countUpdates(stored);
  const widthsBefore = storedColumnWidths(stored);
  let localDocChanges = 0;
  editor.on('transaction', ({ transaction }) => {
    if (transaction.docChanged) localDocChanges += 1;
  });

  renderedCellWidth = 152;
  window.dispatchEvent(new Event('resize'));
  renderedCellWidth = 118;
  window.dispatchEvent(new Event('resize'));

  const cell = hoverColumnBorder(editor, firstColumnHandle(editor));
  mouse(cell, 'mousedown', 200, true);
  mouse(cell, 'mouseup', 200, false);

  mouse(cell, 'mousedown', 200, true);
  mouse(cell, 'mousemove', 202, true);
  mouse(cell, 'mouseup', 202, false);

  expect(updates.count).toBe(0);
  expect(localDocChanges).toBe(0);
  expect(storedColumnWidths(stored)).toEqual(widthsBefore);
  expect(firstRenderedColumn(editor).style.width).toBe('');
});

test('a press released outside the window without moving does not store the measured width', () => {
  const stored = storedTrackerDoc();
  const editor = mountBound(stored);
  const updates = countUpdates(stored);

  const cell = hoverColumnBorder(editor, firstColumnHandle(editor));
  mouse(cell, 'mousedown', 200, true);
  mouse(document.body, 'mousemove', 201, false);

  expect(updates.count).toBe(0);
  expect(storedColumnWidths(stored).every((width) => width === null)).toBe(true);
});

test('dragging a column border stores the new width on every cell of that column', () => {
  const stored = storedTrackerDoc();
  const editor = mountBound(stored);
  const updates = countUpdates(stored);

  const cell = hoverColumnBorder(editor, firstColumnHandle(editor));
  mouse(cell, 'mousedown', 200, true);
  mouse(cell, 'mousemove', 220, true);
  mouse(cell, 'mousemove', 240, true);
  mouse(cell, 'mouseup', 240, false);

  expect(updates.count).toBe(1);
  expect(storedColumnWidths(stored)).toEqual(FIRST_COLUMN_RESIZED_TO_177);

  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(stored));
  const peerEditor = mountBound(peer);
  expect(firstRenderedColumn(peerEditor).style.width).toBe('177px');
});

test('re-applying the widths a column already has does not produce a Yjs update', () => {
  const stored = storedTrackerDoc();
  const editor = mountBound(stored);
  const cell = hoverColumnBorder(editor, firstColumnHandle(editor));
  mouse(cell, 'mousedown', 200, true);
  mouse(cell, 'mousemove', 240, true);
  mouse(cell, 'mouseup', 240, false);
  const updates = countUpdates(stored);

  const tr = editor.state.tr;
  editor.state.doc.descendants((node, pos) => {
    if (CELL_NODES.has(node.type.name) && Array.isArray(node.attrs.colwidth)) {
      tr.setNodeMarkup(pos, null, { ...node.attrs, colwidth: [...node.attrs.colwidth] });
    }
  });
  editor.view.dispatch(tr);

  const again = hoverColumnBorder(editor, firstColumnHandle(editor));
  mouse(again, 'mousedown', 300, true);
  mouse(again, 'mouseup', 300, false);

  expect(updates.count).toBe(0);
  expect(storedColumnWidths(stored)).toEqual(FIRST_COLUMN_RESIZED_TO_177);
});

test('extending every editor extension again, as the cold-mount timing wrapper does, still mounts one click guard', () => {
  const stored = storedTrackerDoc();
  const editor = mountBound(
    stored,
    sharedExtensions.map((extension) => extension.extend({})),
  );
  const updates = countUpdates(stored);

  const cell = hoverColumnBorder(editor, firstColumnHandle(editor));
  mouse(cell, 'mousedown', 200, true);
  mouse(cell, 'mouseup', 200, false);
  expect(updates.count).toBe(0);

  mouse(cell, 'mousedown', 200, true);
  mouse(cell, 'mousemove', 240, true);
  mouse(cell, 'mouseup', 240, false);
  expect(updates.count).toBe(1);
  expect(storedColumnWidths(stored)).toEqual(FIRST_COLUMN_RESIZED_TO_177);
});
