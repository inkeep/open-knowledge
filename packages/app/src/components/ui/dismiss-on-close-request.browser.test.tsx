import { act, cleanup } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTitle,
} from './base-alert-dialog';
import { Button } from './base-button';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from './base-dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './base-select';
import { recordCloseWatchers } from './close-watcher.test-helper';
import { ShellSidebar, ShellSidebarProvider, ShellSidebarTrigger } from './shell-sidebar';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('a back gesture closes the open dialog and leaves the next back gesture to the browser', async () => {
  const closeRequests = recordCloseWatchers();
  renderWithI18n(
    <Dialog>
      <DialogTrigger>Open</DialogTrigger>
      <DialogContent>
        <DialogTitle>Rename page</DialogTitle>
      </DialogContent>
    </Dialog>,
  );
  await userEvent.click(page.getByRole('button', { name: 'Open' }));
  await expect.element(page.getByRole('dialog', { name: 'Rename page' })).toBeVisible();

  await closeRequests.sendBackGesture();

  await expect.element(page.getByRole('dialog', { name: 'Rename page' })).not.toBeInTheDocument();
  expect(closeRequests.liveWatchers()).toBe(0);
});

test('a back gesture with a select open in the dialog closes only the select, and the next one closes the dialog', async () => {
  const closeRequests = recordCloseWatchers();
  const onOpenChange = vi.fn();
  function LetterDialog() {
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
  renderWithI18n(<LetterDialog />);
  await userEvent.click(page.getByRole('combobox', { name: 'Brain' }));
  await expect.element(page.getByRole('option', { name: 'Beta' })).toBeVisible();

  await closeRequests.sendBackGesture();

  await expect.element(page.getByRole('listbox')).not.toBeInTheDocument();
  expect(onOpenChange).not.toHaveBeenCalled();
  await expect.element(page.getByRole('dialog', { name: 'New file' })).toBeVisible();

  await closeRequests.sendBackGesture();

  expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything());
});

function DiscardConfirmation() {
  const [confirming, setConfirming] = useState(false);
  return (
    <Dialog defaultOpen>
      <DialogContent>
        <DialogTitle>Edit link</DialogTitle>
        <Button onClick={() => setConfirming(true)}>Discard</Button>
        <AlertDialog open={confirming} onOpenChange={setConfirming}>
          <AlertDialogContent>
            <AlertDialogTitle>Discard changes?</AlertDialogTitle>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  );
}

test('stacked dialogs share one close watcher, and back gestures close them top first', async () => {
  const closeRequests = recordCloseWatchers();
  renderWithI18n(<DiscardConfirmation />);
  await userEvent.click(page.getByRole('button', { name: 'Discard' }));
  await expect.element(page.getByRole('alertdialog', { name: 'Discard changes?' })).toBeVisible();
  expect(closeRequests.liveWatchers()).toBe(1);

  await closeRequests.sendBackGesture();

  await expect
    .element(page.getByRole('alertdialog', { name: 'Discard changes?' }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole('dialog', { name: 'Edit link' })).toBeVisible();

  await closeRequests.sendBackGesture();

  await expect.element(page.getByRole('dialog', { name: 'Edit link' })).not.toBeInTheDocument();
});

test('one Escape press closes only the top of two stacked dialogs', async () => {
  recordCloseWatchers();
  renderWithI18n(<DiscardConfirmation />);
  await userEvent.click(page.getByRole('button', { name: 'Discard' }));
  await expect.element(page.getByRole('alertdialog', { name: 'Discard changes?' })).toBeVisible();

  await userEvent.keyboard('{Escape}');

  await expect
    .element(page.getByRole('alertdialog', { name: 'Discard changes?' }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole('dialog', { name: 'Edit link' })).toBeVisible();
});

test('a back gesture closes an alert dialog opened on its own', async () => {
  const closeRequests = recordCloseWatchers();
  renderWithI18n(
    <AlertDialog defaultOpen>
      <AlertDialogContent>
        <AlertDialogTitle>Leave this workspace?</AlertDialogTitle>
        <AlertDialogCancel>Stay</AlertDialogCancel>
      </AlertDialogContent>
    </AlertDialog>,
  );
  await expect
    .element(page.getByRole('alertdialog', { name: 'Leave this workspace?' }))
    .toBeVisible();

  await closeRequests.sendBackGesture();

  await expect
    .element(page.getByRole('alertdialog', { name: 'Leave this workspace?' }))
    .not.toBeInTheDocument();
});

test.each([
  {
    refusal: 'cancels the Escape close',
    props: {
      defaultOpen: true,
      onOpenChange: (_open: boolean, details: { reason: string; cancel: () => void }) => {
        if (details.reason === 'escape-key') details.cancel();
      },
    },
  },
  { refusal: 'ignores its open change', props: { open: true, onOpenChange: () => undefined } },
])(
  'a dialog that $refusal stays open on a back gesture and lets the next back gesture through',
  async ({ props }) => {
    const closeRequests = recordCloseWatchers();
    renderWithI18n(
      <Dialog {...props}>
        <DialogContent>
          <DialogTitle>Uploading</DialogTitle>
        </DialogContent>
      </Dialog>,
    );
    await expect.element(page.getByRole('dialog', { name: 'Uploading' })).toBeVisible();
    expect(closeRequests.liveWatchers()).toBe(1);

    await closeRequests.sendBackGesture();

    await expect.element(page.getByRole('dialog', { name: 'Uploading' })).toBeVisible();
    expect(closeRequests.liveWatchers()).toBe(0);
  },
);

test('a back gesture refused while a dialog is busy closes it once it is no longer busy', async () => {
  const closeRequests = recordCloseWatchers();
  const upload = { fail: () => {} };
  function UploadDialog() {
    const [open, setOpen] = useState(true);
    const [busy, setBusy] = useState(true);
    upload.fail = () => setBusy(false);
    return (
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next);
        }}
      >
        <DialogContent>
          <DialogTitle>{busy ? 'Uploading' : 'Upload failed'}</DialogTitle>
        </DialogContent>
      </Dialog>
    );
  }
  renderWithI18n(<UploadDialog />);
  await expect.element(page.getByRole('dialog', { name: 'Uploading' })).toBeVisible();
  await closeRequests.sendBackGesture();
  expect(closeRequests.liveWatchers()).toBe(0);

  act(() => upload.fail());

  await expect.element(page.getByRole('dialog', { name: 'Upload failed' })).toBeVisible();
  await vi.waitFor(() => expect(closeRequests.liveWatchers()).toBe(1));
  await closeRequests.sendBackGesture();
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
});

