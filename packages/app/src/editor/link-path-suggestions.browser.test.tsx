import { cleanup, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/base-dialog';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { LinkPathSuggestionInput } from './link-path-suggestions';

afterEach(cleanup);

function LinkDialog({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
  const [value, setValue] = useState('/');
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogTitle>Edit markdown link</DialogTitle>
        <LinkPathSuggestionInput
          aria-label="Link target"
          value={value}
          pages={new Set(Array.from({ length: 12 }, (_, index) => `docs/${index}`))}
          folderPaths={new Set()}
          loading={false}
          onValueChange={setValue}
          onSuggestionSelect={(suggestion) => setValue(suggestion.path)}
        />
      </DialogContent>
    </Dialog>
  );
}

describe('LinkPathSuggestionInput inside a modal dialog', () => {
  test('a suggestion clicked in the portaled list fills the field and the dialog stays open', async () => {
    const onOpenChange = vi.fn();
    renderWithI18n(<LinkDialog onOpenChange={onOpenChange} />);
    const dialog = await screen.findByRole('dialog', { name: 'Edit markdown link' });
    const field = within(dialog).getByRole('combobox', { name: 'Link target' });
    await userEvent.click(field);
    const listbox = await screen.findByRole('listbox', { name: 'Path suggestions' });
    expect(dialog.contains(listbox)).toBe(false);

    await userEvent.click(within(listbox).getByRole('option', { name: '/docs/5 Page' }));

    await vi.waitFor(() => expect(field).toHaveValue('docs/5'));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Edit markdown link' })).toBeVisible();
  });
});
