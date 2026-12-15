import { getSchema } from '@tiptap/core';
import { splitBlock } from '@tiptap/pm/commands';
import type { Node as PmNode } from '@tiptap/pm/model';
import { splitListItem } from '@tiptap/pm/schema-list';
import { EditorState, Selection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { updateYFragment, ySyncPlugin, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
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

function writersOn(markdown: string): [Writer, Writer] {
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
      EditorState.create({ schema, plugins: [ySyncPlugin(doc.getXmlFragment('default'))] }),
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
