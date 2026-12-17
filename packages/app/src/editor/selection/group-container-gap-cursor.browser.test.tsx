import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import type { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { EditorContent, useEditor } from '@tiptap/react';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ParkingActivity } from '@/lib/activity-park';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { EditorDocumentActivityProvider } from '../document-activity-context';
import { JsxComponent } from '../extensions/jsx-component';
import { replayIntoProseMirror } from '../rename-focus-held-input';

const SOURCE = `Before the tabs.

<Tabs>

<Tab label="macOS">

Install the macOS app.

</Tab>

<Tab label="Windows">

Install the Windows app.

</Tab>

</Tabs>

After the tabs.
`;

const manager = new MarkdownManager({ extensions: sharedExtensions });
const extensions = sharedExtensions.map((extension) =>
  extension.name === 'jsxComponent' ? JsxComponent : extension,
);

function TabsEditor({ onCreate }: { onCreate: (editor: Editor) => void }) {
  const editor = useEditor({
    extensions,
    content: manager.parse(SOURCE),
    immediatelyRender: false,
    onCreate: ({ editor: created }) => onCreate(created),
  });
  return <EditorContent editor={editor} />;
}

function mountTabsEditor(): Promise<Editor> {
  return new Promise((resolve) => {
    renderWithI18n(
      <ParkingActivity visible>
        <EditorDocumentActivityProvider active documentPath="tabs-replay">
          <TabsEditor onCreate={resolve} />
        </EditorDocumentActivityProvider>
      </ParkingActivity>,
    );
  });
}

function textblockStart(editor: Editor, text: string): number {
  let start: number | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (start === null && node.isTextblock && node.textContent === text) start = pos + 1;
    return start === null;
  });
  if (start === null) throw new Error(`No textblock reads "${text}"`);
  return start;
}

test('an ArrowUp held during a rename and replayed at the start of the open panel leaves the Tabs block upward, as a pressed one does', async () => {
  const editor = await mountTabsEditor();
  await userEvent.click(page.getByRole('tab', { name: 'Windows' }));
  await expect.element(page.getByText('Install the Windows app.')).toBeVisible();
  editor.commands.setTextSelection(textblockStart(editor, 'Install the Windows app.'));
  editor.view.focus();

  replayIntoProseMirror(editor.view, [
    { kind: 'key', key: 'ArrowUp', code: 'ArrowUp', shiftKey: false, altKey: false },
    { kind: 'text', text: 'X' },
  ]);

  expect(editor.state.selection).toBeInstanceOf(TextSelection);
  expect(editor.state.doc.firstChild?.textContent).toBe('Before the tabs.X');
  const tabs = editor.state.doc.child(1);
  expect(tabs.childCount).toBe(2);
  expect(tabs.child(1).textContent).toBe('Install the Windows app.');
});
