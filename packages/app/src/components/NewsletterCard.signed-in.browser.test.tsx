import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { ShellAccountSettings } from '@/cloud-web/ShellAccountSettings';
import { endShellAccountSession, knownSignedInAccount } from '@/cloud-web/shell-data';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useProactiveCardsCoordinator } from '@/hooks/use-proactive-cards';
import type { StoredItem } from '@/lib/browser-storage/web-storage';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { resetPageAccountForTests } from '@/lib/page-account';
import {
  createProactiveCardsSession,
  createProactiveCardsStore,
  NEWSLETTER_CARD_DELAY_MS,
} from '@/lib/proactive-cards-store';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CornerCardStack } from './CornerCardStack';
import { HelpPopover } from './HelpPopover';

vi.mock('@inkeep/openknowledge-core/utils/github-stars', () => ({
  getGitHubStars: async () => null,
}));

const submitSubscribe = vi.hoisted(() => vi.fn());

vi.mock('@/lib/subscribe', () => ({ submitSubscribe }));

let installed: SettingsApiFake | undefined;

beforeEach(() => {
  submitSubscribe.mockReset();
  submitSubscribe.mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  toast.clearAll();
  queryClient.clear();
  localStorage.clear();
  resetPageAccountForTests();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
});

function newsletterDueOnThisDevice() {
  const openedAt = Date.now();
  const feedbackShown = openedAt - NEWSLETTER_CARD_DELAY_MS;
  let value: string | null = JSON.stringify({
    signedInHere: true,
    doneAt: { star: feedbackShown, feedback: feedbackShown },
  });
  const item: StoredItem = {
    read: () => value,
    write(next) {
      value = next;
      return true;
    },
    remove() {
      value = null;
      return true;
    },
    watch: () => () => {},
  };
  const store = createProactiveCardsStore(item);
  return { store, session: createProactiveCardsSession(store), now: () => openedAt };
}

type Device = ReturnType<typeof newsletterDueOnThisDevice>;

function Shell({ store, session, now }: Device) {
  useProactiveCardsCoordinator({ brainOpen: true, cardsCanShow: true, store, session, now });
  return (
    <>
      <HelpPopover />
      <CornerCardStack session={session} />
    </>
  );
}

function openApp(fake: SettingsApiFake) {
  installed = fake;
  const device = newsletterDueOnThisDevice();
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <ShellAccountSettings>
          <Shell {...device} />
        </ShellAccountSettings>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return device;
}

const card = page.getByRole('region', { name: 'Stay in the loop', exact: true });
const emailField = card.getByRole('textbox', { name: 'Email address' });
const productUpdates = page.getByRole('navigation', { name: 'Product updates' });

async function recordedSubscription(fake: SettingsApiFake) {
  const { settings } = await fake.accountSettings();
  return settings['emails.subscribedToMarketing'].value;
}

test('a signed-in person who has not subscribed subscribes in one click, and is not asked again', async () => {
  const fake = installSettingsApi();
  openApp(fake);

  await expect.element(card).toBeVisible();
  await expect.element(emailField).toHaveValue(SETTINGS_API_ACCOUNT.email);

  await card.getByRole('button', { name: 'Subscribe' }).click();

  await expect.element(card.getByText('Thanks for subscribing!')).toBeVisible();
  expect(submitSubscribe.mock.calls).toEqual([[SETTINGS_API_ACCOUNT.email, 'post_update_card']]);
  await expect.poll(() => recordedSubscription(fake)).toBe(true);
  await expect.element(card.getByText('Thanks for subscribing!')).toBeVisible();

  await card.getByRole('button', { name: 'Close' }).click();
  await expect.element(card).not.toBeInTheDocument();

  await page.getByRole('button', { name: 'Resources' }).click();
  await expect.element(productUpdates.getByRole('link', { name: "What's new" })).toBeVisible();
  expect(productUpdates.getByRole('button', { name: 'Subscribe' }).elements()).toEqual([]);
});

test('a signed-in person can subscribe a different email, which also counts as subscribing', async () => {
  const fake = installSettingsApi();
  openApp(fake);
  await expect.element(emailField).toHaveValue(SETTINGS_API_ACCOUNT.email);

  await emailField.fill('personal@example.com');
  await card.getByRole('button', { name: 'Subscribe' }).click();

  await expect.element(card.getByText('Thanks for subscribing!')).toBeVisible();
  expect(submitSubscribe.mock.calls).toEqual([['personal@example.com', 'post_update_card']]);
  await expect.poll(() => recordedSubscription(fake)).toBe(true);
});

test('an account that already subscribed never sees the card on a device that has not shown it', async () => {
  const { session, store } = openApp(
    installSettingsApi({ settings: { 'emails.subscribedToMarketing': true } }),
  );

  await waitFor(() => expect(session.decided()).toBe(true));
  expect(session.card()).toBeNull();
  expect(card.elements()).toEqual([]);
  expect(store.getSnapshot().doneAt.newsletter).toBeNull();
});

test('nothing shows until the account’s settings have loaded', async () => {
  const fake = installSettingsApi();
  const settingsRead = fake.hold('me.settings.get');
  const { session } = openApp(fake);

  await settingsRead.reached;
  await waitFor(() => expect(knownSignedInAccount()).toBeDefined());
  expect(session.decided()).toBe(false);
  expect(card.elements()).toEqual([]);

  settingsRead.release();
  await expect.element(card).toBeVisible();
});

test('nothing shows when the account’s settings cannot be read', async () => {
  const fake = installSettingsApi();
  fake.failEvery('me.settings.get', { status: 403 });
  const { session } = openApp(fake);

  await waitFor(() => expect(session.decided()).toBe(true));
  expect(session.card()).toBeNull();
});

test('a sign-up that fails says so, records nothing and can be tried again', async () => {
  submitSubscribe.mockResolvedValueOnce({ ok: false, reason: 'error' });
  const fake = installSettingsApi();
  openApp(fake);
  await expect.element(emailField).toHaveValue(SETTINGS_API_ACCOUNT.email);

  await card.getByRole('button', { name: 'Subscribe' }).click();
  await expect
    .element(card.getByRole('alert'))
    .toHaveTextContent('Something went wrong. Please try again.');
  expect(await recordedSubscription(fake)).toBe(false);

  await card.getByRole('button', { name: 'Subscribe' }).click();
  await expect.element(card.getByText('Thanks for subscribing!')).toBeVisible();
  await expect.poll(() => recordedSubscription(fake)).toBe(true);
});

test('the card goes away once the account has subscribed somewhere else', async () => {
  const fake = installSettingsApi();
  openApp(fake);
  await expect.element(card).toBeVisible();

  await fake.changeAccountSettings({ 'emails.subscribedToMarketing': true });
  await queryClient.refetchQueries({
    predicate: ({ queryKey }) => queryKey.includes('personal-settings'),
  });

  await expect.element(card).not.toBeInTheDocument();
  expect(submitSubscribe).not.toHaveBeenCalled();
});

test('signing out closes the card that was showing', async () => {
  const { session } = openApp(installSettingsApi());
  await expect.element(card).toBeVisible();

  act(() => endShellAccountSession());

  await expect.poll(() => session.card()).toBeNull();
  await expect.element(card).not.toBeInTheDocument();
});
