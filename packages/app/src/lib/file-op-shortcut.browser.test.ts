import { isMacOS } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import {
  __resetContentTrashForTests,
  type FileOpDirection,
  finishBeforeUndo,
  recordFileOp,
  registerFileOpPerformer,
  setContentTrashRetentionDays,
  undoOrRedoFileOp,
} from './content-trash';
import { fileOpShortcutDirection } from './file-op-shortcut';

let fixture: HTMLDivElement;
let tree: HTMLDivElement;
let row: HTMLSpanElement;

function press(target: EventTarget, init: KeyboardEventInit = {}): FileOpDirection | null {
  const seen: (FileOpDirection | null)[] = [];
  const listener = (event: KeyboardEvent) => seen.push(fileOpShortcutDirection(event, tree));
  document.addEventListener('keydown', listener, true);
  target.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'z',
      ...(isMacOS() ? { metaKey: true } : { ctrlKey: true }),
      bubbles: true,
      composed: true,
      ...init,
    }),
  );
  document.removeEventListener('keydown', listener, true);
  expect(seen).toHaveLength(1);
  return seen[0] ?? null;
}

async function moveOneStepToRedo(): Promise<void> {
  registerFileOpPerformer({
    move: async (moves) => ({ moved: moves, failure: null }),
    trash: async () => ({ trashed: [], failure: null }),
  });
  recordFileOp({ kind: 'rename', label: 'b.md', moves: [{ from: 'b.md', to: 'c.md' }] });
  await undoOrRedoFileOp('undo');
}

beforeEach(() => {
  __resetContentTrashForTests();
  setContentTrashRetentionDays(30);
  tree = document.createElement('div');
  row = document.createElement('span');
  row.tabIndex = 0;
  row.textContent = 'trip';
  tree.append(row);
  fixture = document.createElement('div');
  fixture.append(tree);
  document.body.append(fixture);
  recordFileOp({
    kind: 'delete',
    label: 'trip/',
    place: {
      in: 'trash',
      entries: [{ id: 'a', item: { kind: 'folder', path: 'trip' }, label: 'trip/' }],
    },
  });
});

afterEach(() => {
  fixture.remove();
  __resetContentTrashForTests();
});

describe('where Cmd/Ctrl+Z undoes the last file operation', () => {
  test('in the file tree and outside any text field', () => {
    expect(press(row)).toBe('undo');
    expect(press(document.body)).toBe('undo');
  });

  test('never while typing, and only with the plain chord', () => {
    const input = document.createElement('input');
    fixture.append(input);
    expect(press(input)).toBe(null);
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    fixture.append(editor);
    expect(press(editor)).toBe(null);
    expect(press(document.body, { altKey: true })).toBe(null);
    expect(press(document.body, { key: 'x' })).toBe(null);
  });

  test('not inside the tree when the keystroke comes from a rename field in its shadow root', () => {
    const host = document.createElement('file-tree-host');
    tree.append(host);
    const rename = document.createElement('input');
    host.attachShadow({ mode: 'open' }).append(rename);
    expect(press(rename)).toBe(null);
  });

  test('outside the tree, an open Mermaid diagram keeps its own undo', () => {
    const diagram = document.createElement('main');
    diagram.setAttribute('data-mermaid-doc-editor', '');
    fixture.append(diagram);
    expect(press(document.body)).toBe(null);
    expect(press(row)).toBe('undo');
  });

  test('nothing to undo leaves the chord alone', () => {
    __resetContentTrashForTests();
    expect(press(document.body)).toBe(null);
  });

  test('the first operation counts while it is still saving, for undo only', () => {
    __resetContentTrashForTests();
    setContentTrashRetentionDays(30);
    const pending = Promise.withResolvers<void>();
    onTestFinished(() => pending.resolve());
    finishBeforeUndo(pending.promise);
    expect(press(document.body)).toBe('undo');
    expect(press(document.body, { shiftKey: true, key: 'Z' })).toBe(null);
  });
});

describe('where Shift+Cmd/Ctrl+Z, and Ctrl+Y off macOS, redo it', () => {
  test('nothing to redo leaves both chords alone', () => {
    expect(press(document.body, { shiftKey: true, key: 'Z' })).toBe(null);
    expect(press(document.body, { key: 'y' })).toBe(null);
  });

  test('an undone operation answers both redo chords, and the plain chord keeps undoing', async () => {
    await moveOneStepToRedo();
    expect(press(document.body, { shiftKey: true, key: 'Z' })).toBe('redo');
    expect(press(row, { key: 'y' })).toBe(isMacOS() ? null : 'redo');
    expect(press(document.body)).toBe('undo');
  });

  test('never while typing', async () => {
    await moveOneStepToRedo();
    const input = document.createElement('input');
    fixture.append(input);
    expect(press(input, { shiftKey: true, key: 'Z' })).toBe(null);
    expect(press(input, { key: 'y' })).toBe(null);
  });
});