test('a back gesture that a dialog takes as a step back keeps the next one for the dialog', async () => {
  const closeRequests = recordCloseWatchers();
  function ShareDialog() {
    const [open, setOpen] = useState(true);
    const [confirming, setConfirming] = useState(true);
    return (
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (confirming) setConfirming(false);
          else setOpen(next);
        }}
      >
        <DialogContent>
          <DialogTitle>Share page</DialogTitle>
          <p>{confirming ? 'Remove Ada from this page?' : 'People with access'}</p>
        </DialogContent>
      </Dialog>
    );
  }
  renderWithI18n(<ShareDialog />);
  await expect.element(page.getByText('Remove Ada from this page?')).toBeVisible();

  await closeRequests.sendBackGesture();

  await expect.element(page.getByText('People with access')).toBeVisible();
  expect(closeRequests.liveWatchers()).toBe(1);

  await closeRequests.sendBackGesture();

  await expect.element(page.getByRole('dialog', { name: 'Share page' })).not.toBeInTheDocument();
});

test('a back gesture refused by a confirmation still reaches the dialog under it once the confirmation is gone', async () => {
  const closeRequests = recordCloseWatchers();
  function InviteDialog() {
    const [confirming, setConfirming] = useState(false);
    return (
      <Dialog defaultOpen>
        <DialogContent>
          <DialogTitle>Invite people</DialogTitle>
          <Button onClick={() => setConfirming(true)}>Make owner</Button>
          <AlertDialog open={confirming} onOpenChange={() => undefined}>
            <AlertDialogContent>
              <AlertDialogTitle>Sending the invitation</AlertDialogTitle>
              <Button onClick={() => setConfirming(false)}>Cancel</Button>
            </AlertDialogContent>
          </AlertDialog>
        </DialogContent>
      </Dialog>
    );
  }
  renderWithI18n(<InviteDialog />);
  await userEvent.click(page.getByRole('button', { name: 'Make owner' }));
  await expect
    .element(page.getByRole('alertdialog', { name: 'Sending the invitation' }))
    .toBeVisible();
  await expect
    .element(page.getByRole('alertdialog', { name: 'Sending the invitation' }))
    .not.toHaveAttribute('data-starting-style');
  await closeRequests.sendBackGesture();
  expect(closeRequests.liveWatchers()).toBe(0);

  await userEvent.click(page.getByRole('button', { name: 'Cancel' }));

  await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
  await vi.waitFor(() => expect(closeRequests.liveWatchers()).toBe(1));
  await closeRequests.sendBackGesture();
  await expect.element(page.getByRole('dialog', { name: 'Invite people' })).not.toBeInTheDocument();
});

test('a back gesture closes the sidebar drawer on a phone-width window', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(390, 844);
  await vi.waitFor(() => expect(window.matchMedia('(width < 48rem)').matches).toBe(true));
  const closeRequests = recordCloseWatchers();
  renderWithI18n(
    <ShellSidebarProvider defaultOpen={false}>
      <ShellSidebarTrigger />
      <ShellSidebar aria-label="Workspace">
        <a href="#brains">Brains</a>
      </ShellSidebar>
    </ShellSidebarProvider>,
  );
  await userEvent.click(page.getByRole('button', { name: 'Workspace sidebar' }));
  await expect.element(page.getByRole('dialog', { name: 'Workspace' })).toBeVisible();

  await closeRequests.sendBackGesture();

  await expect.element(page.getByRole('dialog', { name: 'Workspace' })).not.toBeInTheDocument();
  await expect
    .element(page.getByRole('button', { name: 'Workspace sidebar' }))
    .toHaveAttribute('aria-expanded', 'false');
  expect(closeRequests.liveWatchers()).toBe(0);
});

test('a dialog opens and closes in a browser without close requests', async () => {
  vi.stubGlobal('CloseWatcher', undefined);
  renderWithI18n(
    <Dialog>
      <DialogTrigger>Open</DialogTrigger>
      <DialogContent>
        <DialogTitle>Rename page</DialogTitle>
      </DialogContent>
    </Dialog>,
  );
  await userEvent.click(page.getByRole('button', { name: 'Open' }));
  await expect.element(page.getByRole('dialog', { name: 'Rename page' })).toBeVisible();

  await userEvent.keyboard('{Escape}');

  await expect.element(page.getByRole('dialog', { name: 'Rename page' })).not.toBeInTheDocument();
});
