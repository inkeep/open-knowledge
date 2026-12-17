import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window.test-helper';

const WORKSPACE_ID = 'ws_billing';
const BILLING_PATH = '/acme/~/settings/billing';
const BROWSER_BILLING_URL = `${DESKTOP_CLOUD_SERVER}/~/workspaces/${WORKSPACE_ID}/settings/billing`;
const TRIAL_END = '2099-01-01T00:00:00.000Z';
const MAX_TRIAL = { id: PLAN_IDS.max, name: 'Max', trial: { status: 'active', endsAt: TRIAL_END } };

afterEach(() => {
  cleanup();
  queryClient.clear();
});

async function openBilling(
  role: 'owner' | 'admin',
  billing: Pick<SettingsApiWorkspaceSeed, 'plan' | 'billing'> = {},
) {
  installNotificationsApi();
  const fake = installSettingsApi({
    workspaces: [
      {
        workspaceId: WORKSPACE_ID,
        alias: 'acme',
        name: 'Acme',
        kind: 'personal',
        role,
        plan: billing.plan ?? MAX_TRIAL,
        billing: billing.billing ?? null,
      },
    ],
  });
  onTestFinished(() => fake.uninstall());
  return openDesktopWindow({
    windowKind: 'main',
    startAddress: BILLING_PATH,
    answers: { openExternal: async () => {} },
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerCloud('workspaces.list', () => ({ items: fake.workspaces, nextCursor: null }));
    },
  });
}

test('desktop owners send the checkout link to the selected workspace’s browser Checkout', async () => {
  const opened = await openBilling('owner');
  const link = await screen.findByRole('link', { name: 'Continue with monthly' });

  expect(link).toHaveAccessibleDescription('Opens in your browser');
  expect(link).toHaveAttribute('href', `${BROWSER_BILLING_URL}?checkout=start`);
  expect(screen.getByRole('link', { name: 'Change plan' })).toHaveAttribute(
    'href',
    BROWSER_BILLING_URL,
  );
  await userEvent.click(link);

  expect(opened.bridge.requests.openExternal).toEqual([`${BROWSER_BILLING_URL}?checkout=start`]);
  expect(
    opened.endpoint.requests.filter(
      ({ method, url }) => method === 'POST' && url.pathname.includes('/billing/'),
    ),
  ).toEqual([]);
});

test('desktop owners who choose yearly billing send the checkout link to browser Checkout for a year', async () => {
  const opened = await openBilling('owner');
  await userEvent.click(await screen.findByRole('radio', { name: 'Yearly' }));
  const link = screen.getByRole('link', { name: 'Continue with yearly' });

  expect(link).toHaveAttribute('href', `${BROWSER_BILLING_URL}?checkout=start&interval=year`);
  await userEvent.click(link);

  expect(opened.bridge.requests.openExternal).toEqual([
    `${BROWSER_BILLING_URL}?checkout=start&interval=year`,
  ]);
});

test('desktop admins can read billing details without a browser handoff action', async () => {
  await openBilling('admin');

  expect(await screen.findByText('Only owners can manage billing.')).toBeVisible();
  expect(screen.queryByRole('link', { name: 'Continue with monthly' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Manage billing' })).toBeNull();
});

test('desktop paid owners open web Billing without starting Checkout', async () => {
  const opened = await openBilling('owner', {
    plan: { id: PLAN_IDS.max, name: 'Max', trial: null },
    billing: { status: 'active', cancelAt: null },
  });

  const link = await screen.findByRole('link', { name: 'Manage billing' });
  expect(link).toHaveAttribute('href', BROWSER_BILLING_URL);
  expect(screen.queryByRole('link', { name: 'Continue with monthly' })).toBeNull();
  await userEvent.click(link);
  expect(opened.bridge.requests.openExternal).toEqual([BROWSER_BILLING_URL]);
});

test.each([
  { trial: { status: 'ended_early', endsAt: TRIAL_END }, action: 'Back to Max trial' },
  { trial: null, action: 'Upgrade to Max' },
])('desktop free-plan owners can open web Billing to $action', async ({ trial, action }) => {
  await openBilling('owner', { plan: { id: PLAN_IDS.creator, name: 'Creator', trial } });

  const link = await screen.findByRole('link', { name: action });
  expect(link).toHaveAttribute('href', BROWSER_BILLING_URL);
  expect(screen.queryByRole('link', { name: 'Manage billing' })).toBeNull();
});
