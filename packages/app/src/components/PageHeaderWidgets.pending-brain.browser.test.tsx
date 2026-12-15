import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { __resetFileOpsCapabilityStoreForTests } from '@/lib/file-ops-capability-store';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { PageCoverWidget } from './PageHeaderWidgets';

const HELD = 'Files can be uploaded when setup finishes.';

withAppStylesheet();

afterEach(() => {
  cleanup();
  presentPendingBrain(null);
  resetAppUpdateRequiredForTests();
  __resetFileOpsCapabilityStoreForTests();
});

test('while the Brain is being set up, the cover says uploads wait for setup without an error, and the note goes when setup finishes', async () => {
  presentPendingBrain('brain-being-set-up');
  renderWithI18n(<PageCoverWidget keyName="cover" value="" onCommit={vi.fn()} />);

  expect(screen.getByText(HELD)).toBeVisible();
  expect(screen.getByRole('textbox', { name: 'cover value' })).toHaveAccessibleDescription(HELD);
  const upload = screen.getByRole('button', { name: 'Upload cover' });
  const replace = screen.getByRole('button', { name: 'Replace cover' });
  for (const control of [upload, replace]) {
    expect(control.getAttribute('aria-disabled')).toBe('true');
    expect(control).toHaveAccessibleDescription(HELD);
    expect(getComputedStyle(control).opacity).toBe('0.5');
    await userEvent.click(control, { force: true });
  }
  expect(screen.queryByRole('alert')).toBeNull();

  act(() => presentPendingBrain(null));
  expect(screen.queryByText(HELD)).toBeNull();
  for (const control of [upload, replace]) {
    expect(control.getAttribute('aria-disabled')).toBeNull();
    expect(control).not.toHaveAccessibleDescription(HELD);
  }
  expect(screen.queryByRole('alert')).toBeNull();
});

test('while the Brain is being set up, the read-only cover drops the setup note once the app needs an update', () => {
  presentPendingBrain('brain-being-set-up');
  const onCommit = vi.fn();
  const { rerender } = renderWithI18n(
    <PageCoverWidget keyName="cover" value="" onCommit={onCommit} />,
  );
  expect(screen.getByText(HELD)).toBeVisible();

  act(() => reportAppUpdateRequired({ source: 'client-outdated', appVersion: undefined }));
  rerender(<PageCoverWidget keyName="cover" value="" onCommit={onCommit} readOnly />);
  const field = screen.getByRole('textbox', { name: 'cover value' });
  expect(field).toHaveAttribute('readonly');
  expect(screen.queryByText(HELD)).toBeNull();
  expect(field).not.toHaveAccessibleDescription(HELD);
});
