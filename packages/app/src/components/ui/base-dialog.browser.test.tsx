import { act, cleanup, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTitle,
} from './base-alert-dialog';
import { Button } from './base-button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from './base-context-menu';
import * as BaseDialog from './base-dialog';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from './base-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './base-dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './base-select';
import { BaseToaster } from './base-toast';
import * as RadixDialog from './dialog';
import { Input } from './input';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './tooltip';

afterEach(() => {
  cleanup();
  toast.clearAll();
  vi.unstubAllGlobals();
});

test('closing a toast leaves a modal dialog open with its input intact', async () => {
  renderWithI18n(
    <>
      <Dialog>
        <DialogTrigger>Open</DialogTrigger>
        <DialogContent>
          <DialogTitle>Create theme</DialogTitle>
          <Input aria-label="Theme name" />
        </DialogContent>
      </Dialog>
      <BaseToaster />
    </>,
  );
  act(() => {
    toast.show({ title: 'Theme saved', tone: 'success', lifetime: { kind: 'until-closed' } });
  });
  const closeToast = await screen.findByRole('button', { name: 'Close toast' });
  await userEvent.click(screen.getByRole('button', { name: 'Open' }));
  const dialog = screen.getByRole('dialog', { name: 'Create theme' });
  await userEvent.fill(within(dialog).getByRole('textbox', { name: 'Theme name' }), 'Evening');
  const toastMessage = page.getByText('Theme saved', { exact: true });
  await expect.element(toastMessage).toBeVisible();

  await userEvent.click(closeToast);

  await expect.element(toastMessage).not.toBeInTheDocument();
  const openDialog = screen.getByRole('dialog', { name: 'Create theme' });
  expect(openDialog).toBeVisible();
  expect(within(openDialog).getByRole('textbox', { name: 'Theme name' })).toHaveValue('Evening');
});

test.each([
  ['Base', BaseDialog],
  ['Radix', RadixDialog],
] as const)(
  'closing a Base notice preserves the draft and typing focus in a %s dialog',
  async (_name, kit) => {
    renderWithI18n(
      <>
        <kit.Dialog>
          <kit.DialogTrigger>Open editor</kit.DialogTrigger>
          <kit.DialogContent>
            <kit.DialogTitle>Edit theme</kit.DialogTitle>
            <kit.DialogDescription>Name this theme.</kit.DialogDescription>
            <Input aria-label="Theme name" />
          </kit.DialogContent>
        </kit.Dialog>
        <BaseToaster />
      </>,
    );
    act(() => {
      toast.show({ title: 'Theme saved', lifetime: { kind: 'until-closed' } });
    });
    const notice = page
      .getByRole('region', { name: 'Notifications' })
      .getByRole('dialog', { name: 'Theme saved' });
    const close = notice.getByRole('button', { name: 'Close toast' });
    await expect.element(close).toBeVisible();
    await page.getByRole('button', { name: 'Open editor' }).click();
    const field = page
      .getByRole('dialog', { name: 'Edit theme' })
      .getByRole('textbox', { name: 'Theme name' });
    await field.fill('Evening');
    await expect.element(field).toHaveFocus();
    const shown = notice.element();
    const button = close.element();
    const box = button.getBoundingClientRect();
    expect(
      button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
    ).toBe(true);
    await close.click();
    await vi.waitFor(() => expect(shown).not.toBeInTheDocument());
    expect(field.element()).toHaveFocus();
    await userEvent.keyboard(' sky');
    expect(field.element()).toHaveValue('Evening sky');
  },
);

