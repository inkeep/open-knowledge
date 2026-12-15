import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

afterEach(() => {
  cleanup();
});

describe('DialogContent Escape with a menu open', () => {
  test('Escape in a menu portaled to the body closes only the menu, and the next Escape closes the dialog', async () => {
    const onOpenChange = vi.fn();
    renderWithI18n(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogTitle>Share</DialogTitle>
          <DialogDescription>General access</DialogDescription>
          <DropdownMenu>
            <DropdownMenuTrigger>Access</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>Anyone with the link</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </DialogContent>
      </Dialog>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Access' }));
    expect(await screen.findByRole('menuitem', { name: 'Anyone with the link' })).toBeVisible();
    await userEvent.keyboard('{Escape}');

    await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalled();

    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });
});
