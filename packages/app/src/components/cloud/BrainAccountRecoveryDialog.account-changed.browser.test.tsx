import { I18nProvider } from '@lingui/react';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, expect, test } from 'vitest';
import { reportBrainAccountChanged } from '@/lib/brain-session-ended';
import { i18n } from '@/lib/i18n';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { BrainAccountRecoveryDialog } from './BrainAccountRecoveryDialog';

beforeEach(() => {
  startPageSessionAfresh();
});

test('on a settings page the account-changed dialog says only to reload', () => {
  render(
    <I18nProvider i18n={i18n}>
      <BrainAccountRecoveryDialog settingsPage />
    </I18nProvider>,
  );
  act(() => reportBrainAccountChanged());
  expect(
    screen.getByRole('dialog', {
      name: 'Your account changed',
      description: 'Reload to continue with the signed-in account.',
    }),
  ).toBeDefined();
});

test('on a document page the account-changed dialog also says pending edits stay saved for the original account', () => {
  render(
    <I18nProvider i18n={i18n}>
      <BrainAccountRecoveryDialog />
    </I18nProvider>,
  );
  act(() => reportBrainAccountChanged());
  expect(
    screen.getByRole('dialog', {
      name: 'Your account changed',
      description:
        'Reload to continue with the signed-in account. Your pending edits will stay saved for the original account.',
    }),
  ).toBeDefined();
});
