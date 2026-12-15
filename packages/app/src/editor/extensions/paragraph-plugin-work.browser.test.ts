import { CommentThreadMark } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { expect, test, vi } from 'vitest';
import { DocumentCodeBlockFidelity } from './code-block';
import { SourceDirtyObserver } from './source-dirty-observer';

test('typing in a paragraph skips document scans while editing code still triggers them', ({
  onTestFinished,
}) => {
  const editor = new Editor({
    extensions: [
      StarterKit.configure({ codeBlock: false, trailingNode: false }),
      DocumentCodeBlockFidelity,
      CommentThreadMark,
      SourceDirtyObserver,
    ],
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Text' }] },
        { type: 'codeBlock', content: [{ type: 'text', text: 'const n = 1' }] },
      ],
    },
  });
  onTestFinished(() => editor.destroy());
  const { view } = editor;
  expect(view.state.doc.lastChild?.type.name).toBe('codeBlock');
  const tr = view.state.tr.insertText('New ', 1);
  const oldScans = vi.spyOn(tr.before, 'descendants');
  const newScans = vi.spyOn(tr.doc, 'descendants');
  view.dispatch(tr);
  expect(view.state.doc.firstChild?.textContent).toBe('New Text');
  expect(view.state.doc.lastChild?.textContent).toBe('const n = 1');
  expect.soft(oldScans).not.toHaveBeenCalled();
  expect.soft(newScans).not.toHaveBeenCalled();

  const codeEdit = view.state.tr.insertText('0', view.state.doc.content.size - 1);
  const codeScans = vi.spyOn(codeEdit.doc, 'descendants');
  view.dispatch(codeEdit);
  expect(view.state.doc.lastChild?.textContent).toBe('const n = 10');
  expect(codeScans).toHaveBeenCalled();
});
