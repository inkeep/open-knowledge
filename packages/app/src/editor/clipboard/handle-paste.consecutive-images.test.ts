import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { Editor, type JSONContent } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import { AllSelection } from '@tiptap/pm/state';
import { afterEach, describe, expect, test } from 'vitest';
import { OK_INTERNAL_CLIPBOARD_MIME } from './comment-scrub';
import { createHandlePaste } from './handle-paste';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

const editors: Editor[] = [];

afterEach(() => {
  while (editors.length > 0) editors.pop()?.destroy();
});

function emptyNote(): Editor {
  const editor = new Editor({
    content: mdManager.parse('') as JSONContent,
    extensions: [...sharedExtensions],
  });
  editors.push(editor);
  return editor;
}

interface ClipboardImage {
  readonly types: readonly string[];
  readonly data: Readonly<Record<string, string>>;
}

const clipboardRoutes: Record<string, (src: string) => ClipboardImage> = {
  'markdown text (branch E)': (src) => ({
    types: ['text/plain'],
    data: { 'text/plain': `![shot](${src})` },
  }),
  'markdown text with html (branch B)': (src) => ({
    types: ['text/plain', 'text/html'],
    data: { 'text/plain': `![shot](${src})`, 'text/html': `<img src="${src}" alt="shot">` },
  }),
  'html image (branch D)': (src) => ({
    types: ['text/html'],
    data: { 'text/html': `<img src="${src}" alt="shot">` },
  }),
  'internal clipboard markdown (internal branch)': (src) => ({
    types: [OK_INTERNAL_CLIPBOARD_MIME, 'text/plain'],
    data: { [OK_INTERNAL_CLIPBOARD_MIME]: `![shot](${src})`, 'text/plain': 'plain text only' },
  }),
};

function pasteImage(editor: Editor, clipboard: ClipboardImage): boolean {
  const event = {
    clipboardData: {
      types: [...clipboard.types],
      getData: (type: string) => clipboard.data[type] ?? '',
    },
  } as unknown as ClipboardEvent;
  return createHandlePaste({ mdManager })(editor.view, event);
}

function imageSources(editor: Editor): unknown[] {
  const sources: unknown[] = [];
  editor.state.doc.forEach((block) => {
    const props = block.attrs.props as { src?: unknown } | undefined;
    sources.push(props?.src ?? block.type.name);
  });
  return sources;
}

describe('consecutive image pastes into an empty note', () => {
  for (const [route, clipboardFor] of Object.entries(clipboardRoutes)) {
    test(`${route}: every pasted image stays, in order, with a caret after the newest`, () => {
      const editor = emptyNote();
      const pasted = [
        'https://img.test/one.png',
        'https://img.test/two.png',
        'https://img.test/three.png',
      ];
      for (const [index, src] of pasted.entries()) {
        expect(pasteImage(editor, clipboardFor(src))).toBe(true);
        expect(imageSources(editor)).toEqual(pasted.slice(0, index + 1));
        expect(editor.state.selection).not.toBeInstanceOf(AllSelection);
        expect(editor.state.selection.from).toBe(editor.state.doc.content.size);
      }
    });
  }
});

const markdownText = (text: string): ClipboardImage => ({
  types: ['text/plain'],
  data: { 'text/plain': text },
});

test('a pasted wiki-embedded image counts as an image, so the next paste lands after it', () => {
  const editor = emptyNote();
  expect(pasteImage(editor, markdownText('![one](https://img.test/one.png)\n\n![[two.png]]'))).toBe(
    true,
  );
  expect(editor.state.selection).not.toBeInstanceOf(AllSelection);
  expect(pasteImage(editor, markdownText('![three](https://img.test/three.png)'))).toBe(true);
  expect(imageSources(editor)).toEqual([
    'https://img.test/one.png',
    'two.png',
    'https://img.test/three.png',
  ]);
});

test('images pasted at the gap between two images stay there, in paste order', () => {
  const editor = emptyNote();
  const clipboardFor = clipboardRoutes['markdown text (branch E)'];
  pasteImage(editor, clipboardFor('https://img.test/one.png'));
  pasteImage(editor, clipboardFor('https://img.test/two.png'));
  const gap = editor.state.doc.child(0).nodeSize;
  editor.view.dispatch(editor.state.tr.setSelection(new GapCursor(editor.state.doc.resolve(gap))));
  expect(pasteImage(editor, clipboardFor('https://img.test/three.png'))).toBe(true);
  expect(pasteImage(editor, clipboardFor('https://img.test/four.png'))).toBe(true);
  expect(imageSources(editor)).toEqual([
    'https://img.test/one.png',
    'https://img.test/three.png',
    'https://img.test/four.png',
    'https://img.test/two.png',
  ]);
});
