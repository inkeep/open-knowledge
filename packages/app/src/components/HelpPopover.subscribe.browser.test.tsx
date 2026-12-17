import { CloudServerSchema } from '@inkeep/openknowledge-core/names';
import type { StoredValues } from '@inkeep/openknowledge-core/settings';
import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { PersonalSettingsClient } from '@/lib/data/clients/personal-settings-client';
import { personalSettingsStandIn } from '@/lib/data/clients/personal-settings-stand-in.test-helper';
import { type PersonalSettingsPlace, SettingsRoot } from '@/settings/root/settings-root';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { HelpPopover } from './HelpPopover';

vi.mock('@inkeep/openknowledge-core/utils/github-stars', () => ({
  getGitHubStars: async () => null,
}));

const submitSubscribe = vi.hoisted(() => vi.fn());

vi.mock('@/lib/subscribe', () => ({ submitSubscribe }));

const ACCOUNT = { server: CloudServerSchema.parse(location.origin), accountId: 'user-1' };

beforeEach(() => {
  submitSubscribe.mockReset();
  submitSubscribe.mockResolvedValue({ ok: true });
});

function unused(): never {
  throw new Error('the Help menu has no use for saved themes');
}

async function openHelp(
  person: PersonalSettingsPlace['person'],
  stored: StoredValues = {},
  readAfter?: Promise<void>,
) {
  const standIn = personalSettingsStandIn(stored);
  const change = vi.fn<PersonalSettingsClient['change']>(async (request) => {
    const answer = await standIn.change(
      new Request(location.origin, { method: 'POST', body: JSON.stringify(request) }),
    );
    if (answer instanceof Response) throw new Error('the settings change was refused');
    return answer;
  });
  const read = vi.fn<PersonalSettingsClient['read']>(async () => {
    await readAfter;
    return standIn.read();
  });
  renderWithI18n(
    <TooltipProvider>
      <SettingsRoot
        place={{
          person,
          client: {
            host: 'web',
            read,
            change,
            listThemes: unused,
            createTheme: unused,
            updateTheme: unused,
            deleteTheme: unused,
          },
        }}
      >
        <HelpPopover />
      </SettingsRoot>
    </TooltipProvider>,
  );
  await waitFor(() => expect(read).toHaveBeenCalled());
  if (readAfter === undefined) await read.mock.results[0]?.value;
  await userEvent.click(screen.getByRole('button', { name: 'Resources' }));
  await screen.findByRole('navigation', { name: 'Product updates' });
  return { change };
}

function subscribeRow() {
  return within(screen.getByRole('navigation', { name: 'Product updates' })).queryByRole('button', {
    name: 'Subscribe',
  });
}

async function subscribe() {
  await userEvent.click(screen.getByRole('button', { name: 'Subscribe' }));
  await userEvent.fill(await screen.findByTestId('subscribe-email'), 'reader@example.test');
  await userEvent.click(screen.getByTestId('subscribe-submit'));
}

async function reopenHelp() {
  await userEvent.keyboard('{Escape}');
  await userEvent.keyboard('{Escape}');
  await waitFor(() =>
    expect(screen.queryByRole('navigation', { name: 'Product updates' })).toBeNull(),
  );
  await userEvent.click(screen.getByRole('button', { name: 'Resources' }));
  await screen.findByRole('navigation', { name: 'Product updates' });
}

test('Subscribe closes the menu and opens a dialog whose Cancel returns focus to Resources', async () => {
  await openHelp('device');

  await userEvent.click(screen.getByRole('button', { name: 'Subscribe' }));

  const dialog = await screen.findByRole('dialog', { name: 'Stay in the loop' });
  await waitFor(() =>
    expect(screen.queryByRole('navigation', { name: 'Product updates', hidden: true })).toBeNull(),
  );
  expect(within(dialog).getByRole('textbox', { name: 'Email' })).toBeVisible();

  await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Resources' })),
  );
});

test('subscribing while signed in shows the thanks, records it on the account and stops offering it', async () => {
  const { change } = await openHelp(ACCOUNT);
  expect(subscribeRow()).not.toBeNull();

  await subscribe();

  expect(await screen.findByText("You're subscribed!")).toBeVisible();
  await waitFor(() =>
    expect(change.mock.calls.map(([request]) => request.set)).toEqual([
      { 'emails.subscribedToMarketing': true },
    ]),
  );
  expect(screen.getByText("You're subscribed!")).toBeVisible();

  await reopenHelp();
  expect(subscribeRow()).toBeNull();
});

test('a sign-up confirmed before the account’s settings load is recorded once they do', async () => {
  const settingsLoad = Promise.withResolvers<void>();
  const { change } = await openHelp(ACCOUNT, {}, settingsLoad.promise);

  await subscribe();
  expect(await screen.findByText("You're subscribed!")).toBeVisible();
  expect(change).not.toHaveBeenCalled();

  settingsLoad.resolve();
  await waitFor(() =>
    expect(change.mock.calls.map(([request]) => request.set)).toEqual([
      { 'emails.subscribedToMarketing': true },
    ]),
  );
});

test('an account that already subscribed is not offered it', async () => {
  await openHelp(ACCOUNT, { 'emails.subscribedToMarketing': true });
  await waitFor(() => expect(subscribeRow()).toBeNull());
  expect(screen.getByRole('link', { name: "What's new" })).toBeVisible();
});

test('a sign-up that fails records nothing and stays on offer', async () => {
  submitSubscribe.mockResolvedValue({ ok: false, reason: 'error' });
  const { change } = await openHelp(ACCOUNT);

  await subscribe();

  expect(await screen.findByRole('alert')).toBeVisible();
  expect(change).not.toHaveBeenCalled();
  await reopenHelp();
  expect(subscribeRow()).not.toBeNull();
});

test('subscribing while signed out records nothing on this computer', async () => {
  const { change } = await openHelp('device');

  await subscribe();

  expect(await screen.findByText("You're subscribed!")).toBeVisible();
  await reopenHelp();
  expect(change).not.toHaveBeenCalled();
  expect(subscribeRow()).not.toBeNull();
});
