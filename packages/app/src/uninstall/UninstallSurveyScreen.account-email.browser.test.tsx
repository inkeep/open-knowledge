import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { UninstallSurveyScreen } from './UninstallSurveyScreen';

const ACCOUNT_EMAIL = 'reader@example.test';

function renderSignedInSurvey() {
  const onSend = vi.fn();
  renderWithI18n(
    <UninstallSurveyScreen accountEmail={ACCOUNT_EMAIL} onSend={onSend} onSkip={() => {}} />,
  );
  return { onSend };
}

afterEach(() => {
  cleanup();
});

describe('uninstall survey with a signed-in account', () => {
  test('never asks for an email and sends the account email with the answers', async () => {
    const { onSend } = renderSignedInSurvey();

    await userEvent.click(await screen.findByRole('radio', { name: 'Something else' }));
    expect(screen.queryByRole('checkbox', { name: 'Let us follow up by email' })).toBeNull();
    expect(screen.queryByLabelText('Email address')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Send & continue' }));

    expect(onSend).toHaveBeenCalledWith({ reason: 'other', email: ACCOUNT_EMAIL });
  });

  test('sending with nothing answered does not send the account email alone', async () => {
    const { onSend } = renderSignedInSurvey();

    await userEvent.click(await screen.findByRole('button', { name: 'Send & continue' }));

    expect(onSend).toHaveBeenCalledWith({});
  });
});
