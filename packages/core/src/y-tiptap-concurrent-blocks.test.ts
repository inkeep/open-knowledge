import { getSchema } from '@tiptap/core';
import { NodeRangeSelection } from '@tiptap/extension-node-range';
import { splitBlock } from '@tiptap/pm/commands';
import type { Node as PmNode } from '@tiptap/pm/model';
import { splitListItem } from '@tiptap/pm/schema-list';
import {
  EditorState,
  NodeSelection,
  Selection,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state';
import {
  absolutePositionToRelativePosition,
  relativePositionToAbsolutePosition,
  undo,
  updateYFragment,
  ySyncPlugin,
  ySyncPluginKey,
  yUndoPlugin,
  yUndoPluginKey,
  yXmlFragmentToProseMirrorRootNode,
} from '@tiptap/y-tiptap';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { sharedExtensions } from './extensions/shared.ts';
import { MarkdownManager } from './markdown/index.ts';

const schema = getSchema(sharedExtensions);
const mdManager = new MarkdownManager({ extensions: sharedExtensions });

interface PluginView {
  update?: (view: HeadlessEditor, previous: EditorState) => void;
  destroy?: () => void;
}

class HeadlessEditor {
  state: EditorState;
  private readonly pluginViews: PluginView[] = [];

  constructor(state: EditorState) {
    this.state = state;
    for (const plugin of state.plugins) {
      const pluginView = plugin.spec.view?.(this as never) as PluginView | undefined;
      if (pluginView) this.pluginViews.push(pluginView);
    }
  }

  dispatch(tr: Transaction): void {
    const previous = this.state;
    this.state = this.state.apply(tr);
    for (const pluginView of this.pluginViews) pluginView.update?.(this, previous);
  }

  hasFocus(): boolean {
    return true;
  }

  destroy(): void {
    for (const pluginView of this.pluginViews) pluginView.destroy?.();
  }
}

interface Writer {
  readonly doc: Y.Doc;
  readonly editor: HeadlessEditor;
}

const REMOTE = Symbol('remote');
const opened: Array<{ destroy: () => void }> = [];
let undelivered: Array<() => void> | null = null;

afterEach(() => {
  undelivered = null;
  for (const resource of opened.splice(0)) resource.destroy();
});

function relay(from: Y.Doc, to: Y.Doc): void {
  from.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === REMOTE) return;
    const deliver = () => Y.applyUpdate(to, update, REMOTE);
    if (undelivered) undelivered.push(deliver);
    else deliver();
  });
}

function beforeEitherHearsTheOther(edits: () => void): void {
  undelivered = [];
  edits();
  const pending = undelivered;
  undelivered = null;
  for (const deliver of pending) deliver();
}

function writersOn(markdown: string, { withUndo = false } = {}): [Writer, Writer] {
  const seed = new Y.Doc();
  updateYFragment(
    seed,
    seed.getXmlFragment('default'),
    schema.nodeFromJSON(mdManager.parse(markdown)),
    { mapping: new Map(), isOMark: new Map() },
  );
  const docs = [new Y.Doc(), new Y.Doc()] as const;
  for (const doc of docs) Y.applyUpdate(doc, Y.encodeStateAsUpdate(seed));
  seed.destroy();
  relay(docs[0], docs[1]);
  relay(docs[1], docs[0]);
  const writers = docs.map((doc) => {
    const editor = new HeadlessEditor(
      EditorState.create({
        schema,
        plugins: [ySyncPlugin(doc.getXmlFragment('default')), ...(withUndo ? [yUndoPlugin()] : [])],
      }),
    );
    opened.push(editor, doc);
    return { doc, editor };
  });
  return [writers[0] as Writer, writers[1] as Writer];
}

function pressEnterAtEndOfBlock(writer: Writer, blockIndex: number): void {
  const { editor } = writer;
  let end = 0;
  for (let i = 0; i <= blockIndex; i++) end += editor.state.doc.child(i).nodeSize;
  editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, end - 1)));
  splitBlock(editor.state, (tr) => editor.dispatch(tr));
}

function pressEnterAtEndOfPage(writer: Writer): void {
  const { editor } = writer;
  editor.dispatch(editor.state.tr.setSelection(Selection.atEnd(editor.state.doc)));
  splitBlock(editor.state, (tr) => editor.dispatch(tr));
}

function type(writer: Writer, text: string): void {
  writer.editor.dispatch(writer.editor.state.tr.insertText(text));
}

function pressEnterAtEndOfListItem(writer: Writer, itemText: string): void {
  const { editor } = writer;
  let end = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'listItem' && node.textContent === itemText)
      end = pos + node.nodeSize - 2;
    return end < 0;
  });
  editor.dispatch(
    editor.state.tr.setSelection(TextSelection.near(editor.state.doc.resolve(end), -1)),
  );
  splitListItem(schema.nodes.listItem)(editor.state, (tr) => editor.dispatch(tr));
}

function moveBlockAboveThePreviousOne(writer: Writer, blockIndex: number): void {
  const { editor } = writer;
  const { doc } = editor.state;
  let from = 0;
  for (let i = 0; i < blockIndex; i++) from += doc.child(i).nodeSize;
  const to = from + doc.child(blockIndex).nodeSize;
  const aboveFrom = from - doc.child(blockIndex - 1).nodeSize;
  const movingNode = doc.slice(from, to).content;
  const aboveNode = doc.slice(aboveFrom, from).content;
  editor.dispatch(editor.state.tr.replaceWith(aboveFrom, to, movingNode.append(aboveNode)));
}

function blockStart(doc: PmNode, blockIndex: number): number {
  let from = 0;
  for (let i = 0; i < blockIndex; i++) from += doc.child(i).nodeSize;
  return from;
}

function deleteBlock(writer: Writer, blockIndex: number): void {
  const { editor } = writer;
  const from = blockStart(editor.state.doc, blockIndex);
  editor.dispatch(editor.state.tr.delete(from, from + editor.state.doc.child(blockIndex).nodeSize));
}

function moveBlockToTheEnd(writer: Writer, blockIndex: number): void {
  const { editor } = writer;
  const { doc } = editor.state;
  const from = blockStart(doc, blockIndex);
  const to = from + doc.child(blockIndex).nodeSize;
  const movingNode = doc.slice(from, to).content;
  const below = doc.slice(to, doc.content.size).content;
  editor.dispatch(editor.state.tr.replaceWith(from, doc.content.size, below.append(movingNode)));
}

function listItemPositions(doc: PmNode): number[] {
  const positions: number[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === 'listItem') positions.push(pos);
    return node.type.name !== 'listItem';
  });
  return positions;
}

function blockNodes(doc: PmNode): PmNode[] {
  const nodes: PmNode[] = [];
  doc.forEach((block) => {
    nodes.push(block);
  });
  return nodes;
}

function listItemNodes(doc: PmNode): PmNode[] {
  return listItemPositions(doc).map((pos) => doc.nodeAt(pos) as PmNode);
}

