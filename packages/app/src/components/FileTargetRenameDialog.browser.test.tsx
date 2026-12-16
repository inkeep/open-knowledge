import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FileTargetRenameDialog } from './FileTargetRenameDialog';

afterEach(cleanup);

describe('FileTargetRenameDialog', () => {
  test('shows the requested rename form and saves a valid name', async () => {
    const onOpenChange = vi.fn();
    const onSave = vi.fn();
    renderWithI18n(
      <FileTargetRenameDialog
        currentName="notes.md"
        isFolder={false}
        open
        onOpenChange={onOpenChange}
        onSave={onSave}
      />,
    );

    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Rename' })).toBeTruthy();
    const input = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Name' });
    expect(input.value).toBe('notes.md');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();

    await userEvent.fill(input, 'renamed.md');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onSave).toHaveBeenCalledWith('renamed.md');
  });

  test('keeps save disabled for unchanged or invalid names', async () => {
    renderWithI18n(
      <FileTargetRenameDialog
        currentName="notes.md"
        isFolder={false}
        open
        onOpenChange={() => {}}
        onSave={() => {}}
      />,
    );

    const input = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Name' });
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
    expect(save.disabled).toBe(true);

    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');
    await userEvent.fill(input, 'nested/name.md');
    expect(save.disabled).toBe(true);

    await userEvent.fill(input, 'CON.md');
    expect(save.disabled).toBe(true);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe(status.id);
    expect(status.textContent).toContain('CON.md');
    await userEvent.fill(input, ' .private ');
    expect(status.textContent).toContain('.private.md');
    expect(input.getAttribute('aria-invalid')).toBe('false');
    expect(save.disabled).toBe(false);
    await userEvent.fill(input, 'valid.md');
    expect(status.textContent).toBe('');
    expect(save.disabled).toBe(false);
  });
});
