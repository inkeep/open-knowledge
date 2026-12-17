import type { UninstallNoticeScreen as UninstallNoticeSpec } from '@inkeep/openknowledge-core/uninstall-bridge';
import { screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { UninstallNoticeScreen } from './UninstallNoticeScreen';

const CONFIRM_NOTICE: UninstallNoticeSpec = {
  title: 'Uninstall OpenKnowledge?',
  paragraphs: [
    'This removes OpenKnowledge’s settings and integrations from your Mac, but keeps your markdown content, SQLite projects and authored skills.',
    'OpenKnowledge will quit before cleanup starts. A dialog will show the result and help you remove the app itself.',
  ],
  confirmLabel: 'Uninstall OpenKnowledge',
  cancelLabel: 'Cancel',
  danger: true,
};

const FAILURE_NOTICE: UninstallNoticeSpec = {
  title: 'Cleanup didn’t finish',
  paragraphs: ['Some files may not have been removed — details below.'],
  log: 'Folder cleanup failed for /Users/dev/Notes\nGlobal cleanup skipped because folder cleanup failed.\nUninstall exit code: 1',
  footnote: 'Also saved to /Users/dev/Library/Logs/OpenKnowledge/uninstall.log',
  confirmLabel: 'Continue',
};

function renderNotice(notice: UninstallNoticeSpec) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  const onRevealLog = vi.fn();
  renderWithI18n(
    <UninstallNoticeScreen
      notice={notice}
      onConfirm={onConfirm}
      onCancel={onCancel}
      onRevealLog={onRevealLog}
    />,
  );
  return { onConfirm, onCancel, onRevealLog };
}

describe('uninstall notice screen', () => {
  test('shows the confirm question with both answers', async () => {
    const { onConfirm, onCancel } = renderNotice(CONFIRM_NOTICE);

    expect(screen.getByRole('alertdialog', { name: 'Uninstall OpenKnowledge?' })).toBeDefined();
    for (const paragraph of CONFIRM_NOTICE.paragraphs) {
      expect(screen.getByText(paragraph)).toBeDefined();
    }

    await page.getByRole('button', { name: 'Uninstall OpenKnowledge' }).click();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  test('cancel holds focus on the two-button notice so Return cannot uninstall', async () => {
    const { onConfirm, onCancel } = renderNotice(CONFIRM_NOTICE);

    await expect.element(page.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  test('confirm holds focus on a single-button notice, where there is nothing else to choose', () => {
    renderNotice(FAILURE_NOTICE);

    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Continue' }));
  });

  test('Escape cancels a two-button notice', async () => {
    const { onConfirm, onCancel } = renderNotice(CONFIRM_NOTICE);

    await userEvent.keyboard('{Escape}');

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  test('Escape confirms a single-button notice', async () => {
    const { onConfirm, onCancel } = renderNotice(FAILURE_NOTICE);

    await userEvent.keyboard('{Escape}');

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  test('shows the cleanup detail and where the full log was written', () => {
    renderNotice(FAILURE_NOTICE);

    expect(screen.getByText('Some files may not have been removed — details below.')).toBeDefined();
    expect(
      screen.getByText('Also saved to /Users/dev/Library/Logs/OpenKnowledge/uninstall.log'),
    ).toBeDefined();

    const log = screen.getByRole('region', { name: 'Cleanup log' });
    expect(log.textContent).toContain('Global cleanup skipped because folder cleanup failed.');
    expect(log.getAttribute('tabindex')).toBe('0');
  });
});

const SUCCESS_NOTICE = {
  title: 'OpenKnowledge files were removed',
  subtitle: "Almost done. Here's what happened and what's left.",
  paragraphs: [],
  checklist: [
    {
      label: 'Kept your content',
      detail: 'Markdown files, SQLite projects and authored skills were left untouched.',
      done: true,
    },
    {
      label: 'Removed OpenKnowledge files',
      detail: 'Settings and integrations were cleaned up.',
      done: true,
    },
    {
      label: 'Move OpenKnowledge.app to the Trash',
      detail: 'Reveal in Finder shows the app so you can drag it to the Trash.',
      done: false,
    },
  ],
  logRevealLabel: 'Cleanup log',
  confirmLabel: 'Reveal in Finder',
};

test('shows completed cleanup and the remaining app removal step with separate actions', async () => {
  const { onConfirm, onRevealLog } = renderNotice(SUCCESS_NOTICE);
  expect(screen.getByText(SUCCESS_NOTICE.subtitle)).toBeDefined();
  const items = screen.getAllByRole('listitem');
  expect(items).toHaveLength(3);
  expect(items[0]?.textContent).toContain('Done.');
  expect(items[1]?.textContent).toContain('Done.');
  expect(items[2]?.textContent).toContain('To do.');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reveal in Finder' }));
  await page.getByRole('button', { name: 'Cleanup log' }).click();
  expect(onRevealLog).toHaveBeenCalledTimes(1);
  expect(onConfirm).not.toHaveBeenCalled();
});

test('dismisses a completion notice on Escape without revealing the app', async () => {
  const { onConfirm, onCancel } = renderNotice(SUCCESS_NOTICE);
  await userEvent.keyboard('{Escape}');
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(onConfirm).not.toHaveBeenCalled();
});

test('keeps an inline failure log reachable by keyboard', async () => {
  renderNotice(FAILURE_NOTICE);
  await expect
    .element(page.getByRole('button', { name: FAILURE_NOTICE.confirmLabel }))
    .toHaveFocus();
  await userEvent.tab({ shift: true });
  expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Cleanup log' }));
});

test('announces the completion subtitle as part of the modal description', () => {
  renderNotice(SUCCESS_NOTICE);
  const dialog = screen.getByRole('alertdialog');
  const description = dialog
    .getAttribute('aria-describedby')
    ?.split(' ')
    .map((id) => document.getElementById(id)?.textContent)
    .join(' ');
  expect(description).toContain(SUCCESS_NOTICE.subtitle);
  expect(dialog.getAttribute('aria-modal')).toBe('true');
});

test('wraps focus from the first and last control in the failure notice', async () => {
  renderNotice(FAILURE_NOTICE);
  const log = screen.getByRole('region', { name: 'Cleanup log' });
  const confirm = screen.getByRole('button', { name: FAILURE_NOTICE.confirmLabel });
  confirm.focus();
  await userEvent.tab();
  expect(document.activeElement).toBe(log);
  await userEvent.tab({ shift: true });
  expect(document.activeElement).toBe(confirm);
});
