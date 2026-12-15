import { I18nProvider } from '@lingui/react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { BrainAccountRecoveryDialog } from '@/components/cloud/BrainAccountRecoveryDialog';
import { reportPageAccountChanged, useAccountSessionEnded } from '@/lib/brain-session-ended';
import { i18n } from '@/lib/i18n';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { ShellSignedOutAlert } from './ShellSignedOutNotice';
import { endShellAccountSession } from './shell-data';

beforeEach(() => {
  startPageSessionAfresh();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

describe('after the account session ends, the page stays bound to its account', () => {
  test('an account change reported after the session ended opens the account-changed dialog over the signed-out notice, and its Reload reloads the page', async () => {
    const navigations = catchPageNavigations();
    function SignedOutNotice() {
      return useAccountSessionEnded() ? <ShellSignedOutAlert /> : null;
    }
    render(
      <I18nProvider i18n={i18n}>
        <SignedOutNotice />
        <BrainAccountRecoveryDialog />
      </I18nProvider>,
    );

    act(() => endShellAccountSession());
    const notice = screen.getByTestId('shell-signed-out-notice');
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => reportPageAccountChanged());

    const dialog = await screen.findByRole('dialog', { name: 'Your account changed' });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    expect(notice.isConnected).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reload' }));
    await waitFor(() =>
      expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['reload']),
    );
  });
});
