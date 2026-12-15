import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor, Extension, type JSONContent } from '@tiptap/core';
import { ySyncPlugin } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { sharedExtensions } from './shared';

const mdManager = new MarkdownManager({ extensions: coreExtensions });

const CELL_NODES = new Set(['tableCell', 'tableHeader']);

const editors: Editor[] = [];
const errors: string[] = [];

function recordError(event: ErrorEvent): void {
  errors.push(event.message);
}

beforeEach(() => {
  errors.length = 0;
  window.addEventListener('error', recordError);
});

afterEach(() => {
  window.removeEventListener('error', recordError);
  for (const editor of editors.splice(0)) editor.destroy();
  document.body.replaceChildren();
});

function tableMarkdown(columns: number): string {
  const row = (label: string) =>
    `| ${Array.from({ length: columns }, (_, column) => `${label}${column + 1}`).join(' | ')} |`;
  return [row('Head'), `|${' --- |'.repeat(columns)}`, row('Cell'), row('Cell'), ''].join('\n');
}

function storedDoc(markdown: string): Y.Doc {
  const author = new Y.Doc();
  const editor = mountBound(author, 900);
  editor.commands.setContent(mdManager.parse(markdown) as JSONContent);
  const stored = new Y.Doc();
  Y.applyUpdate(stored, Y.encodeStateAsUpdate(author));
  return stored;
}

function mountBound(ydoc: Y.Doc, paneWidth: number): Editor {
  const pane = document.createElement('div');
  pane.className = 'tiptap-editor';
  pane.style.width = `${paneWidth}px`;
  const host = document.createElement('div');
  pane.append(host);
  document.body.append(pane);
  const editor = new Editor({
    element: host,
    extensions: [
      ...sharedExtensions,
      Extension.create({
        name: 'testYSync',
        addProseMirrorPlugins: () => [ySyncPlugin(ydoc.getXmlFragment('default'))],
      }),
    ],
  });
  editors.push(editor);
  return editor;
}

function firstHeaderCell(editor: Editor): HTMLTableCellElement {
  const cell = editor.view.dom.querySelector('table th');
  if (!(cell instanceof HTMLTableCellElement)) throw new Error('The table has no header cell');
  return cell;
}

function mouse(target: EventTarget, type: string, clientX: number, clientY: number): void {
  const held = type !== 'mouseup';
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
    button: 0,
    buttons: held ? 1 : 0,
  });
  Object.defineProperty(event, 'which', { value: held ? 1 : 0 });
  target.dispatchEvent(event);
}

function grabFirstColumnBorder(editor: Editor): { x: number; y: number; startWidth: number } {
  const cell = firstHeaderCell(editor);
  const box = cell.getBoundingClientRect();
  const x = box.right - 2;
  const y = box.top + box.height / 2;
  mouse(cell, 'mousemove', x, y);
  expect(editor.view.dom.classList.contains('resize-cursor')).toBe(true);
  const startWidth = cell.offsetWidth;
  mouse(cell, 'mousedown', x, y);
  return { x, y, startWidth };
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

function editAsPeer(stored: Y.Doc, edit: (fragment: Y.XmlFragment) => void): void {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(stored));
  edit(peer.getXmlFragment('default'));
  Y.applyUpdate(stored, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(stored)));
}

function settled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test('a column dragged wider in a table squeezed to its minimum width gets wider', () => {
  const editor = mountBound(storedDoc(tableMarkdown(6)), 300);
  const { x, y, startWidth } = grabFirstColumnBorder(editor);

  mouse(window, 'mousemove', x + 40, y);
  mouse(window, 'mousemove', x + 80, y);
  mouse(window, 'mouseup', x + 80, y);

  expect(firstHeaderCell(editor).getBoundingClientRect().width).toBeCloseTo(startWidth + 80, -1);
});

test('a column drag keeps going when someone else edits the page mid-drag', async () => {
  const stored = storedDoc(tableMarkdown(3));
  const editor = mountBound(stored, 900);
  const { x, y, startWidth } = grabFirstColumnBorder(editor);
  mouse(window, 'mousemove', x + 30, y);

  editAsPeer(stored, (fragment) => {
    const note = new Y.XmlElement('paragraph');
    note.insert(0, [new Y.XmlText('A note from someone else.')]);
    fragment.push([note]);
  });
  await settled();
  mouse(window, 'mousemove', x + 60, y);
  mouse(window, 'mouseup', x + 60, y);

  expect(errors).toEqual([]);
  expect(editor.getText()).toContain('A note from someone else.');
  expect(storedColumnWidths(stored)).toEqual([
    [startWidth + 60],
    null,
    null,
    [startWidth + 60],
    null,
    null,
    [startWidth + 60],
    null,
    null,
  ]);
});

test('a column drag ends quietly when someone else deletes that column mid-drag', async () => {
  const stored = storedDoc(tableMarkdown(3));
  const editor = mountBound(stored, 900);
  const { x, y } = grabFirstColumnBorder(editor);
  mouse(window, 'mousemove', x + 30, y);

  editAsPeer(stored, (fragment) => {
    const table = fragment
      .toArray()
      .find(
        (node): node is Y.XmlElement => node instanceof Y.XmlElement && node.nodeName === 'table',
      );
    for (const row of table?.toArray() ?? []) {
      if (row instanceof Y.XmlElement) row.delete(0, 1);
    }
  });
  await settled();
  mouse(window, 'mousemove', x + 60, y);
  mouse(window, 'mouseup', x + 60, y);

  expect(errors).toEqual([]);
  expect(editor.view.dom.querySelectorAll('table th')).toHaveLength(2);
  expect(storedColumnWidths(stored)).toEqual([null, null, null, null, null, null]);
});
