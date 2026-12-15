import { type Editor, getSchema } from '@tiptap/core';
import { EditorState as PMEditorState, TextSelection } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { describe, expect, test } from 'vitest';
import {
  autonomousFragmentEditAllowed,
  isLocalUserActivityOrigin,
  markAutonomousFragmentEdit,
} from './autonomous-fragment-edit.ts';
import { setEditorSourceMode } from './editor-mode-context.ts';
import { sharedExtensions } from './shared.ts';

function fakeEditor(): Editor {
  return {} as Editor;
}

describe('autonomousFragmentEditAllowed', () => {
  test('allows autonomous structural edits in WYSIWYG mode (default)', () => {
    expect(autonomousFragmentEditAllowed(fakeEditor())).toBe(true);
  });

  test('blocks autonomous structural edits when the editor is source-mode-hidden', () => {
    const editor = fakeEditor();
    setEditorSourceMode(editor, true);
    expect(autonomousFragmentEditAllowed(editor)).toBe(false);
  });

  test('re-allows when the editor flips back to WYSIWYG', () => {
    const editor = fakeEditor();
    setEditorSourceMode(editor, true);
    expect(autonomousFragmentEditAllowed(editor)).toBe(false);
    setEditorSourceMode(editor, false);
    expect(autonomousFragmentEditAllowed(editor)).toBe(true);
  });

  test('tracks each editor independently (per-instance signal)', () => {
    const hidden = fakeEditor();
    const visible = fakeEditor();
    setEditorSourceMode(hidden, true);
    expect(autonomousFragmentEditAllowed(hidden)).toBe(false);
    expect(autonomousFragmentEditAllowed(visible)).toBe(true);
  });
});

describe('isLocalUserActivityOrigin', () => {
  function editorState() {
    const schema = getSchema(sharedExtensions);
    return PMEditorState.create({
      doc: schema.node('doc', null, [schema.node('paragraph', null, [schema.text('body')])]),
    });
  }

  function selectionMove() {
    const state = editorState();
    return state.tr.setSelection(TextSelection.create(state.doc, 3));
  }

  test('a local caret move is user activity', () => {
    expect(isLocalUserActivityOrigin(selectionMove())).toBe(true);
  });

  test('local typing is user activity', () => {
    expect(isLocalUserActivityOrigin(editorState().tr.insertText('x', 1))).toBe(true);
  });

  test("a peer's edit applied through collaboration sync is not user activity", () => {
    const tr = editorState()
      .tr.insertText('x', 1)
      .setMeta(ySyncPluginKey, { isChangeOrigin: true, isUndoRedoOperation: false });
    expect(isLocalUserActivityOrigin(tr)).toBe(false);
  });

  test("the tab's own undo or redo is user activity", () => {
    const tr = editorState()
      .tr.insertText('x', 1)
      .setMeta(ySyncPluginKey, { isChangeOrigin: true, isUndoRedoOperation: true });
    expect(isLocalUserActivityOrigin(tr)).toBe(true);
  });

  test('a collaboration binding re-render is not user activity', () => {
    const tr = selectionMove().setMeta(ySyncPluginKey, { isChangeOrigin: true, binding: {} });
    expect(isLocalUserActivityOrigin(tr)).toBe(false);
  });

  test('a snapshot render is not user activity', () => {
    const tr = selectionMove().setMeta(ySyncPluginKey, { snapshot: null, prevSnapshot: null });
    expect(isLocalUserActivityOrigin(tr)).toBe(false);
  });

  test('an autonomous NodeView swap is not user activity', () => {
    expect(
      isLocalUserActivityOrigin(markAutonomousFragmentEdit(editorState().tr.insertText('x', 1))),
    ).toBe(false);
  });
});
