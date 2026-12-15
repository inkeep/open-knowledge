import type { HocuspocusProvider } from '@hocuspocus/provider';
import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor, getSchema, isMacOS } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { afterEach, assert, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { initializeBrainScope } from '@/lib/brain-scope';
import { sharedExtensions } from './extensions/shared';
import { buildPatternDConstructorOptions } from './TiptapEditor';

const clipboard = {
  attach: () => {},
  editorProps: {
    clipboardTextSerializer: () => '',
    clipboardSerializer: {},
    handlePaste: () => false,
    handleDrop: () => false,
    handleDOMEvents: { copy: () => false, cut: () => false },
  },
} as unknown as Parameters<typeof buildPatternDConstructorOptions>[0]['clipboard'];

const TABLE = '| a | b |\n| - | - |\n| 1 | 2 |\n';
const NESTED_TASKS = '- [ ] a\n  - [ ] b\n  - [ ] c\n- [ ] d\n';

const mdManager = new MarkdownManager({ extensions: coreExtensions });
const schema = getSchema(sharedExtensions);
const cleanups: Array<() => void> = [];

beforeEach(() => {
  initializeBrainScope({ brainPath: '/acme/roadmap' });
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  initializeBrainScope({ brainPath: null });
});

function mountedEditor(markdown: string): Editor {
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(schema, mdManager.parse(markdown), ydoc.getXmlFragment('default'));
  const awareness = new Awareness(ydoc);
  const provider = {
    document: ydoc,
    configuration: { name: `key-after-click-${crypto.randomUUID()}` },
    awareness,
  } as unknown as HocuspocusProvider;
  const editor = new Editor(buildPatternDConstructorOptions({ provider, clipboard, ctorStart: 0 }));
  const host = window.document.createElement('div');
  window.document.body.append(host);
  editor.mount(host);
  cleanups.push(() => {
    editor.destroy();
    host.remove();
    awareness.destroy();
    ydoc.destroy();
  });
  return editor;
}

function endOfTextblock(doc: PmNode, text: string): number {
  const ends: number[] = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock && node.textContent === text) ends.push(pos + 1 + node.content.size);
    return !node.isTextblock;
  });
  if (ends.length !== 1)
    throw new Error(`expected one textblock reading "${text}", found ${ends.length}`);
  return ends[0] as number;
}

function placeDomCaretAtEndOf(editor: Editor, text: string): void {
  const { node, offset } = editor.view.domAtPos(endOfTextblock(editor.state.doc, text));
  window.document.getSelection()?.collapse(node, offset);
}

function cellHolding(editor: Editor, text: string): HTMLTableCellElement {
  const cells = Array.from(editor.view.dom.querySelectorAll('td'));
  const matches = cells.filter((cell) => cell.textContent === text);
  if (matches.length !== 1)
    throw new Error(`expected one cell reading "${text}", found ${matches.length}`);
  return matches[0] as HTMLTableCellElement;
}

function domCaretBlockText(): string | null {
  const anchor = window.document.getSelection()?.anchorNode ?? null;
  const element = anchor instanceof Element ? anchor : (anchor?.parentElement ?? null);
  return element?.closest('td, th, p')?.textContent ?? null;
}

function press(editor: Editor, key: string): void {
  editor.view.dom.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
  );
}

function pressLineEnd(editor: Editor): void {
  editor.view.dom.dispatchEvent(
    new KeyboardEvent(
      'keydown',
      isMacOS()
        ? { key: 'ArrowRight', metaKey: true, bubbles: true, cancelable: true }
        : { key: 'End', bubbles: true, cancelable: true },
    ),
  );
}

function textblocks(doc: PmNode): string[] {
  const texts: string[] = [];
  doc.descendants((node) => {
    if (node.isTextblock) texts.push(node.textContent);
    return !node.isTextblock;
  });
  return texts;
}

test('a click in an unfocused editor moves the caret to the clicked cell before the next key', async () => {
  const editor = mountedEditor(TABLE);
  editor.commands.setTextSelection(endOfTextblock(editor.state.doc, '2'));
  expect(editor.view.hasFocus()).toBe(false);

  await userEvent.click(cellHolding(editor, '1'));

  expect(editor.view.hasFocus()).toBe(true);
  expect(window.document.getSelection()?.isCollapsed).toBe(true);
  expect(domCaretBlockText()).toBe('1');
  pressLineEnd(editor);
  press(editor, 'Tab');
  expect(editor.state.selection.$from.parent.textContent).toBe('2');
  expect(textblocks(editor.state.doc)).toEqual(['a', 'b', '1', '2']);
});

test('End then Tab acts in the cell holding the caret while the editor still holds the last cell', () => {
  const editor = mountedEditor(TABLE);
  editor.view.dom.focus();
  editor.commands.setTextSelection(endOfTextblock(editor.state.doc, '2'));
  placeDomCaretAtEndOf(editor, '1');

  pressLineEnd(editor);
  press(editor, 'Tab');

  expect(editor.state.selection.$from.parent.textContent).toBe('2');
  expect(textblocks(editor.state.doc)).toEqual(['a', 'b', '1', '2']);
});

