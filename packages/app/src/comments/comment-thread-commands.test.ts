import { findCommentThreadRange, MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { beforeAll, describe, expect, test } from 'vitest';

import { sharedExtensions } from '../editor/extensions/shared.ts';

const PROSE = 'Prose before the anchored phrase and after.';
const ANCHOR = 'anchored phrase';
const THREAD_ID = 'thread-c0ffee';

beforeAll(async () => {
  const { installDomGlobals } = await import('../editor/walk-currency-test-harness.ts');
  installDomGlobals();
});

function createEditor(): Editor {
  const mgr = new MarkdownManager({ extensions: sharedExtensions });
  return new Editor({
    element: document.createElement('div'),
    extensions: sharedExtensions,
    content: mgr.parse(PROSE),
  });
}

function selectAnchor(editor: Editor): void {
  const start = PROSE.indexOf(ANCHOR) + 1;
  const { view } = editor;
  view.dispatch(
    view.state.tr.setSelection(TextSelection.create(view.state.doc, start, start + ANCHOR.length)),
  );
}

function anchoredText(editor: Editor): string {
  const range = findCommentThreadRange(editor.state.doc, THREAD_ID);
  return range ? editor.state.doc.textBetween(range.from, range.to) : '';
}

async function withEditor(fn: (editor: Editor) => void): Promise<void> {
  const editor = createEditor();
  try {
    fn(editor);
  } finally {
    editor.destroy();
  }
}

describe('the app editor exposes the thread mark as a Tiptap command', () => {
  test('the shared app schema registers the thread mark alongside the core one', async () => {
    await withEditor((editor) => {
      expect(editor.schema.marks.commentThread).toBeDefined();
      expect(editor.schema.marks.comment).toBeDefined();
    });
  });

  test('setCommentThread anchors the current selection', async () => {
    await withEditor((editor) => {
      selectAnchor(editor);
      expect(editor.commands.setCommentThread(THREAD_ID)).toBe(true);
      expect(anchoredText(editor)).toBe(ANCHOR);
    });
  });

  test('setCommentThread refuses a collapsed selection', async () => {
    await withEditor((editor) => {
      const { view } = editor;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3, 3)));
      expect(editor.commands.setCommentThread(THREAD_ID)).toBe(false);
      expect(findCommentThreadRange(editor.state.doc, THREAD_ID)).toBeNull();
    });
  });

  test('unsetCommentThread removes the anchor and keeps the words', async () => {
    await withEditor((editor) => {
      selectAnchor(editor);
      editor.commands.setCommentThread(THREAD_ID);
      expect(editor.commands.unsetCommentThread(THREAD_ID)).toBe(true);
      expect(findCommentThreadRange(editor.state.doc, THREAD_ID)).toBeNull();
      expect(editor.state.doc.textContent).toBe(PROSE);
    });
  });

  test('unsetCommentThread reports no change for an absent thread', async () => {
    await withEditor((editor) => {
      expect(editor.commands.unsetCommentThread(THREAD_ID)).toBe(false);
    });
  });
});
