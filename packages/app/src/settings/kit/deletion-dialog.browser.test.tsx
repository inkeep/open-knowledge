import { I18nProvider } from '@lingui/react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent as pointer } from 'vitest/browser';
import { AlertDialog } from '@/components/ui/base-alert-dialog';
import { TooltipProvider } from '@/components/ui/tooltip';
import { i18n } from '@/lib/i18n';
import { DeletionDialog } from './deletion-dialog';

afterEach(() => vi.restoreAllMocks());

function mountDeletion(name: string) {
  const user = userEvent.setup();
  const onConfirm = vi.fn();
  render(
    <I18nProvider i18n={i18n}>
      <TooltipProvider>
        <AlertDialog defaultOpen>
          <DeletionDialog
            name={name}
            description="This can't be undone."
            actionLabel="Delete project"
            copyLabel="Copy project name"
            pending={false}
            failure={null}
            onConfirm={onConfirm}
          />
        </AlertDialog>
      </TooltipProvider>
    </I18nProvider>,
  );
  return { user, onConfirm };
}

describe('shared deletion confirmation', () => {
  test.for(['Acme <b>Inc</b>', 'Docs</0><0>Prod'])(
    'the name %s is displayed and copied verbatim, and the copied name confirms deletion',
    async (name) => {
      const { user, onConfirm } = mountDeletion(name);
      const clipboardWrite = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
      const dialog = await screen.findByRole('alertdialog', { name: `Delete ${name}?` });
      const copy = within(dialog).getByRole('button', { name: 'Copy project name' });

      await user.click(copy);

      await vi.waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith(name));
      expect(within(dialog).getAllByText(name, { exact: true })).toHaveLength(2);
      const input = within(dialog).getByRole('textbox', { name: `Type ${name} to confirm.` });
      const confirm = within(dialog).getByRole('button', { name: 'Delete project' });
      expect(confirm instanceof HTMLButtonElement && confirm.disabled).toBe(true);
      await user.click(input);
      await user.paste(name);
      expect(confirm instanceof HTMLButtonElement && confirm.disabled).toBe(false);
      await user.click(confirm);
      expect(onConfirm).toHaveBeenCalledOnce();
    },
  );

  test('the visible instruction focuses the input, while the copy button works independently by pointer and keyboard', async () => {
    const { user, onConfirm } = mountDeletion('Docs');
    const clipboardWrite = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete Docs?' });
    const input = within(dialog).getByRole('textbox', { name: 'Type Docs to confirm.' });
    const copy = within(dialog).getByRole('button', { name: 'Copy project name' });
    const prompt = within(dialog).getByText(/^Type/);
    const name = within(prompt).getByText('Docs', { exact: true });

    await vi.waitFor(() => expect(document.activeElement).toBe(input));
    await user.click(copy);
    expect(document.activeElement).toBe(copy);
    await user.click(name);
    expect(document.activeElement).toBe(input);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(copy);
    await user.keyboard('{Enter}');
    await vi.waitFor(() => expect(clipboardWrite).toHaveBeenCalledTimes(2));
    expect(document.activeElement).toBe(copy);
    expect(within(dialog).getByRole('textbox', { name: 'Type Docs to confirm.' })).toBe(input);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  test('the copy button shows beside the name without pointing at it, and a refused copy leaves the name selected with a line under the prompt saying how to copy it by hand', async () => {
    const { user } = mountDeletion('Docs');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new DOMException('Write permission denied.', 'NotAllowedError'),
    );
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete Docs?' });
    const copy = within(dialog).getByRole('button', { name: 'Copy project name' });
    await pointer.hover(within(dialog).getByText("This can't be undone."));
    await vi.waitFor(() => expect(copy.checkVisibility({ opacityProperty: true })).toBe(true));

    await user.click(copy);

    await vi.waitFor(() => expect(window.getSelection()?.toString()).toBe('Docs'));
    expect(document.activeElement).toBe(copy);
    const prompt = within(dialog).getByText(/^Type/);
    const line = prompt.nextElementSibling;
    expect(line).toMatchTextContent(/^Couldn't copy\. Select the text and press .+ to copy it\.$/);
    expect(line?.checkVisibility()).toBe(true);
  });
});
