import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FeedbackForm } from './FeedbackForm';

afterEach(() => {
  cleanup();
});

describe('FeedbackForm validation', () => {
  test('sending with no rating marks the rating invalid until a rating is picked', async () => {
    renderWithI18n(<FeedbackForm source="test" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Send' }));

    const ratings = await screen.findByRole('radiogroup', {
      name: 'Rate your experience',
      description: 'Please choose Good or Not great.',
    });
    expect(ratings.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toBe('Please choose Good or Not great.');

    await userEvent.click(screen.getByRole('radio', { name: 'Good' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(ratings.getAttribute('aria-invalid')).not.toBe('true');
  });

  test('sending with an empty shared email focuses the email field and describes it with the error', async () => {
    renderWithI18n(<FeedbackForm source="test" />);
    await userEvent.click(await screen.findByRole('radio', { name: 'Good' }));
    await userEvent.click(screen.getByText('Share your email for followups'));
    expect(
      screen
        .getByRole('checkbox', { name: 'Share your email for followups' })
        .getAttribute('aria-checked'),
    ).toBe('true');
    const email = await screen.findByPlaceholderText('you@company.com');

    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(document.activeElement).toBe(email));
    expect(screen.getByRole('textbox', { description: 'Please enter a valid email.' })).toBe(email);
    expect(email.getAttribute('aria-invalid')).toBe('true');

    await userEvent.type(email, 'x@example.com');
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(email.getAttribute('aria-invalid')).toBe('false');
  });
});
