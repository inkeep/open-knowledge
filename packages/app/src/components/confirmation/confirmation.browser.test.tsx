import { act, screen, waitFor, within } from '@testing-library/react';
import { type ReactElement, useState } from 'react';
import { afterEach, assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import { BaseToaster } from '@/components/ui/base-toast';
import { swipeNotice } from '@/components/ui/toast-swipe.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ConfirmationDialog } from './confirmation';

function heldAction() {
  let sends = 0;
  const held = Promise.withResolvers<'failed'>();
  const run = () => {
    sends += 1;
    return held.promise;
  };
  return {
    run,
    sent: () => sends,
    finish: () => held.resolve('failed'),
  };
}

function Harness({ run }: { readonly run: () => Promise<'failed'> }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  return (
    <>
      <BaseToaster />
      <Button onClick={() => setOpen(true)}>Remove Ada</Button>
      <ConfirmationDialog
        open={open}
        onOpenChange={setOpen}
        title="Remove Ada from Acme?"
        description="They lose access to Acme and its projects."
        action="Remove member"
        pendingAction="Removing member"
        destructive
        pending={pending}
        failure={failure}
        onConfirm={() => {
          setPending(true);
          void run().then(() => {
            setPending(false);
            setFailure("Couldn't remove Ada. Try again.");
          });
        }}
      />
    </>
  );
}

async function openFromKeyboard() {
  await userEvent.click(screen.getByRole('button', { name: 'Remove Ada' }));
  return screen.findByRole('alertdialog', { name: 'Remove Ada from Acme?' });
}

describe('a confirmation while its action is pending', () => {
  let finishHeld: (() => void) | null = null;

  afterEach(() => {
    finishHeld?.();
    finishHeld = null;
  });

  test('keeps focus on the busy action, ignores a second Enter and Escape, announces the wait, then shows the failure inside', async () => {
    const held = heldAction();
    finishHeld = held.finish;
    renderWithI18n(<Harness run={held.run} />);
    const dialog = await openFromKeyboard();
    const action = within(dialog).getByRole('button', { name: 'Remove member' });
    action.focus();
    await userEvent.keyboard('{Enter}');

    const busy = await within(dialog).findByRole('button', { name: 'Removing member' });
    expect(busy).toHaveFocus();
    expect(within(dialog).getByRole('status')).toHaveTextContent('Removing member');

    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard('{Escape}');
    expect(held.sent()).toBe(1);
    expect(busy).toHaveFocus();
    expect(screen.getByRole('alertdialog', { name: 'Remove Ada from Acme?' })).toBeVisible();

    held.finish();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "Couldn't remove Ada. Try again.",
    );
    expect(screen.getByRole('alertdialog', { name: 'Remove Ada from Acme?' })).toBeVisible();
  });

  test('keeps Cancel focusable and ignores it while the action runs', async () => {
    const held = heldAction();
    finishHeld = held.finish;
    renderWithI18n(<Harness run={held.run} />);
    const dialog = await openFromKeyboard();
    within(dialog).getByRole('button', { name: 'Remove member' }).focus();
    await userEvent.keyboard('{Enter}');
    await within(dialog).findByRole('button', { name: 'Removing member' });

    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    cancel.focus();
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard(' ');
    expect(cancel).toHaveFocus();
    await waitFor(() =>
      expect(screen.getByRole('alertdialog', { name: 'Remove Ada from Acme?' })).toBeVisible(),
    );
    expect(held.sent()).toBe(1);
  });

  test('shows its failure as one toast as well as inside, and only the line inside is announced', async () => {
    const held = heldAction();
    finishHeld = held.finish;
    renderWithI18n(<Harness run={held.run} />);
    const dialog = await openFromKeyboard();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove member' }));
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await act(async () => held.finish());

    const failure = "Couldn't remove Ada. Try again.";
    expect(within(dialog).getByRole('alert')).toHaveTextContent(failure);
    const tray = page.getByRole('region', { name: 'Notifications' });
    const companion = tray.getByRole('dialog', { name: 'There was a problem' });
    await expect.element(tray.getByText(failure)).toBeVisible();
    expect(tray.getByRole('dialog').elements()).toHaveLength(1);
    const shown = companion.element();
    assert(shown instanceof HTMLElement);
    expect(shown).toHaveAttribute('aria-live', 'off');
    expect(companion.getByText(failure).element().closest('[aria-hidden="true"]')).not.toBeNull();
    expect(companion.getByRole('button').elements()).toEqual([
      companion.getByRole('button', { name: 'Copy message' }).element(),
    ]);
    const trigger = page.getByText('Remove Ada', { exact: true });
    expect(trigger.element().closest('[aria-hidden="true"]')).not.toBeNull();
    expect(tray.element().closest('[aria-hidden="true"]')).toBeNull();
    const action = page.getByRole('button', { name: 'Remove member' });
    expect(action.element()).toHaveFocus();
    await userEvent.keyboard('{F6}');
    expect(action.element()).toHaveFocus();
    const modal = page.getByRole('alertdialog', { name: 'Remove Ada from Acme?' });
    const copy = modal.getByRole('button', { name: 'Copy message' });
    expect(copy.elements()).toHaveLength(1);
    await userEvent.tab({ shift: true });
    await expect.element(modal.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.tab({ shift: true });
    await expect.element(copy).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(copy).toHaveAttribute('data-copy-state', 'copied');
    await expect.element(modal.getByRole('alert')).toHaveTextContent(failure);
    await userEvent.tab();
    await expect.element(modal.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.tab();
    await expect.element(action).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();
    await userEvent.keyboard('{F6}');
    await expect.element(tray).toHaveFocus();
    await userEvent.tab();
    await expect.element(companion).toHaveFocus();
    await swipeNotice(shown, 'text');
    await expect.element(companion).not.toBeInTheDocument();
  });
});

describe('a confirmation width', () => {
  async function openWidth(dialog: ReactElement, title: string): Promise<number> {
    const { unmount } = renderWithI18n(dialog);
    const shown = await screen.findByRole('alertdialog', { name: title });
    const width = shown.offsetWidth;
    unmount();
    return width;
  }

  function confirmation(title: string, size?: 'xl') {
    return (
      <ConfirmationDialog
        open
        onOpenChange={() => undefined}
        title={title}
        action="Confirm"
        destructive={false}
        onConfirm={() => undefined}
        size={size}
      />
    );
  }

  test('stays at the shared alert dialog width by default, and widens only when asked', async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(1280, 800);
    const shared = await openWidth(
      <AlertDialog open>
        <AlertDialogContent>
          <AlertDialogTitle>Plain</AlertDialogTitle>
        </AlertDialogContent>
      </AlertDialog>,
      'Plain',
    );
    expect(await openWidth(confirmation('Default'), 'Default')).toBe(shared);
    expect(await openWidth(confirmation('Wide', 'xl'), 'Wide')).toBeGreaterThan(shared);
  });

  test('never runs past a phone screen, however wide it asks to be', async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(360, 740);
    expect(await openWidth(confirmation('Wide', 'xl'), 'Wide')).toBeLessThan(window.innerWidth);
  });
});