function moveListItemsAboveThePreviousOne(writer: Writer, first: number, last: number): void {
  const { editor } = writer;
  const { doc } = editor.state;
  const positions = listItemPositions(doc);
  const from = positions[first] as number;
  const lastPos = positions[last] as number;
  const to = lastPos + (doc.nodeAt(lastPos) as PmNode).nodeSize;
  const target = positions[first - 1] as number;
  editor.dispatch(
    editor.state.tr.setSelection(TextSelection.between(doc.resolve(from + 2), doc.resolve(to - 2))),
  );
  const moved = editor.state.doc.slice(from, to).content;
  const tr = editor.state.tr.deleteRange(from, to);
  tr.insert(tr.mapping.map(target), moved);
  editor.dispatch(tr);
}

function typeAtEndOfBlock(writer: Writer, blockIndex: number, text: string): void {
  const { editor } = writer;
  let end = 0;
  for (let i = 0; i <= blockIndex; i++) end += editor.state.doc.child(i).nodeSize;
  editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, end - 1)));
  type(writer, text);
}

function typeAtEndOfListItem(writer: Writer, itemIndex: number, text: string): void {
  const { editor } = writer;
  const pos = listItemPositions(editor.state.doc)[itemIndex] as number;
  const end = pos + (editor.state.doc.nodeAt(pos) as PmNode).nodeSize - 2;
  editor.dispatch(
    editor.state.tr.setSelection(TextSelection.near(editor.state.doc.resolve(end), -1)),
  );
  type(writer, text);
}

function listItemTexts(doc: PmNode): string[] {
  const texts: string[] = [];
  doc.descendants((node) => {
    if (node.type.name === 'listItem') texts.push(node.textContent);
    return node.type.name !== 'listItem';
  });
  return texts;
}

function blockTexts(doc: PmNode): string[] {
  const texts: string[] = [];
  doc.forEach((block) => {
    texts.push(block.textContent);
  });
  return texts;
}

function freshReaderDoc(writer: Writer): PmNode {
  const reader = new Y.Doc();
  Y.applyUpdate(reader, Y.encodeStateAsUpdate(writer.doc));
  const doc = yXmlFragmentToProseMirrorRootNode(reader.getXmlFragment('default'), schema);
  reader.destroy();
  return doc;
}

function freshReader(writer: Writer): string[] {
  return blockTexts(freshReaderDoc(writer));
}

function rearrangeBlocks(writer: Writer, order: ReadonlyArray<number | string>): void {
  const { editor } = writer;
  const { doc } = editor.state;
  const blocks = blockNodes(doc);
  const content = order.map((entry) =>
    typeof entry === 'number'
      ? (blocks[entry] as PmNode)
      : schema.nodes.paragraph.create(null, schema.text(entry)),
  );
  editor.dispatch(editor.state.tr.replaceWith(0, doc.content.size, content));
}

function rearrangeListItems(writer: Writer, order: ReadonlyArray<number | string>): void {
  const { editor } = writer;
  const { doc } = editor.state;
  const positions = listItemPositions(doc);
  const items = listItemNodes(doc);
  const from = positions[0] as number;
  const to =
    (positions[positions.length - 1] as number) + (items[items.length - 1] as PmNode).nodeSize;
  const content = order.map((entry) =>
    typeof entry === 'number'
      ? (items[entry] as PmNode)
      : schema.nodes.listItem.create(null, schema.nodes.paragraph.create(null, schema.text(entry))),
  );
  editor.dispatch(editor.state.tr.replaceWith(from, to, content));
}

function timesTyped(texts: readonly string[], letter: string): number {
  return texts.join('\n').split(letter).length - 1;
}

function expectSavedAndShown(
  read: (doc: PmNode) => string[],
  writers: readonly Writer[],
  typed: readonly string[],
  expected: readonly string[],
): void {
  const saved = read(freshReaderDoc(writers[0] as Writer));
  for (const letter of typed)
    expect(timesTyped(saved, letter), `times ${letter} was saved`).toBe(1);
  expect(saved).toEqual(expected);
  for (const writer of writers) {
    expect(read(freshReaderDoc(writer))).toEqual(expected);
    expect(read(writer.editor.state.doc)).toEqual(expected);
  }
}

describe('two writers adding blocks next to each other', () => {
  test('a paragraph made directly above another writer’s empty paragraph keeps each writer’s text in its own paragraph', () => {
    const [above, below] = writersOn('# Title\n\nStart.\n');
    pressEnterAtEndOfPage(below);
    pressEnterAtEndOfBlock(above, 1);
    type(below, 'x');
    type(above, 'y');

    expect(freshReader(below)).toEqual(['Title', 'Start.', 'y', 'x']);
    expect(blockTexts(above.editor.state.doc)).toEqual(['Title', 'Start.', 'y', 'x']);
    expect(blockTexts(below.editor.state.doc)).toEqual(['Title', 'Start.', 'y', 'x']);
  });

  test('a paragraph pasted directly above an identical paragraph of another writer keeps each paragraph’s text once', () => {
    const [above, below] = writersOn('# Title\n\nStart.\n');
    pressEnterAtEndOfPage(below);
    type(below, 'a');
    const startEnd =
      above.editor.state.doc.child(0).nodeSize + above.editor.state.doc.child(1).nodeSize;
    above.editor.dispatch(
      above.editor.state.tr.insert(startEnd, schema.nodes.paragraph.create(null, schema.text('a'))),
    );
    above.editor.dispatch(
      above.editor.state.tr.setSelection(
        TextSelection.create(above.editor.state.doc, startEnd + 2),
      ),
    );
    type(above, 'y');
    type(below, 'x');

    expect(freshReader(below)).toEqual(['Title', 'Start.', 'ay', 'ax']);
    expect(blockTexts(above.editor.state.doc)).toEqual(['Title', 'Start.', 'ay', 'ax']);
    expect(blockTexts(below.editor.state.doc)).toEqual(['Title', 'Start.', 'ay', 'ax']);
  });

  test('a paragraph made directly above another writer’s non-empty paragraph keeps each writer’s text in its own paragraph', () => {
    const [above, below] = writersOn('# Title\n\nStart.\n');
    pressEnterAtEndOfPage(below);
    type(below, 'z');
    pressEnterAtEndOfBlock(above, 1);
    type(below, 'x');
    type(above, 'y');

    expect(freshReader(below)).toEqual(['Title', 'Start.', 'y', 'zx']);
    expect(blockTexts(above.editor.state.doc)).toEqual(['Title', 'Start.', 'y', 'zx']);
    expect(blockTexts(below.editor.state.doc)).toEqual(['Title', 'Start.', 'y', 'zx']);
  });

  test('a list item made directly above another writer’s empty list item keeps each writer’s text in its own item', () => {
    const [above, below] = writersOn('# Title\n\n- one\n');
    pressEnterAtEndOfListItem(below, 'one');
    pressEnterAtEndOfListItem(above, 'one');
    type(below, 'x');
    type(above, 'y');

    expect(listItemTexts(freshReaderDoc(below))).toEqual(['one', 'y', 'x']);
    expect(listItemTexts(above.editor.state.doc)).toEqual(['one', 'y', 'x']);
    expect(listItemTexts(below.editor.state.doc)).toEqual(['one', 'y', 'x']);
  });
});

