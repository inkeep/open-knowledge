import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { installDomGlobals } from '../walk-currency-test-harness';
import { InternalLink } from './internal-link';

let restoreDomGlobals: (() => void) | null = null;
const liveEditors = new Set<Editor>();

beforeAll(() => {
  restoreDomGlobals = installDomGlobals();
});

afterAll(() => {
  restoreDomGlobals?.();
  restoreDomGlobals = null;
});

afterEach(() => {
  for (const editor of liveEditors) editor.destroy();
  liveEditors.clear();
});

function mount(content: string): Editor {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    content,
    extensions: [
      StarterKit.configure({ link: false }),
      InternalLink.configure({ documentPath: 'notes/source.md' }),
    ],
  });
  liveEditors.add(editor);
  return editor;
}

function linkRange(editor: Editor): { from: number; to: number } {
  let range: { from: number; to: number } | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (range !== null || !node.marks.some((mark) => mark.type.name === 'link')) return;
    range = { from: pos, to: pos + node.nodeSize };
  });
  if (range === null) throw new Error('setup: link mark was not parsed');
  return range;
}

function press(editor: Editor, key: 'Backspace' | 'Delete'): unknown {
  const event = new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true });
  return editor.view.someProp('handleKeyDown', (handler) => handler(editor.view, event));
}

describe('rich-text internal link deletion', () => {
  test('Backspace at the end removes the whole file reference', () => {
    const editor = mount('<p>Before <a href="../target.md">Target</a> after</p>');
    const range = linkRange(editor);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, range.to)),
    );

    expect(press(editor, 'Backspace')).toBe(true);
    expect(editor.getText()).toBe('Before  after');
  });

  test('Delete at the start removes the whole file reference', () => {
    const editor = mount('<p>Before <a href="../target.md">Target</a> after</p>');
    const range = linkRange(editor);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, range.from)),
    );

    expect(press(editor, 'Delete')).toBe(true);
    expect(editor.getText()).toBe('Before  after');
  });

  test('Backspace removes a formatted file label as one reference', () => {
    const editor = mount(
      '<p>Before <a href="../target.md"><strong>Target</strong> doc</a> after</p>',
    );
    let end = 0;
    editor.state.doc.descendants((node, pos) => {
      if (node.marks.some((mark) => mark.type.name === 'link')) end = pos + node.nodeSize;
    });
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, end)));

    press(editor, 'Backspace');

    expect(editor.getText()).toBe('Before  after');
  });

  test('external link labels retain normal text editing', () => {
    const editor = mount('<p>Before <a href="https://example.com">Target</a> after</p>');
    const range = linkRange(editor);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, range.to)),
    );

    expect(press(editor, 'Backspace')).not.toBe(true);

    expect(editor.getText()).toBe('Before Target after');
  });
});

describe('the accessible name of a link', () => {
  test('shows a bidi control in the target as a visible escape, keeping the target itself exact', () => {
    const target = 'drop\u202Efdp.exe';
    const editor = mount(`<p><a href="${target}">file</a></p>`);
    const link = editor.view.dom.querySelector('[data-link]');

    expect(link?.getAttribute('aria-label')).toBe('Link: drop\\u202efdp.exe');
    expect(link?.getAttribute('href')).toBe(target);
  });
});
