import { cleanup, screen, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { ParkingActivity } from '@/lib/activity-park';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { EditorDocumentActivityProvider } from '../document-activity-context';
import { EditorContent } from '../EditorContent';
import { sharedExtensions } from './shared';

vi.mock('@/lib/collaboration-session-context', () => ({
  useCollaborationSession: () => null,
}));

withAppStylesheet();

let editor: Editor;
let heldExit: HTMLStyleElement;

afterEach(() => {
  cleanup();
  editor.destroy();
  heldExit.remove();
});

const EMPTY_IMAGE = {
  type: 'doc',
  content: [
    {
      type: 'jsxComponent',
      attrs: {
        componentName: 'img',
        kind: 'element',
        props: { src: '', alt: '' },
        attributes: [
          { type: 'mdxJsxAttribute', name: 'src', value: '' },
          { type: 'mdxJsxAttribute', name: 'alt', value: '' },
        ],
        sourceRaw: '<img src="" alt="" />',
        sourceDirty: false,
      },
    },
  ],
};

function Documents({ shown }: { shown: 'image' | 'other' }) {
  return (
    <>
      <ParkingActivity visible={shown === 'image'}>
        <EditorDocumentActivityProvider active={shown === 'image'} documentPath="image">
          <EditorContent editor={editor} />
        </EditorDocumentActivityProvider>
      </ParkingActivity>
      <ParkingActivity visible={shown === 'other'}>
        <p>Other notes</p>
      </ParkingActivity>
    </>
  );
}

test('Image Properties left open is closed, with no closing panel shown, when its document returns', async () => {
  heldExit = document.createElement('style');
  heldExit.textContent =
    '[data-slot="popover-content"][data-closed] { animation-play-state: paused !important; }';
  document.head.append(heldExit);
  editor = new Editor({ extensions: sharedExtensions, content: EMPTY_IMAGE });
  const view = renderWithI18n(<Documents shown="image" />);
  await userEvent.click(await screen.findByRole('button', { name: 'Add an image' }));
  await screen.findByRole('dialog', { name: 'Image Properties' });

  view.rerender(<Documents shown="other" />);
  view.rerender(<Documents shown="image" />);

  await waitFor(() => expect(screen.queryByText('Image Properties')).toBeNull());
});