describe('one writer moving a block while another types into an identical neighbour', () => {
  test('a paragraph moved above an identical paragraph keeps the text the other writer typed once, in the first of the two', () => {
    const [mover, typist] = writersOn('# Title\n\nSame.\n\nSame.\n');
    const [, stayed, moving] = blockNodes(mover.editor.state.doc);
    beforeEitherHearsTheOther(() => {
      moveBlockAboveThePreviousOne(mover, 2);
      typeAtEndOfBlock(typist, 1, 'x');
      expect(blockNodes(mover.editor.state.doc)[2]).toBe(stayed);
      expect(blockNodes(mover.editor.state.doc)[1]).toBe(moving);
      expect(blockTexts(typist.editor.state.doc)).toEqual(['Title', 'Same.x', 'Same.']);
    });

    expectSavedAndShown(blockTexts, [typist, mover], ['x'], ['Title', 'Same.x', 'Same.']);
  });

  test('two list items moved above an item identical to the first of them keep the text the other writer typed once, in the first item', () => {
    const [mover, typist] = writersOn('# Title\n\n- one\n- one\n- two\n');
    const [stayed, first, second] = listItemNodes(mover.editor.state.doc);
    beforeEitherHearsTheOther(() => {
      moveListItemsAboveThePreviousOne(mover, 1, 2);
      typeAtEndOfListItem(typist, 0, 'x');
      const reordered = listItemNodes(mover.editor.state.doc);
      expect(reordered[0]).toBe(first);
      expect(reordered[1]).toBe(second);
      expect(reordered[2]).toBe(stayed);
      expect(listItemTexts(typist.editor.state.doc)).toEqual(['onex', 'one', 'two']);
    });

    expectSavedAndShown(listItemTexts, [typist, mover], ['x'], ['onex', 'two', 'one']);
  });

  test('dragging the first two of the bullets red, blue, red, blue, blue above the last keeps the mark the other writer added to the fifth once, in the fifth position', () => {
    const [mover, typist] = writersOn('# Title\n\n- red\n- blue\n- red\n- blue\n- blue\n- end\n');
    const before = listItemNodes(mover.editor.state.doc);
    beforeEitherHearsTheOther(() => {
      rearrangeListItems(mover, [2, 3, 4, 0, 1, 5]);
      typeAtEndOfListItem(typist, 4, '!');
      const dragged = listItemNodes(mover.editor.state.doc);
      expect(dragged.map((item) => before.indexOf(item))).toEqual([2, 3, 4, 0, 1, 5]);
      expect(listItemTexts(typist.editor.state.doc)).toEqual([
        'red',
        'blue',
        'red',
        'blue',
        'blue!',
        'end',
      ]);
    });

    expectSavedAndShown(
      listItemTexts,
      [typist, mover],
      ['!'],
      ['red', 'blue', 'blue', 'red', 'blue!', 'end'],
    );
  });
});

describe('one writer removing or reordering a block while another types into an identical one', () => {
  test('deleting the first of two identical paragraphs keeps the other writer’s text and caret in the paragraph that stayed', () => {
    const [deleter, typist] = writersOn('# Title\n\nSame.\n\nSame.\n');
    beforeEitherHearsTheOther(() => {
      deleteBlock(deleter, 1);
      typeAtEndOfBlock(typist, 2, 'x');
      expect(blockTexts(deleter.editor.state.doc)).toEqual(['Title', 'Same.']);
      expect(blockTexts(typist.editor.state.doc)).toEqual(['Title', 'Same.', 'Same.x']);
    });

    expect(freshReader(typist)).toEqual(['Title', 'Same.x']);
    type(typist, 'y');
    const converged = ['Title', 'Same.xy'];
    expect(freshReader(typist)).toEqual(converged);
    expect(freshReader(deleter)).toEqual(converged);
    expect(blockTexts(deleter.editor.state.doc)).toEqual(converged);
    expect(blockTexts(typist.editor.state.doc)).toEqual(converged);
  });

  test('moving the first of two identical paragraphs below the second keeps the other writer’s text once, with their caret, in the last paragraph', () => {
    const [mover, typist] = writersOn('# Title\n\nSame.\n\nOther.\n\nSame.\n');
    const [, moving, other, stayed] = blockNodes(mover.editor.state.doc);
    beforeEitherHearsTheOther(() => {
      moveBlockToTheEnd(mover, 1);
      typeAtEndOfBlock(typist, 3, 'x');
      const reordered = blockNodes(mover.editor.state.doc);
      expect(reordered[1]).toBe(other);
      expect(reordered[2]).toBe(stayed);
      expect(reordered[3]).toBe(moving);
      expect(blockTexts(typist.editor.state.doc)).toEqual(['Title', 'Same.', 'Other.', 'Same.x']);
    });

    expectSavedAndShown(blockTexts, [typist, mover], ['x'], ['Title', 'Other.', 'Same.', 'Same.x']);
    type(typist, 'y');
    expectSavedAndShown(
      blockTexts,
      [typist, mover],
      ['x', 'y'],
      ['Title', 'Other.', 'Same.', 'Same.xy'],
    );
  });

  test('swapping two identical paragraphs and adding a third in one change keeps each letter the other writer typed into them once, in the first two', () => {
    const [mover, typist] = writersOn('# Title\n\nSame.\n\nSame.\n\nOther.\n');
    beforeEitherHearsTheOther(() => {
      rearrangeBlocks(mover, [0, 2, 1, 'Same.', 3]);
      typeAtEndOfBlock(typist, 1, 'x');
      typeAtEndOfBlock(typist, 2, 'y');
      expect(blockTexts(mover.editor.state.doc)).toEqual([
        'Title',
        'Same.',
        'Same.',
        'Same.',
        'Other.',
      ]);
      expect(blockTexts(typist.editor.state.doc)).toEqual(['Title', 'Same.x', 'Same.y', 'Other.']);
    });

    expectSavedAndShown(
      blockTexts,
      [typist, mover],
      ['x', 'y'],
      ['Title', 'Same.x', 'Same.y', 'Same.', 'Other.'],
    );
  });

  test('dragging two bullets above the last and adding an identical bullet in one change keeps the mark the other writer added once, in the sixth position', () => {
    const [mover, typist] = writersOn('# Title\n\n- red\n- blue\n- red\n- blue\n- blue\n- end\n');
    beforeEitherHearsTheOther(() => {
      rearrangeListItems(mover, [2, 3, 4, 0, 1, 'blue', 5]);
      typeAtEndOfListItem(typist, 4, '!');
      expect(listItemTexts(mover.editor.state.doc)).toEqual([
        'red',
        'blue',
        'blue',
        'red',
        'blue',
        'blue',
        'end',
      ]);
    });

    expectSavedAndShown(
      listItemTexts,
      [typist, mover],
      ['!'],
      ['red', 'blue', 'blue', 'red', 'blue', 'blue!', 'end'],
    );
  });

  test('removing the first bullet and dragging a blue one down in one change keeps both marks the other writer added once, in the second and fourth positions', () => {
    const [mover, typist] = writersOn('# Title\n\n- red\n- blue\n- red\n- blue\n- blue\n- end\n');
    beforeEitherHearsTheOther(() => {
      rearrangeListItems(mover, [2, 3, 4, 1, 5]);
      typeAtEndOfListItem(typist, 4, '!');
      typeAtEndOfListItem(typist, 1, '?');
      expect(listItemTexts(mover.editor.state.doc)).toEqual(['red', 'blue', 'blue', 'blue', 'end']);
    });

    expectSavedAndShown(
      listItemTexts,
      [typist, mover],
      ['!', '?'],
      ['red', 'blue?', 'blue', 'blue!', 'end'],
    );
  });

  test('removing the first bullet, adding a blue one and dragging another blue one down in one change keeps both marks the other writer added once, in the second and fifth positions', () => {
    const [mover, typist] = writersOn('# Title\n\n- red\n- blue\n- red\n- blue\n- blue\n- end\n');
    beforeEitherHearsTheOther(() => {
      rearrangeListItems(mover, [2, 3, 4, 'blue', 1, 5]);
      typeAtEndOfListItem(typist, 4, '!');
      typeAtEndOfListItem(typist, 1, '?');
      expect(listItemTexts(mover.editor.state.doc)).toEqual([
        'red',
        'blue',
        'blue',
        'blue',
        'blue',
        'end',
      ]);
    });

    expectSavedAndShown(
      listItemTexts,
      [typist, mover],
      ['!', '?'],
      ['red', 'blue?', 'blue', 'blue', 'blue!', 'end'],
    );
  });
});

