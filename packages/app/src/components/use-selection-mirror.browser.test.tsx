import { FileTree } from '@pierre/trees';
import { FileTree as PierreFileTree } from '@pierre/trees/react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { Confirmation } from './confirmation/confirmation';
import { DeleteConfirmationDialog } from './DeleteConfirmationDialog';
import { useSelectionMirror } from './use-selection-mirror';

afterEach(cleanup);

function Mirror({
  model,
  activePath,
  automatic,
  allowTrash = false,
}: {
  model: FileTree;
  activePath: string;
  automatic: boolean;
  allowTrash?: boolean;
}) {
  const [trashOpen, setTrashOpen] = useState(false);
  const suppressSelection = useRef(false);
  useSelectionMirror(model, activePath, '', suppressSelection, 'loaded', {
    activeSelectionId: activePath,
    isAutomaticSidebarActivation: automatic,
    trashConfirmationOpen: trashOpen,
    ready: true,
  });
  return (
    <>
      <PierreFileTree model={model} />
      {allowTrash && (
        <>
          <Button onClick={() => setTrashOpen(true)}>Move selected items to the Trash</Button>
          <Confirmation open={trashOpen} onOpenChange={setTrashOpen} pending={false}>
            <DeleteConfirmationDialog
              customTitle="Move selected items to the Trash"
              isSubmitting={false}
              onDelete={() => {
                throw new Error('This test cancels the confirmation');
              }}
            />
          </Confirmation>
        </>
      )}
    </>
  );
}

test('automatic activation selects the document and keeps keyboard focus on the folder', async () => {
  const model = new FileTree({ paths: ['folder/', 'saved.md', 'incoming.md'] });
  const view = render(<Mirror model={model} activePath="saved.md" automatic />);
  const shadowRoot = await waitFor(() => {
    const root = model.getFileTreeContainer()?.shadowRoot;
    if (!root) throw new Error('File tree is not mounted');
    return root;
  });
  const folder = await waitFor(() => {
    const row = shadowRoot.querySelector<HTMLElement>('[data-item-path="folder/"]');
    if (!row) throw new Error('Folder row is not mounted');
    return row;
  });
  folder.focus();
  expect(shadowRoot.activeElement).toBe(folder);
  expect(model.getSelectedPaths()).toEqual(['saved.md']);

  view.rerender(<Mirror model={model} activePath="incoming.md" automatic />);

  expect(model.getSelectedPaths()).toEqual(['incoming.md']);
  expect(model.getFocusedPath()).toBe('folder/');
  expect(shadowRoot.activeElement).toBe(folder);

  view.rerender(<Mirror model={model} activePath="saved.md" automatic={false} />);

  expect(model.getSelectedPaths()).toEqual(['saved.md']);
  await waitFor(() =>
    expect(shadowRoot.activeElement?.getAttribute('data-item-path')).toBe('saved.md'),
  );
});

test('Trash Cancel keeps the captured paths when automatic activation arrives during confirmation', async () => {
  const model = new FileTree({ paths: ['folder/', 'saved.md', 'incoming.md'] });
  const view = renderWithI18n(<Mirror model={model} activePath="saved.md" automatic allowTrash />);
  await waitFor(() => expect(model.getSelectedPaths()).toEqual(['saved.md']));
  await act(async () => model.getItem('folder/')?.select());
  const captured = ['folder/', 'saved.md'];
  expect([...model.getSelectedPaths()].sort()).toEqual(captured);
  await userEvent.click(screen.getByRole('button', { name: 'Move selected items to the Trash' }));
  expect(screen.getByRole('alertdialog')).toHaveAccessibleName('Move selected items to the Trash');

  view.rerender(<Mirror model={model} activePath="incoming.md" automatic allowTrash />);

  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect([...model.getSelectedPaths()].sort()).toEqual(captured);
});
