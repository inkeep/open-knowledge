import type { UninstallBrainRow } from '@inkeep/openknowledge-core';
import { screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { UninstallPickerScreen } from './UninstallPickerScreen';

const BRAINS: readonly UninstallBrainRow[] = [
  { path: '/Users/dev/Notes', open: true, recent: true, running: true },
  { path: '/Users/dev/Work/Team Handbook', open: false, recent: true, running: false },
  { path: '/Users/dev/Personal/Journal', open: false, recent: true, running: false },
];

function renderPicker(brains: readonly UninstallBrainRow[] = BRAINS) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  renderWithI18n(
    <UninstallPickerScreen brains={brains} onConfirm={onConfirm} onCancel={onCancel} />,
  );
  return { onConfirm, onCancel };
}

function checkboxFor(path: string) {
  return page.getByRole('checkbox', { name: `Remove OpenKnowledge from ${path}` });
}

describe('uninstall project picker', () => {
  test('lists every detected project with a single status badge', () => {
    renderPicker();

    expect(screen.getByRole('heading', { name: 'Uninstall OpenKnowledge?' })).toBeDefined();
    expect(screen.getByRole('checkbox', { name: 'Select all' })).toBeDefined();
    expect(screen.getByRole('status').textContent).toBe('0 / 3');
    for (const brain of BRAINS) {
      expect(checkboxFor(brain.path).element()).toBeDefined();
    }

    const badges = screen.getAllByText(/^(active|recent)$/);
    expect(badges.map((el) => el.textContent)).toEqual(['active', 'recent', 'recent']);
  });

  test('nothing is selected until the user picks a project', () => {
    renderPicker();

    expect(screen.getByRole('status').textContent).toBe('0 / 3');
    for (const brain of BRAINS) {
      expect(checkboxFor(brain.path).element().getAttribute('aria-checked')).toBe('false');
    }
  });

  test('the selected count follows what the user ticks and unticks', async () => {
    renderPicker();

    await checkboxFor('/Users/dev/Notes').click();
    expect(screen.getByRole('status').textContent).toBe('1 / 3');

    await checkboxFor('/Users/dev/Personal/Journal').click();
    expect(screen.getByRole('status').textContent).toBe('2 / 3');

    await checkboxFor('/Users/dev/Notes').click();
    expect(screen.getByRole('status').textContent).toBe('1 / 3');
  });

  test('the header checkbox selects every project, then clears them', async () => {
    renderPicker();
    const selectAll = page.getByRole('checkbox', { name: 'Select all' });

    await selectAll.click();
    for (const brain of BRAINS) {
      expect(checkboxFor(brain.path).element().getAttribute('aria-checked')).toBe('true');
    }
    expect(selectAll.element().getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('status').textContent).toBe('3 / 3');

    await selectAll.click();
    for (const brain of BRAINS) {
      expect(checkboxFor(brain.path).element().getAttribute('aria-checked')).toBe('false');
    }
    expect(screen.getByRole('status').textContent).toBe('0 / 3');
  });

  test('the header checkbox is indeterminate when only some projects are ticked', async () => {
    renderPicker();
    const selectAll = page.getByRole('checkbox', { name: 'Select all' });

    await checkboxFor('/Users/dev/Notes').click();
    expect(selectAll.element().getAttribute('aria-checked')).toBe('mixed');
  });

  test('clicking a project row toggles its checkbox', async () => {
    renderPicker();

    await page.getByText('/Users/dev/Work/Team Handbook').click();

    expect(
      checkboxFor('/Users/dev/Work/Team Handbook').element().getAttribute('aria-checked'),
    ).toBe('true');
    expect(screen.getByRole('status').textContent).toBe('1 / 3');
  });

  test('confirming reports the selected indexes in ascending order', async () => {
    const { onConfirm, onCancel } = renderPicker();

    await checkboxFor('/Users/dev/Personal/Journal').click();
    await checkboxFor('/Users/dev/Notes').click();
    await page.getByRole('button', { name: 'Uninstall OpenKnowledge' }).click();

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith([0, 2]);
    expect(onCancel).not.toHaveBeenCalled();
  });

  test('confirming with nothing ticked reports an empty selection, not a cancel', async () => {
    const { onConfirm, onCancel } = renderPicker();

    await page.getByRole('button', { name: 'Uninstall OpenKnowledge' }).click();

    expect(onConfirm).toHaveBeenCalledWith([]);
    expect(onCancel).not.toHaveBeenCalled();
  });

  test('cancelling reports a cancel and never a selection', async () => {
    const { onConfirm, onCancel } = renderPicker();

    await checkboxFor('/Users/dev/Notes').click();
    await page.getByRole('button', { name: 'Cancel' }).click();

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  test('Escape cancels', async () => {
    const { onCancel } = renderPicker();

    await expect.element(page.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');

    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  test('the empty state explains that nothing was detected and can still be confirmed', async () => {
    const { onConfirm } = renderPicker([]);

    expect(screen.getByText('No active or recent OpenKnowledge brains were found.')).toBeDefined();
    expect(screen.queryByRole('checkbox')).toBeNull();

    await page.getByRole('button', { name: 'Uninstall OpenKnowledge' }).click();
    expect(onConfirm).toHaveBeenCalledWith([]);
  });
});