function placeCaret(writer: Writer, blockIndex: number, offset: number): void {
  const { editor } = writer;
  const at = blockStart(editor.state.doc, blockIndex) + 1 + offset;
  editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)));
}

function typeAtStartOfBlock(writer: Writer, blockIndex: number, text: string): void {
  placeCaret(writer, blockIndex, 0);
  type(writer, text);
}

function caretOf(writer: Writer): { block: number; offset: number; text: string } {
  const { $head } = writer.editor.state.selection;
  return { block: $head.index(0), offset: $head.parentOffset, text: $head.parent.textContent };
}

function selectedTextOf(writer: Writer): string {
  const { from, to } = writer.editor.state.selection;
  return writer.editor.state.doc.textBetween(from, to);
}

function selectImageInFirstBlock(writer: Writer): void {
  const { editor } = writer;
  let image = -1;
  editor.state.doc.child(0).forEach((node, offset) => {
    if (node.type.name === 'image') image = 1 + offset;
  });
  editor.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, image)));
  expect((editor.state.selection as NodeSelection).node.type.name).toBe('image');
}

function textRangeInFirstBlock(writer: Writer, text: string): { from: number; to: number } {
  let range = { from: -1, to: -1 };
  writer.editor.state.doc.child(0).forEach((node, offset) => {
    if (node.isText && node.text === text)
      range = { from: 1 + offset, to: 1 + offset + text.length };
  });
  expect(range.from).toBeGreaterThan(0);
  return range;
}

function deliveredAsOneUpdate(from: Writer, to: Writer, edits: () => void): void {
  const updates: Uint8Array[] = [];
  const hold = (update: Uint8Array, origin: unknown) => {
    if (origin !== REMOTE) updates.push(update);
  };
  undelivered = [];
  from.doc.on('update', hold);
  edits();
  from.doc.off('update', hold);
  undelivered = null;
  Y.applyUpdate(to.doc, Y.mergeUpdates(updates), REMOTE);
}

describe('a moved paragraph in the shared document', () => {
  function receiveMove() {
    const [writer, peer] = writersOn('Alpha.\n\nBravo.\n\nCharlie.\n');
    const fragment = writer.doc.getXmlFragment('default');
    const initial = fragment.get(1);
    if (!(initial instanceof Y.XmlElement)) throw new Error('Expected an original paragraph');
    const attrs = initial.getAttributes();
    moveBlockToTheEnd(peer, 1);
    const moved = fragment.get(2);
    if (!(moved instanceof Y.XmlElement)) throw new Error('Expected a moved paragraph');
    return { writer, peer, fragment, moved, attrs };
  }

  test('a reordered paragraph has the same attributes and JSON as directly written text', () => {
    const { writer, moved, attrs } = receiveMove();
    const [control] = writersOn('Alpha.\n\nCharlie.\n\nBravo.\n');
    expect(moved.getAttributes()).toEqual(attrs);
    expect(freshReaderDoc(writer).toJSON()).toEqual(freshReaderDoc(control).toJSON());
  });

  test('inserting siblings around a moved paragraph keeps its shared element', () => {
    const { writer, fragment, moved } = receiveMove();
    const markdown = 'Alpha.\n\nCharlie.\n\nBefore.\n\nBravo.\n\nAfter.\n';
    const next = schema.nodeFromJSON(mdManager.parse(markdown));
    updateYFragment(writer.doc, fragment, next, { mapping: new Map(), isOMark: new Map() });
    expect(freshReaderDoc(writer).eq(next)).toBe(true);
    expect(fragment.get(3)).toBe(moved);
  });

  test('editing the reordered text preserves its content attributes on both clients', () => {
    const { writer, peer, attrs } = receiveMove();
    typeAtEndOfBlock(writer, 2, '!');
    expectSavedAndShown(blockTexts, [writer, peer], ['!'], ['Alpha.', 'Charlie.', 'Bravo.!']);
    for (const client of [writer, peer]) {
      const updated = client.doc.getXmlFragment('default').get(2);
      if (!(updated instanceof Y.XmlElement)) throw new Error('Expected an edited paragraph');
      expect(updated.getAttributes()).toEqual(attrs);
    }
  });
});

