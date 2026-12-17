import { screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SubscribeDialog } from './SubscribeForm';

const submitSubscribe = vi.hoisted(() => vi.fn());

vi.mock('@/lib/subscribe', () => ({ submitSubscribe }));

beforeEach(() => {
  submitSubscribe.mockReset();
  submitSubscribe.mockResolvedValue({ ok: true });
});

function ControlledDialog({ onSuccess }: { onSuccess?: () => void }) {
  const [open, setOpen] = useState(true);
  return (
    <SubscribeDialog
      open={open}
      onOpenChange={setOpen}
      source="resources_menu"
      onSuccess={onSuccess}
    />
  );
}

function renderDialog(onSuccess?: () => void) {
  renderWithI18n(<ControlledDialog onSuccess={onSuccess} />);
}

async function submit(email: string) {
  await userEvent.fill(await screen.findByTestId('subscribe-email'), email);
  await userEvent.click(screen.getByTestId('subscribe-submit'));
}

describe('SubscribeDialog', () => {
  test('rejects an invalid email before hitting the network', async () => {
    renderDialog();
    await submit('not-an-email');

    expect(await screen.findByRole('alert')).toBeVisible();
    expect(submitSubscribe).not.toHaveBeenCalled();
  });

  test('submits a valid email, shows the thanks and moves focus to it', async () => {
    const onSuccess = vi.fn();
    renderDialog(onSuccess);

    await submit('someone@example.com');

    await waitFor(() =>
      expect(submitSubscribe).toHaveBeenCalledWith('someone@example.com', 'resources_menu'),
    );
    expect(onSuccess).toHaveBeenCalledTimes(1);
    const thanks = await screen.findByRole('heading', { name: "You're subscribed!" });
    expect(screen.getByText(/Watch your inbox/i)).toBeVisible();
    expect(screen.queryByTestId('subscribe-email')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(thanks));

    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  test('pressing Enter in the email field subscribes', async () => {
    renderDialog();

    await userEvent.fill(
      await screen.findByRole('textbox', { name: 'Email' }),
      'someone@example.com',
    );
    await userEvent.keyboard('{Enter}');

    await waitFor(() =>
      expect(submitSubscribe).toHaveBeenCalledWith('someone@example.com', 'resources_menu'),
    );
    expect(await screen.findByRole('heading', { name: "You're subscribed!" })).toBeVisible();
  });

  test('surfaces a server failure as a retryable alert, no thanks', async () => {
    submitSubscribe.mockResolvedValue({ ok: false, reason: 'error' });
    renderDialog();

    await submit('someone@example.com');

    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.getByTestId('subscribe-email')).toBeVisible();
    expect(screen.queryByText(/Watch your inbox/i)).toBeNull();
  });

  test('maps reason "invalid" to the field-level email error, no thanks', async () => {
    submitSubscribe.mockResolvedValue({ ok: false, reason: 'invalid' });
    renderDialog();

    await submit('someone@example.com');

    expect(await screen.findByText(/Please enter a valid email address/i)).toBeVisible();
    expect(screen.getByTestId('subscribe-email')).toBeVisible();
    expect(screen.queryByText(/Watch your inbox/i)).toBeNull();
  });

  test('maps reason "unavailable" to its distinct message, no thanks', async () => {
    submitSubscribe.mockResolvedValue({ ok: false, reason: 'unavailable' });
    renderDialog();

    await submit('someone@example.com');

    expect(await screen.findByText(/Subscriptions aren't available right now/i)).toBeVisible();
    expect(screen.getByTestId('subscribe-email')).toBeVisible();
    expect(screen.queryByText(/Watch your inbox/i)).toBeNull();
  });
});