describe('Escape with a layer open inside the dialog', () => {
  function LetterDialog({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
    const [letter, setLetter] = useState('alpha');
    return (
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogTitle>New file</DialogTitle>
          <Select
            value={letter}
            onValueChange={(next) => {
              if (next !== null) setLetter(next);
            }}
          >
            <SelectTrigger aria-label="Brain">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="alpha">Alpha</SelectItem>
              <SelectItem value="beta">Beta</SelectItem>
            </SelectContent>
          </Select>
        </DialogContent>
      </Dialog>
    );
  }

  test('Escape in an open select closes only the select, and the next Escape closes the dialog', async () => {
    const onOpenChange = vi.fn();
    renderWithI18n(
      <>
        <LetterDialog onOpenChange={onOpenChange} />
        <BaseToaster />
      </>,
    );
    act(() => {
      toast.show({ title: 'Saved draft', lifetime: { kind: 'until-closed' } });
    });
    await expect.element(page.getByRole('dialog', { name: 'Saved draft' })).toBeVisible();
    await userEvent.click(await screen.findByRole('combobox', { name: 'Brain' }));
    expect(await screen.findByRole('option', { name: 'Beta' })).toBeVisible();
    const focusedOption = await vi.waitFor(() => {
      const focused = document.activeElement;
      expect(screen.getByRole('listbox').contains(focused)).toBe(true);
      return focused;
    });
    await userEvent.keyboard('{F6}');
    expect(document.activeElement).toBe(focusedOption);

    await userEvent.keyboard('{Escape}');

    await vi.waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'New file' })).toBeVisible();

    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything()));
  });

  test('Escape in an open dropdown menu closes only the menu, and the next Escape closes the dialog', async () => {
    const onOpenChange = vi.fn();
    renderWithI18n(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogTitle>Share page</DialogTitle>
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button />}>Access</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>Anyone with the link</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </DialogContent>
      </Dialog>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Share page' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Access' }));
    expect(await screen.findByRole('menuitem', { name: 'Anyone with the link' })).toBeVisible();

    await userEvent.keyboard('{Escape}');

    await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(dialog).toBeVisible();

    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything()));
  });

  test('Escape in an open context menu closes only the menu, and the next Escape closes the dialog', async () => {
    const onOpenChange = vi.fn();
    renderWithI18n(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogTitle>Recent brains</DialogTitle>
          <ContextMenu>
            <ContextMenuTrigger>Handbook</ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem>Remove from recent brains</ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        </DialogContent>
      </Dialog>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Recent brains' });
    await userEvent.click(within(dialog).getByText('Handbook'), { button: 'right' });
    expect(
      await screen.findByRole('menuitem', { name: 'Remove from recent brains' }),
    ).toBeVisible();

    await userEvent.keyboard('{Escape}');

    await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(dialog).toBeVisible();

    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything()));
  });

  test('Escape with a tooltip showing closes only the tooltip, and the next Escape closes the dialog', async () => {
    const onOpenChange = vi.fn();
    renderWithI18n(
      <TooltipProvider delayDuration={0}>
        <Dialog open onOpenChange={onOpenChange}>
          <DialogContent>
            <DialogTitle>Screenshot preview</DialogTitle>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button>Remove</Button>
              </TooltipTrigger>
              <TooltipContent>Remove the screenshot</TooltipContent>
            </Tooltip>
          </DialogContent>
        </Dialog>
      </TooltipProvider>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Screenshot preview' });
    await userEvent.hover(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Remove the screenshot');

    await userEvent.keyboard('{Escape}');

    await vi.waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(dialog).toBeVisible();

    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything()));
  });
});

test('on the desktop host a dialog hosting an alert dialog keeps a drag strip for each', async () => {
  vi.stubGlobal('okDesktop', {});
  renderWithI18n(
    <Dialog open>
      <DialogContent showCloseButton={false}>
        <DialogTitle>Add to cloud</DialogTitle>
        <AlertDialog open>
          <AlertDialogContent>
            <AlertDialogTitle>Stop setup?</AlertDialogTitle>
            <AlertDialogCancel>Keep going</AlertDialogCancel>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>,
  );

  await screen.findByRole('alertdialog', { name: 'Stop setup?' });

  expect(screen.getByTestId('dialog-drag-strip')).toBeInTheDocument();
  expect(screen.getByTestId('alert-dialog-drag-strip')).toBeInTheDocument();
});
