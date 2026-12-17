import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { installShellClients, showSignedInAccount } from '@/cloud-web/shell-data';
import { contactEmailStore } from '@/lib/contact-email-store';
import { queryClient } from '@/lib/data/query-client';
import {
  endPageAccountChange,
  endPageAccountSession,
  resetPageAccountForTests,
} from '@/lib/page-account';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FeedbackForm } from './FeedbackForm';
import { SubscribeDialog } from './SubscribeForm';

const ACCOUNT_EMAIL = 'reader@example.test';

function signIn(): void {
  installShellClients();
  act(() =>
    showSignedInAccount({
      id: 'reader',
      name: 'Reader',
      email: ACCOUNT_EMAIL,
      image: null,
      imageSource: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      companyDomain: null,
      deactivatedAt: null,
    }),
  );
}

function captureIntakeBodies(path: string, hold?: Promise<void>): unknown[] {
  const bodies: unknown[] = [];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith(path)) return realFetch(input, init);
    bodies.push(JSON.parse(String(init?.body)));
    await hold;
    return new Response(JSON.stringify({ reference: 'OK-SYNTH' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return bodies;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  queryClient.clear();
  endPageAccountChange();
  resetPageAccountForTests();
  localStorage.clear();
  contactEmailStore.syncFromStorage();
});

describe('FeedbackForm with a signed-in account', () => {
  test('sends the account email without asking for one', async () => {
    const bodies = captureIntakeBodies('/api/feedback');
    const onSuccess = vi.fn();
    signIn();
    renderWithI18n(<FeedbackForm source="test" onSuccess={onSuccess} />);
    act(() => contactEmailStore.remember('earlier@example.test'));

    await userEvent.click(await screen.findByRole('radio', { name: 'Good' }));
    expect(screen.queryByRole('checkbox', { name: 'Share your email for followups' })).toBeNull();
    expect(screen.queryByPlaceholderText('you@company.com')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ email: ACCOUNT_EMAIL, rating: 'positive' });
    expect(contactEmailStore.getSnapshot().email).toBe('earlier@example.test');
  });

  test('signed out, it still offers to share an email and sends none unless asked', async () => {
    const bodies = captureIntakeBodies('/api/feedback');
    renderWithI18n(<FeedbackForm source="test" />);

    await userEvent.click(await screen.findByRole('radio', { name: 'Good' }));
    expect(screen.getByRole('checkbox', { name: 'Share your email for followups' })).not.toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).not.toHaveProperty('email');
  });
});

describe('SubscribeDialog with a signed-in account', () => {
  test('fills in the account email and subscribes with it', async () => {
    const bodies = captureIntakeBodies('/api/subscribe');
    signIn();
    renderWithI18n(<SubscribeDialog open onOpenChange={() => {}} source="resources_menu" />);

    const input = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Email' });
    await waitFor(() => expect(input.value).toBe(ACCOUNT_EMAIL));

    await userEvent.click(screen.getByRole('button', { name: 'Subscribe' }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ email: ACCOUNT_EMAIL });
  });

  test('an account email that arrives during a held request keeps the typed address and the pending submit', async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const bodies = captureIntakeBodies('/api/subscribe', held);
    renderWithI18n(<SubscribeDialog open onOpenChange={() => {}} source="resources_menu" />);

    const input = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Email' });
    await userEvent.type(input, 'typed@example.test');
    const submit = screen.getByTestId('subscribe-submit');
    await userEvent.click(submit);
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(submit.hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(true);

    signIn();

    expect(submit.hasAttribute('disabled')).toBe(true);
    expect(input.value).toBe('typed@example.test');
    release();
    expect(await screen.findByText(/Watch your inbox/i)).not.toBeNull();
    expect(bodies).toEqual([{ email: 'typed@example.test', source: 'resources_menu' }]);
  });

  test('an untouched account email clears when the session ends, and a typed address stays', async () => {
    signIn();
    renderWithI18n(<SubscribeDialog open onOpenChange={() => {}} source="resources_menu" />);
    const input = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Email' });
    await waitFor(() => expect(input.value).toBe(ACCOUNT_EMAIL));

    act(() => {
      endPageAccountSession();
    });

    await waitFor(() => expect(input.value).toBe(''));
    cleanup();
    endPageAccountChange();
    resetPageAccountForTests();

    signIn();
    renderWithI18n(<SubscribeDialog open onOpenChange={() => {}} source="resources_menu" />);
    const second = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Email' });
    await waitFor(() => expect(second.value).toBe(ACCOUNT_EMAIL));
    await userEvent.clear(second);
    await userEvent.type(second, 'typed@example.test');

    act(() => {
      endPageAccountSession();
    });

    expect(second.value).toBe('typed@example.test');
  });

  test('an account email that fills the field clears the error from an earlier empty submit', async () => {
    renderWithI18n(<SubscribeDialog open onOpenChange={() => {}} source="resources_menu" />);
    const input = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Email' });
    await userEvent.click(screen.getByTestId('subscribe-submit'));
    expect(await screen.findByRole('alert')).not.toBeNull();
    expect(input.getAttribute('aria-invalid')).toBe('true');

    signIn();

    await waitFor(() => expect(input.value).toBe(ACCOUNT_EMAIL));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(input.getAttribute('aria-invalid')).not.toBe('true');
  });

  test('signed out, the email field starts empty', async () => {
    renderWithI18n(<SubscribeDialog open onOpenChange={() => {}} source="resources_menu" />);

    const input = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Email' });
    expect(input.value).toBe('');
  });
});