describe('a writer’s caret while another writer edits the page', () => {
  function expectGapBeforeFirst(writer: Writer, original: unknown, text: string): void {
    expect(original).toBeInstanceOf(Y.XmlElement);
    expect(writer.doc.getXmlFragment('default').toArray()).not.toContain(original);
    const { selection } = writer.editor.state;
    expect(selection).toBeInstanceOf(TextSelection);
    expect(selection.empty).toBe(true);
    expect(caretOf(writer)).toEqual({ block: 0, offset: 0, text });
  }

  test('after typing offline and moving left, a lost caret returns to the gap', () => {
    const [writer, peer] = writersOn('a\n\nb\n');
    const original = writer.doc.getXmlFragment('default').get(0);
    beforeEitherHearsTheOther(() => {
      typeAtEndOfBlock(writer, 0, 'K');
      placeCaret(writer, 0, 'a'.length);
      expect(caretOf(writer)).toEqual({ block: 0, offset: 1, text: 'aK' });
      moveBlockToTheEnd(peer, 0);
      expect(blockTexts(peer.editor.state.doc)).toEqual(['b', 'a']);
    });

    const rejoined = writer.editor.state.doc.child(1).textContent;
    expect(['a', 'aK']).toContain(rejoined);
    expectGapBeforeFirst(writer, original, 'b');
    type(writer, 'Z');
    expectSavedAndShown(blockTexts, [writer, peer], ['Z'], ['Zb', rejoined]);
  });

  test('a peer appending and moving the first paragraph leaves the caret at the gap', () => {
    const [writer, peer] = writersOn('abc\n\ndef\n');
    placeCaret(writer, 0, 'ab'.length);
    const original = writer.doc.getXmlFragment('default').get(0);
    deliveredAsOneUpdate(peer, writer, () => {
      typeAtEndOfBlock(peer, 0, 'x');
      moveBlockToTheEnd(peer, 0);
      expect(caretOf(writer)).toEqual({ block: 0, offset: 2, text: 'abc' });
    });

    expect(blockTexts(writer.editor.state.doc)).toEqual(['def', 'abcx']);
    expectGapBeforeFirst(writer, original, 'def');
    type(writer, 'Z');
    expectSavedAndShown(blockTexts, [writer, peer], ['Z'], ['Zdef', 'abcx']);
  });

  test('a peer shortening and moving the first paragraph leaves the caret at the gap', () => {
    const [writer, peer] = writersOn('aa\n\nccc\n\nbb\n');
    placeCaret(writer, 0, 0);
    const original = writer.doc.getXmlFragment('default').get(0);
    deliveredAsOneUpdate(peer, writer, () => {
      const { editor } = peer;
      const end = blockStart(editor.state.doc, 1) - 1;
      editor.dispatch(editor.state.tr.delete(end - 1, end));
      moveBlockToTheEnd(peer, 0);
      expect(caretOf(writer)).toEqual({ block: 0, offset: 0, text: 'aa' });
    });

    expect(blockTexts(writer.editor.state.doc)).toEqual(['ccc', 'bb', 'a']);
    expectGapBeforeFirst(writer, original, 'ccc');
    type(writer, 'Z');
    expectSavedAndShown(blockTexts, [writer, peer], ['Z'], ['Zccc', 'bb', 'a']);
  });

  test.each([
    {
      name: 'typing offline in a paragraph moved below a sibling resumes at the gap',
      first: 'a',
      siblings: ['b'],
    },
    {
      name: 'typing offline in a paragraph moved past two siblings resumes at the gap',
      first: 'North',
      siblings: ['Hill', 'Water'],
    },
  ] as const)('$name', ({ first, siblings }) => {
    const initial = [first, ...siblings];
    const [writer, peer] = writersOn(initial.join('\n\n'));
    const original = writer.doc.getXmlFragment('default').get(0);
    beforeEitherHearsTheOther(() => {
      typeAtEndOfBlock(writer, 0, 'K');
      expect(blockTexts(writer.editor.state.doc)).toEqual([`${first}K`, ...siblings]);
      expect(blockTexts(peer.editor.state.doc)).toEqual(initial);
      moveBlockToTheEnd(peer, 0);
      expect(blockTexts(peer.editor.state.doc)).toEqual([...siblings, first]);
    });

    const rejoined = writer.editor.state.doc.child(siblings.length).textContent;
    expect([first, `${first}K`]).toContain(rejoined);
    expectGapBeforeFirst(writer, original, siblings[0]);
    type(writer, 'Z');
    expectSavedAndShown(
      blockTexts,
      [writer, peer],
      ['Z'],
      [`Z${siblings[0]}`, ...siblings.slice(1), rejoined],
    );
  });

  test.each(['together', 'separately'])(
    'an independent copy and deletion delivered %s never extend the selection over the surviving paragraph',
    (delivery) => {
      const [writer, other] = writersOn('p\n\na\n');
      const { editor } = writer;
      const { doc } = editor.state;
      editor.dispatch(
        editor.state.tr.setSelection(
          TextSelection.create(doc, doc.child(0).nodeSize - 1, doc.content.size - 1),
        ),
      );
      const received: string[][] = [];
      writer.doc.getXmlFragment('default').observeDeep(() => {
        received.push(freshReader(writer));
      });

      const edit = () => {
        rearrangeBlocks(other, ['a', 0, 1]);
        expect(blockTexts(other.editor.state.doc)).toEqual(['a', 'p', 'a']);
        deleteBlock(other, 2);
      };
      if (delivery === 'together') deliveredAsOneUpdate(other, writer, edit);
      else edit();

      expect(received).toEqual(
        delivery === 'together'
          ? [['a', 'p']]
          : [
              ['a', 'p', 'a'],
              ['a', 'p'],
            ],
      );
      expect(editor.state.selection.empty).toBe(true);
      type(writer, 'K');
      expectSavedAndShown(blockTexts, [writer, other], ['K'], ['a', 'pK']);
    },
  );

  test('text added to the end of the first of two identical paragraphs leaves the other writer’s caret where it was in the first', () => {
    const [writer, other] = writersOn('Same.\n\nSame.\n');
    placeCaret(writer, 0, 3);

    typeAtEndOfBlock(other, 0, '!');

    expect(blockTexts(writer.editor.state.doc)).toEqual(['Same.!', 'Same.']);
    expect(caretOf(writer)).toEqual({ block: 0, offset: 3, text: 'Same.!' });
  });

  test('the first letter of the page deleted by the other writer leaves the caret that followed it at the start of the first paragraph', () => {
    const [writer, other] = writersOn('Hello\n\nWorld\n\nLast\n');
    placeCaret(writer, 0, 1);

    other.editor.dispatch(other.editor.state.tr.delete(1, 2));

    expect(blockTexts(writer.editor.state.doc)).toEqual(['ello', 'World', 'Last']);
    expect(caretOf(writer)).toEqual({ block: 0, offset: 0, text: 'ello' });
  });

  test('a first heading the other writer clears leaves the caret that was at its end in the heading', () => {
    const [writer, other] = writersOn('## Title\n\nWorld\n\nLast\n');
    placeCaret(writer, 0, 'Title'.length);

    other.editor.dispatch(other.editor.state.tr.delete(1, 1 + 'Title'.length));

    expect(blockTexts(writer.editor.state.doc)).toEqual(['', 'World', 'Last']);
    expect(caretOf(writer)).toEqual({ block: 0, offset: 0, text: '' });
  });

  test('letters selected after the first letter of the page stay selected when the other writer deletes that letter', () => {
    const [writer, other] = writersOn('Hello\n\nWorld\n\nLast\n');
    writer.editor.dispatch(
      writer.editor.state.tr.setSelection(TextSelection.create(writer.editor.state.doc, 2, 5)),
    );
    expect(selectedTextOf(writer)).toBe('ell');

    other.editor.dispatch(other.editor.state.tr.delete(1, 2));

    expect(blockTexts(writer.editor.state.doc)).toEqual(['ello', 'World', 'Last']);
    expect(selectedTextOf(writer)).toBe('ell');
  });

  test('text added to the first of two identical paragraphs in the same update as a new paragraph leaves the other writer’s caret in the first', () => {
    const [writer, other] = writersOn('Same.\n\nSame.\n');
    placeCaret(writer, 0, 3);

    deliveredAsOneUpdate(other, writer, () => {
      typeAtEndOfBlock(other, 0, '!');
      pressEnterAtEndOfPage(other);
    });

    expect(blockTexts(writer.editor.state.doc)).toEqual(['Same.!', 'Same.', '']);
    expect(caretOf(writer)).toEqual({ block: 0, offset: 3, text: 'Same.!' });
  });

  test('text added to the start of a level-two heading keeps the other writer’s caret after the text it followed', () => {
    const [writer, other] = writersOn('## Hello world\n');
    placeCaret(writer, 0, 'Hello world'.length);

    typeAtStartOfBlock(other, 0, 'A ');

    expect(blockTexts(writer.editor.state.doc)).toEqual(['A Hello world']);
    expect(caretOf(writer)).toEqual({
      block: 0,
      offset: 'A Hello world'.length,
      text: 'A Hello world',
    });
  });

  test('deleting the caret’s paragraph keeps the next letter by the gap even if an identical paragraph survives further down', () => {
    const [writer, other] = writersOn('North.\n\nSame.\n\nBravo.\n\nSame.\n\nSouth.\n');
    placeCaret(writer, 1, 2);

    deleteBlock(other, 1);
    type(writer, 'K');

    expect(freshReader(other)).toEqual(['North.', 'KBravo.', 'Same.', 'South.']);
  });

  test('a paragraph the other writer adds after an undo, made once that writer had shortened the page, leaves the caret where the undo put it', () => {
    const [writer, other] = writersOn('First paragraph.\n\nSecond paragraph.\n', {
      withUndo: true,
    });
    pressEnterAtEndOfBlock(writer, 1);
    expect(blockTexts(writer.editor.state.doc)).toEqual([
      'First paragraph.',
      'Second paragraph.',
      '',
    ]);

    const { editor } = other;
    editor.dispatch(editor.state.tr.delete(1, 1 + 'First paragraph.'.length));
    expect(blockTexts(writer.editor.state.doc)).toEqual(['', 'Second paragraph.', '']);

    expect(undo(writer.editor.state)).toBe(true);
    expect(blockTexts(writer.editor.state.doc)).toEqual(['', 'Second paragraph.']);

    pressEnterAtEndOfBlock(other, 0);

    expect(blockTexts(writer.editor.state.doc)).toEqual(['', '', 'Second paragraph.']);
    expect(caretOf(writer)).toEqual({
      block: 2,
      offset: 'Second paragraph.'.length,
      text: 'Second paragraph.',
    });
    expect(freshReader(writer)).toEqual(['', '', 'Second paragraph.']);
  });

  test('after undo, moving the middle paragraph leaves the next key at its old gap', () => {
    const [writer, other] = writersOn('Alpha.\n\nBravo.\n\nCharlie.\n', { withUndo: true });
    placeCaret(writer, 1, 3);
    type(writer, 'X');
    expect(blockTexts(writer.editor.state.doc)).toEqual(['Alpha.', 'BraXvo.', 'Charlie.']);

    expect(undo(writer.editor.state)).toBe(true);
    expect(caretOf(writer)).toEqual({ block: 1, offset: 3, text: 'Bravo.' });

    moveBlockToTheEnd(other, 1);
    expect(blockTexts(writer.editor.state.doc)).toEqual(['Alpha.', 'Charlie.', 'Bravo.']);

    expect(caretOf(writer)).toEqual({ block: 1, offset: 0, text: 'Charlie.' });
    type(writer, 'K');

    expect(caretOf(writer)).toEqual({ block: 1, offset: 1, text: 'KCharlie.' });
    expectSavedAndShown(blockTexts, [writer, other], ['K'], ['Alpha.', 'KCharlie.', 'Bravo.']);
  });

  test('undoing a deletion across the end of a moved paragraph keeps the restored append outside a peer’s bold range', () => {
    const [one, two] = writersOn('zBb\n\nTop.\n', { withUndo: true });
    const [writer, peer] = one.doc.clientID < two.doc.clientID ? [one, two] : [two, one];
    moveBlockToTheEnd(writer, 0);
    expect(blockTexts(peer.editor.state.doc)).toEqual(['Top.', 'zBb']);
    const start = blockStart(writer.editor.state.doc, 1) + 1;
    const append = start + 'zBb'.length;
    const bold = schema.marks.strong;

    beforeEitherHearsTheOther(() => {
      typeAtEndOfBlock(writer, 1, 'Ad');
      const manager: Y.UndoManager = yUndoPluginKey.getState(writer.editor.state).undoManager;
      manager.stopCapturing();
      writer.editor.dispatch(writer.editor.state.tr.delete(start + 1, append + 1));
      expect(blockTexts(writer.editor.state.doc)).toEqual(['Top.', 'zd']);
      expect(undo(writer.editor.state)).toBe(true);
      expect(blockTexts(writer.editor.state.doc)).toEqual(['Top.', 'zBbAd']);

      peer.editor.dispatch(peer.editor.state.tr.addMark(append - 1, append, bold.create()));
      expect(peer.editor.state.doc.rangeHasMark(append - 1, append, bold)).toBe(true);
    });

    for (const side of [writer, peer]) {
      for (const doc of [side.editor.state.doc, freshReaderDoc(side)]) {
        expect(blockTexts(doc)).toEqual(['Top.', 'zBbAd']);
        expect(doc.textBetween(append, append + 1)).toBe('A');
        expect(doc.rangeHasMark(append, append + 1, bold)).toBe(false);
      }
    }
  });

  test('a backward selection in a reordered paragraph collapses at its gap without selecting a new copy', () => {
    const [writer, other] = writersOn('Alpha.\n\nBravo.\n\nCharlie.\n');
    const { editor } = writer;
    const start = blockStart(editor.state.doc, 1) + 1;
    editor.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, start + 3, start + 1)),
    );
    expect(selectedTextOf(writer)).toBe('ra');

    deliveredAsOneUpdate(other, writer, () => {
      rearrangeBlocks(other, ['Bravo.', 0, 1, 2]);
      moveBlockToTheEnd(other, 2);
      expect(blockTexts(editor.state.doc)).toEqual(['Alpha.', 'Bravo.', 'Charlie.']);
    });

    expect(blockTexts(editor.state.doc)).toEqual(['Bravo.', 'Alpha.', 'Charlie.', 'Bravo.']);
    expect(editor.state.selection.empty).toBe(true);
    expect(caretOf(writer)).toEqual({ block: 2, offset: 0, text: 'Charlie.' });
    type(writer, 'K');
    expectSavedAndShown(
      blockTexts,
      [writer, other],
      ['K'],
      ['Bravo.', 'Alpha.', 'KCharlie.', 'Bravo.'],
    );
  });

  describe.each(['split', 'merged', 'state vector'])('%s delivery', (delivery) => {
    function deliver(peer: Writer, writer: Writer, first: () => void, second: () => void) {
      if (delivery === 'split') {
        first();
        expect(blockTexts(writer.editor.state.doc)).toEqual(blockTexts(peer.editor.state.doc));
        second();
      } else if (delivery === 'merged') {
        deliveredAsOneUpdate(peer, writer, () => {
          first();
          second();
        });
      } else {
        const vector = Y.encodeStateVector(writer.doc);
        undelivered = [];
        first();
        second();
        undelivered = null;
        Y.applyUpdate(writer.doc, Y.encodeStateAsUpdate(peer.doc, vector), REMOTE);
      }
    }

    test.each(['forward', 'backward'])(
      'the next key preserves a new paragraph when all text in the %s selection disappears',
      (direction) => {
        const [writer, peer] = writersOn('a\n\nz\n');
        const { editor } = writer;
        const { doc } = editor.state;
        const z = blockStart(doc, 1) + 1;
        const [anchor, head] = direction === 'forward' ? ([1, z] as const) : ([z, 1] as const);
        editor.dispatch(editor.state.tr.setSelection(TextSelection.create(doc, anchor, head)));
        expect(selectedTextOf(writer)).toBe('a');
        deliver(
          peer,
          writer,
          () => {
            rearrangeBlocks(peer, [0, 'fresh', 1]);
            expect(blockTexts(peer.editor.state.doc)).toEqual(['a', 'fresh', 'z']);
          },
          () => deleteBlock(peer, 0),
        );

        expect(blockTexts(editor.state.doc)).toEqual(['fresh', 'z']);
        expect(editor.state.selection.empty).toBe(true);
        expect(caretOf(writer)).toEqual({ block: 1, offset: 0, text: 'z' });
        type(writer, 'Z');
        expectSavedAndShown(blockTexts, [writer, peer], ['Z'], ['fresh', 'Zz']);
      },
    );
  });

  test('deleting the start of a range preserves the selected text in the surviving paragraph', () => {
    const [writer, peer] = writersOn('a\n\nzebra\n');
    const { editor } = writer;
    const { doc } = editor.state;
    const end = blockStart(doc, 1) + 1 + 'ze'.length;
    editor.dispatch(editor.state.tr.setSelection(TextSelection.create(doc, 1, end)));
    expect(selectedTextOf(writer)).toBe('aze');
    deleteBlock(peer, 0);

    expect(selectedTextOf(writer)).toBe('ze');
    type(writer, 'Z');
    expectSavedAndShown(blockTexts, [writer, peer], ['Z'], ['Zbra']);
  });

  test('a local reselection includes the inserted paragraph even when the old start is deleted', () => {
    const [writer, peer] = writersOn('a\n\nz\n');
    const { editor } = writer;
    const selectToLastParagraph = () => {
      const { doc } = editor.state;
      const last = blockStart(doc, doc.childCount - 1) + 1;
      editor.dispatch(editor.state.tr.setSelection(TextSelection.create(doc, 1, last)));
    };
    selectToLastParagraph();
    rearrangeBlocks(peer, [0, 'fresh', 1]);
    expect(selectedTextOf(writer)).toBe('afresh');
    placeCaret(writer, 0, 0);
    selectToLastParagraph();
    deleteBlock(peer, 0);

    expect(selectedTextOf(writer)).toBe('fresh');
    type(writer, 'Z');
    expectSavedAndShown(blockTexts, [writer, peer], ['Z'], ['Zz']);
  });

  test.each([
    { name: 'caret', anchor: 2, head: 2 },
    { name: 'forward selection', anchor: 1, head: 2 },
    { name: 'backward selection', anchor: 2, head: 1 },
  ])('a second update during deletion keeps the $name at the recovered gap', ({ anchor, head }) => {
    const [writer, peer] = writersOn('a\n\nb\n\nc\n');
    const original = writer.doc.getXmlFragment('default').get(0);
    const { doc, tr } = writer.editor.state;
    writer.editor.dispatch(tr.setSelection(TextSelection.create(doc, anchor, head)));
    undelivered = [];
    deleteBlock(peer, 0);
    typeAtEndOfBlock(peer, 1, '!');
    const pending = undelivered;
    undelivered = null;
    expect(pending).toHaveLength(2);
    writer.doc.once('afterTransaction', () => {
      expectGapBeforeFirst(writer, original, 'b');
      pending[1]();
    });
    pending[0]();

    expect(blockTexts(writer.editor.state.doc)).toEqual(['b', 'c!']);
    expectGapBeforeFirst(writer, original, 'b');
    type(writer, 'Z');
    expectSavedAndShown(blockTexts, [writer, peer], ['Z'], ['Zb', 'c!']);
  });

  test('a selection from the beginning of a removed paragraph cannot consume the next paragraph', () => {
    const [writer, peer] = writersOn('a\n\nz\n');
    const { editor } = writer;
    const { doc } = editor.state;
    editor.dispatch(
      editor.state.tr.setSelection(TextSelection.create(doc, 1, blockStart(doc, 1) + 1)),
    );
    expect(selectedTextOf(writer)).toBe('a');

    deliveredAsOneUpdate(peer, writer, () => {
      deleteBlock(peer, 0);
      rearrangeBlocks(peer, [0, 'a']);
    });

    expect(blockTexts(editor.state.doc)).toEqual(['z', 'a']);
    type(writer, 'K');
    expectSavedAndShown(blockTexts, [writer, peer], ['K'], ['Kz', 'a']);
  });

  test('deleting the first paragraph keeps the next key at the start of its neighbour', () => {
    const [writer, peer] = writersOn('Alpha.\n\nBravo.\n\nCharlie.\n');
    placeCaret(writer, 0, 3);
    deleteBlock(peer, 0);
    expect(caretOf(writer)).toEqual({ block: 0, offset: 0, text: 'Bravo.' });
    type(writer, 'Z');
    expectSavedAndShown(blockTexts, [writer, peer], ['Z'], ['ZBravo.', 'Charlie.']);
  });

  test('an image selected in a paragraph the other writer deletes leaves the next key at the start of its neighbour', () => {
    const [writer, peer] = writersOn('Alpha ![pic](pic.png) end.\n\nBravo.\n\nCharlie.\n');
    const { editor } = writer;
    let image = -1;
    editor.state.doc.child(0).forEach((node, offset) => {
      if (node.type.name === 'image') image = blockStart(editor.state.doc, 0) + 1 + offset;
    });
    editor.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, image)));
    const selected = editor.state.selection;
    expect(selected).toBeInstanceOf(NodeSelection);
    expect((selected as NodeSelection).node.type.name).toBe('image');
    expect(selected.$from.parent.type.name).toBe('paragraph');
    deleteBlock(peer, 0);

    expect(blockTexts(editor.state.doc)).toEqual(['Bravo.', 'Charlie.']);
    expect(editor.state.selection).toBeInstanceOf(TextSelection);
    expect(editor.state.selection.empty).toBe(true);
    expect(caretOf(writer)).toEqual({ block: 0, offset: 0, text: 'Bravo.' });
    type(writer, 'Z');
    expectSavedAndShown(blockTexts, [writer, peer], ['Z'], ['ZBravo.', 'Charlie.']);
  });

  test.each([
    ['after', ' end.', 'Alpha Z'],
    ['before', 'Alpha ', 'Z end.'],
  ])(
    'an image stays selected when the other writer deletes the text %s it',
    (_side, deleted, typed) => {
      const [writer, peer] = writersOn('Alpha ![pic](pic.png) end.\n\nBravo.\n');
      selectImageInFirstBlock(writer);
      const text = textRangeInFirstBlock(peer, deleted);
      peer.editor.dispatch(peer.editor.state.tr.delete(text.from, text.to));

      const selected = writer.editor.state.selection;
      expect(selected).toBeInstanceOf(NodeSelection);
      expect((selected as NodeSelection).node.type.name).toBe('image');
      type(writer, 'Z');
      expectSavedAndShown(blockTexts, [writer, peer], ['Z'], [typed, 'Bravo.']);
    },
  );

  test('a selected image the other writer deletes leaves the next key where the image was', () => {
    const [writer, peer] = writersOn('Alpha ![pic](pic.png) end.\n\nBravo.\n');
    selectImageInFirstBlock(writer);
    selectImageInFirstBlock(peer);
    peer.editor.dispatch(peer.editor.state.tr.deleteSelection());

    expect(blockTexts(writer.editor.state.doc)).toEqual(['Alpha  end.', 'Bravo.']);
    expect(writer.editor.state.selection.empty).toBe(true);
    type(writer, 'Z');
    expectSavedAndShown(blockTexts, [writer, peer], ['Z'], ['Alpha Z end.', 'Bravo.']);
  });

  test('list items selected as a range the other writer deletes leave the next key beside the only divider', () => {
    const [writer, peer] = writersOn('- x\n- y\n\n---\n');
    const { editor } = writer;
    const blocks = (doc: PmNode) =>
      blockNodes(doc).map((node) => (node.isTextblock ? node.textContent : node.type.name));
    const [first, second] = listItemPositions(editor.state.doc) as [number, number];
    editor.dispatch(
      editor.state.tr.setSelection(
        NodeRangeSelection.create(editor.state.doc, first + 2, second + 2, 1),
      ),
    );
    expect(editor.state.selection).toBeInstanceOf(NodeRangeSelection);
    expect(editor.state.selection.ranges).toHaveLength(2);
    deleteBlock(peer, 0);

    expect(blocks(editor.state.doc)).toEqual(['thematicBreak']);
    expect(editor.state.selection.toJSON()).toEqual({ type: 'gapcursor', pos: 0 });
    type(writer, 'Z');
    expectSavedAndShown(blocks, [writer, peer], ['Z'], ['Z', 'thematicBreak']);
  });

  test('an equal paragraph already at the end cannot attract a deleted caret', () => {
    const [writer, peer] = writersOn('a\n\nz\n\na\n');
    const blocks = writer.doc.getXmlFragment('default');
    const original = blocks.get(0);
    const last = blocks.get(2);
    placeCaret(writer, 0, 'a'.length);
    deleteBlock(peer, 0);

    expect(blocks.get(1)).toBe(last);
    expectGapBeforeFirst(writer, original, 'z');
    type(writer, 'Z');
    expectSavedAndShown(blockTexts, [writer, peer], ['Z'], ['Zz', 'a']);
  });

  test.each([
    { side: 'before', markdown: 'a\n\n---\n', paragraph: 0, result: ['Z', 'thematicBreak'] },
    { side: 'after', markdown: '---\n\na\n', paragraph: 1, result: ['thematicBreak', 'Z'] },
  ])(
    'a lost text selection $side the only divider inserts on its original side',
    ({ markdown, paragraph, result }) => {
      const [writer, peer] = writersOn(markdown);
      const { editor } = writer;
      const blocks = (doc: PmNode) =>
        blockNodes(doc).map((node) => (node.isTextblock ? node.textContent : node.type.name));
      placeCaret(writer, paragraph, 1);
      expect(caretOf(writer).text).toBe('a');
      deleteBlock(peer, paragraph);

      expect(blocks(editor.state.doc)).toEqual(['thematicBreak']);
      expect(blocks(freshReaderDoc(writer))).toEqual(['thematicBreak']);
      expect(editor.state.selection.toJSON()).toEqual({ type: 'gapcursor', pos: paragraph });
      expect(editor.state.selection.empty).toBe(true);
      type(writer, 'Z');
      expectSavedAndShown(blocks, [writer, peer], ['Z'], result);
    },
  );

  test('moving an unchanged first paragraph leaves the caret at the gap', () => {
    const [writer, peer] = writersOn('Alpha.\n\nBravo.\n\nCharlie.\n');
    const original = writer.doc.getXmlFragment('default').get(0);
    placeCaret(writer, 0, 3);
    moveBlockToTheEnd(peer, 0);
    expectGapBeforeFirst(writer, original, 'Bravo.');
    type(writer, 'Z');
    expectSavedAndShown(blockTexts, [writer, peer], ['Z'], ['ZBravo.', 'Charlie.', 'Alpha.']);
  });

  test('a new paragraph identical to a deleted one does not take its caret on reconnect', () => {
    const [writer, other] = writersOn('Alpha.\n\nBravo.\n\nCharlie.\n');
    placeCaret(writer, 1, 3);

    deliveredAsOneUpdate(other, writer, () => {
      rearrangeBlocks(other, [0, 1, 2, 'Bravo.']);
      expect(blockTexts(other.editor.state.doc)).toEqual([
        'Alpha.',
        'Bravo.',
        'Charlie.',
        'Bravo.',
      ]);
      deleteBlock(other, 1);
      expect(blockTexts(writer.editor.state.doc)).toEqual(['Alpha.', 'Bravo.', 'Charlie.']);
    });

    expect(blockTexts(writer.editor.state.doc)).toEqual(['Alpha.', 'Charlie.', 'Bravo.']);
    type(writer, 'K');
    expectSavedAndShown(blockTexts, [writer, other], ['K'], ['Alpha.', 'KCharlie.', 'Bravo.']);
  });
});

