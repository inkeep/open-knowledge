import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor, Extension, type Extensions, type JSONContent } from '@tiptap/core';
import { ySyncPlugin } from '@tiptap/y-tiptap';
import { afterEach, assert, beforeEach, expect, onTestFinished, test } from 'vitest';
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

const mounts: { editor: Editor; pane: HTMLElement }[] = [];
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
  for (const { editor, pane } of mounts.splice(0)) {
    editor.destroy();
    pane.remove();
  }
});

function tableMarkdown(columns: number): string {
  const row = (label: string) =>
    `| ${Array.from({ length: columns }, (_, column) => `${label}${column + 1}`).join(' | ')} |`;
  return [row('Head'), `|${' --- |'.repeat(columns)}`, row('Cell'), row('Cell'), ''].join('\n');
}

function makeDocument(): Y.Doc {
  const doc = new Y.Doc();
  onTestFinished(() => doc.destroy());
  return doc;
}

function storedDoc(markdown: string): Y.Doc {
  const author = makeDocument();
  const editor = mountBound(author, 900);
  editor.commands.setContent(mdManager.parse(markdown) as JSONContent);
  const stored = makeDocument();
  Y.applyUpdate(stored, Y.encodeStateAsUpdate(author));
  return stored;
}

function mountBound(
  ydoc: Y.Doc,
  paneWidth: number,
  extensions: Extensions = sharedExtensions,
): Editor {
  const pane = document.createElement('div');
  pane.className = 'tiptap-editor';
  pane.style.width = `${paneWidth}px`;
  const host = document.createElement('div');
  pane.append(host);
  document.body.append(pane);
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
  mounts.push({ editor, pane });
  return editor;
}

function firstHeaderCell(editor: Editor): HTMLTableCellElement {
  const cell = editor.view.dom.querySelector('table th');
  if (!(cell instanceof HTMLTableCellElement)) throw new Error('The table has no header cell');
  return cell;
}

function mouse(
  target: EventTarget,
  type: string,
  clientX: number,
  clientY: number,
  held = type !== 'mouseup',
): void {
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
  const peer = makeDocument();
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

function countUpdates(ydoc: Y.Doc): { readonly count: number } {
  const counter = { count: 0 };
  ydoc.on('update', () => {
    counter.count += 1;
  });
  return counter;
}

function firstRenderedColumn(editor: Editor): HTMLTableColElement {
  const column = editor.view.dom.querySelector('table colgroup col');
  assert(column instanceof HTMLTableColElement, 'the table has a colgroup');
  return column;
}

function firstColumnWidths(width: number): (number[] | null)[] {
  return [[width], null, null, [width], null, null, [width], null, null];
}

function widenFirstColumn(editor: Editor): number {
  const { x, y, startWidth } = grabFirstColumnBorder(editor);

  mouse(window, 'mousemove', x + 20, y);
  mouse(window, 'mousemove', x + 40, y);
  mouse(window, 'mouseup', x + 40, y);

  return startWidth + 40;
}

test('an untouched table loads, reflows and gets clicked on its column border without writing to the document', () => {
  const stored = storedDoc(TRACKER_TABLE_MD);
  const editor = mountBound(stored, 900);
  const updates = countUpdates(stored);
  const widthsBefore = storedColumnWidths(stored);
  let localDocChanges = 0;
  editor.on('transaction', ({ transaction }) => {
    if (transaction.docChanged) localDocChanges += 1;
  });
  const pane = editor.view.dom.closest('.tiptap-editor');
  assert(pane instanceof HTMLElement, 'the editor is in a resizable pane');
  const table = editor.view.dom.querySelector('table');
  assert(table instanceof HTMLTableElement, 'the persisted table was rendered');
  const wrapper = table.parentElement;
  assert(wrapper, 'the table wrapper was rendered');
  wrapper.style.width = '100%';
  table.style.width = '100%';
  const header = firstHeaderCell(editor);
  const initialWidth = header.offsetWidth;
  pane.style.width = '600px';
  window.dispatchEvent(new Event('resize'));
  const middleWidth = header.offsetWidth;
  expect(middleWidth).toBeLessThan(initialWidth);
  pane.style.width = '350px';
  window.dispatchEvent(new Event('resize'));
  expect(header.offsetWidth).toBeLessThan(middleWidth);

  const click = grabFirstColumnBorder(editor);
  mouse(window, 'mouseup', click.x, click.y);

  const nudge = grabFirstColumnBorder(editor);
  mouse(window, 'mousemove', nudge.x + 2, nudge.y);
  mouse(window, 'mouseup', nudge.x + 2, nudge.y);

  expect(updates.count).toBe(0);
  expect(localDocChanges).toBe(0);
  expect(storedColumnWidths(stored)).toEqual(widthsBefore);
  expect(firstRenderedColumn(editor).style.width).toBe('');
});

test('a press released outside the window without moving does not store the measured width', () => {
  const stored = storedDoc(TRACKER_TABLE_MD);
  const editor = mountBound(stored, 900);
  const updates = countUpdates(stored);

  const { x, y } = grabFirstColumnBorder(editor);
  mouse(document.body, 'mousemove', x + 1, y, false);

  expect(updates.count).toBe(0);
  expect(storedColumnWidths(stored)).toEqual(Array(9).fill(null));
});

test('dragging a column border stores the new width on every cell of that column', () => {
  const stored = storedDoc(TRACKER_TABLE_MD);
  const editor = mountBound(stored, 900);
  const updates = countUpdates(stored);

  const width = widenFirstColumn(editor);

  expect(updates.count).toBe(1);
  expect(storedColumnWidths(stored)).toEqual(firstColumnWidths(width));

  const peer = makeDocument();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(stored));
  const peerEditor = mountBound(peer, 900);
  expect(firstRenderedColumn(peerEditor).style.width).toBe(`${width}px`);
});

test('re-applying the widths a column already has does not produce a Yjs update', () => {
  const stored = storedDoc(TRACKER_TABLE_MD);
  const editor = mountBound(stored, 900);
  const width = widenFirstColumn(editor);
  const updates = countUpdates(stored);

  const tr = editor.state.tr;
  editor.state.doc.descendants((node, pos) => {
    if (CELL_NODES.has(node.type.name) && Array.isArray(node.attrs.colwidth)) {
      tr.setNodeMarkup(pos, null, { ...node.attrs, colwidth: [...node.attrs.colwidth] });
    }
  });
  editor.view.dispatch(tr);

  const { x, y } = grabFirstColumnBorder(editor);
  mouse(window, 'mouseup', x, y);

  expect(updates.count).toBe(0);
  expect(storedColumnWidths(stored)).toEqual(firstColumnWidths(width));
});

test('extending every editor extension again, as the cold-mount timing wrapper does, still mounts one click guard', () => {
  const stored = storedDoc(TRACKER_TABLE_MD);
  const editor = mountBound(
    stored,
    900,
    sharedExtensions.map((extension: Extensions[number]) => extension.extend({})),
  );
  const updates = countUpdates(stored);

  const { x, y } = grabFirstColumnBorder(editor);
  mouse(window, 'mouseup', x, y);
  expect(updates.count).toBe(0);

  const width = widenFirstColumn(editor);
  expect(updates.count).toBe(1);
  expect(storedColumnWidths(stored)).toEqual(firstColumnWidths(width));
});