test('End then Delete merges at the item holding the caret while the editor still holds the last item', () => {
  const editor = mountedEditor(NESTED_TASKS);
  editor.view.dom.focus();
  editor.commands.setTextSelection(endOfTextblock(editor.state.doc, 'd'));
  placeDomCaretAtEndOf(editor, 'c');

  pressLineEnd(editor);
  press(editor, 'Delete');

  expect(textblocks(editor.state.doc)).toEqual(['a', 'b', 'cd']);
});

function scrollableEditor(markdown: string) {
  const editor = mountedEditor(markdown);
  const { view } = editor;
  const host = view.dom.parentElement;
  assert(host);
  host.dataset.testid = 'editor-scroll-container';
  host.style.cssText =
    'position:fixed;inset:20px auto auto 20px;width:360px;height:180px;padding:12px;overflow:auto;line-height:24px';
  view.focus();
  return { editor, view, host };
}

test('typing skips exact caret measurement in a fully visible paragraph but scrolls to a distant one', () => {
  const { editor, view, host } = scrollableEditor(
    ['First', ...Array.from({ length: 20 }, (_, i) => `Line ${i}`), 'Last'].join('\n\n'),
  );
  editor.commands.setTextSelection(endOfTextblock(view.state.doc, 'First'));
  const measure = vi.spyOn(view, 'coordsAtPos');
  view.dispatch(view.state.tr.insertText('!').scrollIntoView());
  expect(domCaretBlockText()).toBe('First!');
  expect(host.scrollTop).toBe(0);
  expect(measure).not.toHaveBeenCalled();

  editor.commands.setTextSelection(endOfTextblock(view.state.doc, 'Last'));
  host.scrollTop = 0;
  measure.mockClear();
  view.dispatch(view.state.tr.insertText('!').scrollIntoView());
  expect(domCaretBlockText()).toBe('Last!');
  expect(host.scrollTop).toBeGreaterThan(0);
  expect(measure).toHaveBeenCalled();
  const caret = view.coordsAtPos(view.state.selection.head);
  expect(caret.bottom).toBeLessThanOrEqual(host.getBoundingClientRect().bottom + 1);
});

test('typing after scrolling down brings the first paragraph back into view', () => {
  const { editor, view, host } = scrollableEditor(
    ['First', ...Array.from({ length: 20 }, (_, i) => `Line ${i}`)].join('\n\n'),
  );
  editor.commands.setTextSelection(endOfTextblock(view.state.doc, 'First'));
  host.scrollTop = host.scrollHeight;
  const top = host.getBoundingClientRect().top;
  expect(view.coordsAtPos(view.state.selection.head).top).toBeLessThan(top);
  view.dispatch(view.state.tr.insertText('!').scrollIntoView());
  expect(view.coordsAtPos(view.state.selection.head).top).toBeGreaterThanOrEqual(top);
});

test('typing reveals a caret clipped by the horizontally scrolled workspace', () => {
  const { editor, view, host } = scrollableEditor('First');
  const workspace = document.createElement('div');
  workspace.dataset.editorWorkspace = '';
  workspace.style.cssText =
    'position:fixed;left:120px;top:20px;width:140px;height:240px;overflow-x:auto';
  host.before(workspace);
  workspace.append(host);
  cleanups.push(() => workspace.remove());
  host.style.position = 'relative';
  host.style.width = '240px';
  view.focus();
  editor.commands.setTextSelection(endOfTextblock(view.state.doc, 'First'));
  workspace.scrollLeft = 110;
  const left = workspace.getBoundingClientRect().left;
  const caret = view.coordsAtPos(view.state.selection.head);
  expect(caret.left).toBeGreaterThan(host.getBoundingClientRect().left);
  expect(caret.left).toBeLessThan(left);
  expect(view.props.handleScrollToSelection?.(view)).toBe(false);
  view.dispatch(view.state.tr.insertText('x').scrollIntoView());
  expect(view.coordsAtPos(view.state.selection.head).left).toBeGreaterThanOrEqual(left);
});

test('typing at the end of a wrapped paragraph scrolls the caret into the pane', () => {
  const paragraph = 'A long line of text. '.repeat(60).trim();
  const { editor, view, host } = scrollableEditor(paragraph);
  editor.commands.setTextSelection(endOfTextblock(view.state.doc, paragraph));
  host.scrollTop = 0;
  const bottom = host.getBoundingClientRect().bottom;
  expect(view.coordsAtPos(view.state.selection.head).bottom).toBeGreaterThan(bottom);
  view.dispatch(view.state.tr.insertText('!').scrollIntoView());
  expect(view.coordsAtPos(view.state.selection.head).bottom).toBeLessThanOrEqual(bottom + 1);
});