describe('a position held on a letter while another writer edits the page', () => {
  function holdBeforeLetter(writer: Writer, pos: number): () => number | null {
    const sync = ySyncPluginKey.getState(writer.editor.state);
    const afterLetter = absolutePositionToRelativePosition(
      pos + 1,
      sync.type,
      sync.binding.mapping,
    );
    expect(afterLetter.item).not.toBeNull();
    const beforeLetter = new Y.RelativePosition(
      afterLetter.type,
      afterLetter.tname,
      afterLetter.item,
      0,
    );
    return () => {
      const current = ySyncPluginKey.getState(writer.editor.state);
      return relativePositionToAbsolutePosition(
        current.doc,
        current.type,
        beforeLetter,
        current.binding.mapping,
      );
    };
  }

  test('a position held before the first letter of the page still resolves there after the other writer types in the second paragraph', () => {
    const [writer, other] = writersOn('Hello world\n\nSecond paragraph.\n');
    const resolve = holdBeforeLetter(writer, 1);

    typeAtEndOfBlock(other, 1, '!');

    expect(blockTexts(writer.editor.state.doc)).toEqual(['Hello world', 'Second paragraph.!']);
    expect(resolve()).toBe(1);
  });

  test('a position held before the second letter of the page still resolves there after the other writer types in the second paragraph', () => {
    const [writer, other] = writersOn('Hello world\n\nSecond paragraph.\n');
    const resolve = holdBeforeLetter(writer, 2);

    typeAtEndOfBlock(other, 1, '!');

    expect(resolve()).toBe(2);
  });

  test('a position held on a letter of a paragraph the other writer deletes resolves to nothing while that change is applied', () => {
    const [writer, other] = writersOn('Hello world\n\nSecond paragraph.\n');
    const resolve = holdBeforeLetter(writer, 3);
    const resolvedDuringChange: Array<number | null> = [];
    writer.doc.getXmlFragment('default').observeDeep(() => {
      resolvedDuringChange.push(resolve());
    });

    deleteBlock(other, 0);

    expect(blockTexts(writer.editor.state.doc)).toEqual(['Second paragraph.']);
    expect(resolvedDuringChange).toEqual([null]);
  });
});
