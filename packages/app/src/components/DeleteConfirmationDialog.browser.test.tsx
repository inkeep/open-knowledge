import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { Confirmation } from '@/components/confirmation/confirmation';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DeleteConfirmationDialog } from './DeleteConfirmationDialog';

afterEach(() => {
  cleanup();
});

test('a name with a bidi override shows escaped in the title and the question', async () => {
  const rlo = String.fromCodePoint(0x202e);
  const shown = `${String.fromCharCode(92)}u202e`;
  renderWithI18n(
    <Confirmation open pending={false} onOpenChange={() => {}}>
      <DeleteConfirmationDialog
        itemName={`inv${rlo}fdp.md`}
        isSubmitting={false}
        onDelete={() => {}}
      />
    </Confirmation>,
  );

  const dialog = await screen.findByRole('alertdialog');
  expect(screen.getByRole('heading').textContent).toBe(`Delete inv${shown}fdp.md`);
  expect(dialog.textContent).toContain(`delete inv${shown}fdp.md?`);
  expect(dialog.textContent).not.toContain(rlo);
});

test('the detail is part of the dialog description screen readers announce', async () => {
  renderWithI18n(
    <Confirmation open pending={false} onOpenChange={() => {}}>
      <DeleteConfirmationDialog
        itemName="a.md"
        isSubmitting={false}
        onDelete={() => {}}
        customDetail="Deleting it deletes the real item."
      />
    </Confirmation>,
  );

  const dialog = await screen.findByRole('alertdialog');
  expect(dialog).toHaveAccessibleDescription(
    expect.stringContaining('Deleting it deletes the real item.'),
  );
});

test('a detail with an empty description is still the dialog description', async () => {
  renderWithI18n(
    <Confirmation open pending={false} onOpenChange={() => {}}>
      <DeleteConfirmationDialog
        itemName="a.md"
        isSubmitting={false}
        onDelete={() => {}}
        customDescription=""
        customDetail="Move a.md to the Trash?"
      />
    </Confirmation>,
  );

  const dialog = await screen.findByRole('alertdialog');
  expect(dialog).toHaveAccessibleDescription('Move a.md to the Trash?');
});
