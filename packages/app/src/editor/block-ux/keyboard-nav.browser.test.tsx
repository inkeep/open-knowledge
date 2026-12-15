import { NodeSelection, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { PageListProvider } from '@/components/PageListContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { BubbleMenuBar } from '../bubble-menu/BubbleMenuBar';
import { sharedExtensions } from '../extensions/shared';

const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const editorLabel = 'Document content';
const uncaughtErrors: string[] = [];
const recordUncaughtError = (event: ErrorEvent) => {
  uncaughtErrors.push(String(event.message));
};

beforeEach(() => {
  uncaughtErrors.length = 0;
  window.addEventListener('error', recordUncaughtError);
});

afterEach(() => {
  window.removeEventListener('error', recordUncaughtError);
});

type SelectionSummary = { kind: string; from: number; to: number; nodeType: string | null };

function describeSelection(selection: Transaction['selection']): SelectionSummary {
  return {
    kind: selection instanceof NodeSelection ? 'node' : selection.constructor.name,
    from: selection.from,
    to: selection.to,
    nodeType: selection instanceof NodeSelection ? selection.node.type.name : null,
  };
}

function DocumentWithToolbar({
  content,
  onEditor,
}: {
  content: object;
  onEditor: (editor: Editor) => void;
}) {
  const [mountedEditor, setMountedEditor] = useState<Editor | null>(null);
  const editor = useEditor({
    extensions: sharedExtensions,
    editable: true,
    content,
    immediatelyRender: true,
    editorProps: { attributes: { role: 'textbox', 'aria-label': editorLabel } },
    onCreate: ({ editor }) => {
      onEditor(editor);
      setMountedEditor(editor);
    },
  });
  return (
    <CollaborationSessionContext value={null}>
      <PageListProvider enabled={false}>
        <TooltipProvider>
          <div className="p-12">
            <EditorContent editor={editor} />
          </div>
          {mountedEditor && <BubbleMenuBar editor={mountedEditor} />}
        </TooltipProvider>
      </PageListProvider>
    </CollaborationSessionContext>
  );
}

function renderDocument(content: object) {
  let mounted: Editor | null = null;
  renderWithI18n(
    <DocumentWithToolbar
      content={content}
      onEditor={(editor) => {
        mounted = editor;
      }}
    />,
  );
  return () => mounted ?? expect.unreachable('editor mounted');
}

function trackDispatchedSelections(editor: Editor): SelectionSummary[] {
  const dispatched: SelectionSummary[] = [];
  editor.registerPlugin(
    new Plugin({
      key: new PluginKey('dispatched-selections'),
      filterTransaction: (transaction) => {
        dispatched.push(describeSelection(transaction.selection));
        return true;
      },
    }),
  );
  return dispatched;
}

function textNodeSelections(selections: SelectionSummary[]): SelectionSummary[] {
  return selections.filter(
    (selection) => selection.kind === 'node' && selection.nodeType === 'text',
  );
}

function toolbarIsVisible(): boolean {
  return (
    page
      .getByTestId('bubble-menu-bar')
      .query()
      ?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) === true
  );
}

async function nodeSelectInlineNodeAfter(
  getEditor: () => Editor,
  clickText: string,
  textStart: number,
) {
  await page.viewport(1000, 800);
  await page.getByText(clickText, { exact: false }).first().click();
  await expect.element(page.getByRole('textbox', { name: editorLabel })).toHaveFocus();
  getEditor().commands.setTextSelection(textStart);
  await expect.poll(() => getEditor().state.selection.from).toBe(textStart);
  await userEvent.keyboard('{ArrowRight}{ArrowRight}');
  await expect.poll(() => getEditor().state.selection.from).toBe(textStart + 2);
  await userEvent.keyboard('{ArrowRight}');
  await expect.poll(() => describeSelection(getEditor().state.selection).kind).toBe('node');
  await expect.poll(toolbarIsVisible).toBe(true);
}

function paragraphWithInlineNode(node: object) {
  return {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'ab' },
          node,
          { type: 'text', text: ' trailing words here' },
        ],
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'Second line of text' }] },
    ],
  };
}

const INLINE_NODES_FOLLOWED_BY_TEXT: Array<[string, object]> = [
  ['tag', { type: 'tag', attrs: { value: 'sample' } }],
  ['image', { type: 'image', attrs: { src: PIXEL, alt: 'pixel' } }],
];

for (const [name, node] of INLINE_NODES_FOLLOWED_BY_TEXT) {
  test(`ArrowDown from a selected inline ${name} followed by text moves on without node-selecting the text or breaking the formatting toolbar`, async () => {
    const getEditor = renderDocument(paragraphWithInlineNode(node));
    await nodeSelectInlineNodeAfter(getEditor, 'trailing words here', 1);
    const dispatched = trackDispatchedSelections(getEditor());

    await userEvent.keyboard('{ArrowDown}');

    await expect
      .poll(() => ({ uncaughtErrors: [...uncaughtErrors], toolbarVisible: toolbarIsVisible() }))
      .toEqual({ uncaughtErrors: [], toolbarVisible: false });
    expect(textNodeSelections(dispatched)).toEqual([]);
    expect(getEditor().state.selection.empty).toBe(true);
  });
}

test('ArrowUp from a selected inline tag after text in a later paragraph moves on without node-selecting text', async () => {
  const getEditor = renderDocument({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'First line words' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'ab' },
          { type: 'tag', attrs: { value: 'sample' } },
          { type: 'text', text: ' tail words' },
        ],
      },
    ],
  });
  const secondParagraphStart = 'First line words'.length + 3;
  await nodeSelectInlineNodeAfter(getEditor, 'tail words', secondParagraphStart);
  const dispatched = trackDispatchedSelections(getEditor());

  await userEvent.keyboard('{ArrowUp}');

  await expect
    .poll(() => ({ uncaughtErrors: [...uncaughtErrors], toolbarVisible: toolbarIsVisible() }))
    .toEqual({ uncaughtErrors: [], toolbarVisible: false });
  expect(textNodeSelections(dispatched)).toEqual([]);
  expect(getEditor().state.selection.empty).toBe(true);
});

test('ArrowDown from a selected thematic break still node-selects the next paragraph and shows the formatting toolbar', async () => {
  const getEditor = renderDocument({
    type: 'doc',
    content: [
      { type: 'thematicBreak' },
      { type: 'paragraph', content: [{ type: 'text', text: 'Plain words after rule' }] },
    ],
  });
  await page.viewport(1000, 800);
  await page.getByText('Plain words after rule').click();
  await userEvent.keyboard('{ArrowUp}');
  await expect
    .poll(() => describeSelection(getEditor().state.selection).nodeType)
    .toBe('thematicBreak');
  const dispatched = trackDispatchedSelections(getEditor());

  await userEvent.keyboard('{ArrowDown}');

  await expect
    .poll(() => describeSelection(getEditor().state.selection))
    .toMatchObject({ kind: 'node', nodeType: 'paragraph' });
  await expect.poll(toolbarIsVisible).toBe(true);
  expect(uncaughtErrors).toEqual([]);
  expect(textNodeSelections(dispatched)).toEqual([]);
});
