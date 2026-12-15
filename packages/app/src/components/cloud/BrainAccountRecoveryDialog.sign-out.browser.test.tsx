import { act, screen, waitFor } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { ShellSignedOutAlert } from '@/cloud-web/ShellSignedOutNotice';
import { recheckShellAccountSession } from '@/cloud-web/shell-data';
import {
  beginBrainSessionSignOut,
  brainAccountChangePending,
  keepPageWhenAccountSessionEnds,
  registerBrainSessionRecovery,
  reportAccountSignOutMessage,
  useAccountSessionEnded,
} from '@/lib/brain-session-ended';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { BrainAccountRecoveryDialog } from './BrainAccountRecoveryDialog';

function SignedOutNotice() {
  return useAccountSessionEnded() ? <ShellSignedOutAlert /> : null;
}

test('a sign-out save closes into the signed-out notice without ever claiming the account changed', async () => {
  const api = installSettingsApi();
  onTestFinished(() => api.uninstall());
  api.failNext('me.get', { status: 401 });
  const save = Promise.withResolvers<void>();
  onTestFinished(registerBrainSessionRecovery({ save: () => save.promise, resume: () => {} }));
  keepPageWhenAccountSessionEnds(recheckShellAccountSession);
  const navigations = recordDocumentNavigations();
  renderWithI18n(
    <>
      <SignedOutNotice />
      <BrainAccountRecoveryDialog />
    </>,
  );
  const titles = new Set<string>();
  const observer = new MutationObserver(() => {
    for (const title of document.querySelectorAll('[data-slot="dialog-title"]'))
      titles.add(title.textContent ?? '');
  });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  onTestFinished(() => observer.disconnect());

  act(() => {
    beginBrainSessionSignOut();
    reportAccountSignOutMessage('/team/wiki', async () => {});
  });
  await screen.findByRole('dialog', { name: 'Saving your edits' });
  expect(brainAccountChangePending()).toBe(false);
  await act(async () => save.resolve());
  await screen.findByTestId('shell-signed-out-notice');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  expect(titles).toContain('Saving your edits');
  expect(titles).not.toContain('Your account changed');
  expect(brainAccountChangePending()).toBe(false);
  expect(navigations.all).toEqual([]);
  expect(screen.getByRole('button', { name: 'Sign in again' })).toBeDefined();
});
