import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { JsxComponent } from '../extensions/jsx-component';
import type { useMirrorSource } from './use-mirror-source.ts';

type MirrorSourceStatus = ReturnType<typeof useMirrorSource>;

const mirror = vi.hoisted(() => ({ status: { kind: 'loading' } as MirrorSourceStatus }));

vi.mock(import('./use-mirror-source.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  useMirrorSource: () => mirror.status,
}));

const DESTINATION =
  'Release notes.\n\n<Mirror src="rich-block-fixtures/mirror-source" name="release-status" />\n';

const manager = new MarkdownManager({ extensions: sharedExtensions });
const extensions = sharedExtensions.map((extension) =>
  extension.name === 'jsxComponent' ? JsxComponent : extension,
);

function Destination({ onEditor }: { onEditor: (editor: Editor) => void }) {
  const editor = useEditor({
    extensions,
    content: manager.parse(DESTINATION),
    immediatelyRender: false,
    onCreate: ({ editor: created }) => onEditor(created),
  });
  return <EditorContent editor={editor} />;
}

test.each<[string, MirrorSourceStatus, string]>([
  [
    'copy of its source',
    { kind: 'ready', html: '<p>Release status: ready for review</p>' },
    'Release status: ready for review',
  ],
  ['notice that its source block is missing', { kind: 'name-not-found' }, 'Mirror name not found.'],
])("typing into a Mirror's %s leaves it as written", async (_state, status, shownText) => {
  mirror.status = status;
  let editor: Editor | undefined;
  renderWithI18n(
    <Destination
      onEditor={(value) => {
        editor = value;
      }}
    />,
  );
  await waitFor(() => expect(editor).toBeDefined());
  const copy = page.getByText(shownText, { exact: true });
  await expect.element(copy).toBeVisible();
  const copyElement = copy.element();

  await userEvent.click(copy);
  await userEvent.keyboard(' PROJECTION PROBE');

  expect(copyElement.isConnected).toBe(true);
  expect(copyElement.textContent).toBe(shownText);
});
