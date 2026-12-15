import { screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { showTabSessionRestoreRecoveryNotice } from './tab-session-restore-recovery-notice';

const NOTICE_TEXT = /last open document couldn't be restored/i;

afterEach(() => {
  toast.clearAll();
});

describe('showTabSessionRestoreRecoveryNotice', () => {
  test('tells the user the last document could not be restored', async () => {
    renderWithI18n(<BaseToaster />);

    showTabSessionRestoreRecoveryNotice();

    expect((await screen.findByText(NOTICE_TEXT)).textContent).toMatch(NOTICE_TEXT);
  });

  test('does not veil the app it just recovered', async () => {
    renderWithI18n(
      <>
        <BaseToaster />
        <a href="/somewhere">Underneath</a>
      </>,
    );

    showTabSessionRestoreRecoveryNotice();
    await screen.findByText(NOTICE_TEXT);

    expect(screen.getByRole('link', { name: 'Underneath' })).toBeTruthy();
    expect(document.querySelector('[aria-modal="true"]')).toBeNull();
  });

  test('can be dismissed', async () => {
    renderWithI18n(<BaseToaster />);

    showTabSessionRestoreRecoveryNotice();
    await userEvent.click(await screen.findByRole('button', { name: /close toast/i }));

    await waitFor(() => {
      expect(screen.queryByText(NOTICE_TEXT)).toBeNull();
    });
  });

  test('a second recovery replaces the notice rather than stacking another', async () => {
    renderWithI18n(<BaseToaster />);

    showTabSessionRestoreRecoveryNotice();
    await screen.findByText(NOTICE_TEXT);
    showTabSessionRestoreRecoveryNotice();

    await waitFor(() => {
      expect(screen.getAllByText(NOTICE_TEXT)).toHaveLength(1);
    });
  });
});
