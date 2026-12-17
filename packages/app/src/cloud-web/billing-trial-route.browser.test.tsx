import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router';
import { screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { clients } from '@/lib/data/clients/installed-clients';
import type {
  SettingsApiFake,
  SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { routeTree } from '@/routeTree.gen';

const WORKSPACE_ID = 'ws_sam';
const BRAIN_ID = '4c8e2a1f-6b3d-4f7a-8e9c-5d1b0a2f3e4c';
const TRIAL_END = '2027-01-01T12:00:00.000Z';
const DURING_TRIAL = new Date('2026-11-02T09:30:00.000Z');
const GB = 1_000_000_000;

function mountBillingPage(
  billing: Exclude<SettingsApiWorkspaceSeed['billing'], undefined>,
  assetsUsedGb: number,
) {
  const router = createRouter({
    routeTree,
    context: {
      get clients() {
        return clients();
      },
    },
    history: createMemoryHistory({ initialEntries: ['/sam/~/settings/billing'] }),
    trailingSlash: 'preserve',
    scrollRestoration: false,
    defaultHashScrollIntoView: false,
    disableGlobalCatchBoundary: true,
  });
  const h = mountSettingsSection(() => <RouterProvider router={router} />, {
    workspaces: [
      {
        workspaceId: WORKSPACE_ID,
        name: 'Sam',
        alias: 'sam',
        role: 'owner',
        kind: 'personal',
        plan: { id: PLAN_IDS.max, name: 'Max', trial: { status: 'active', endsAt: TRIAL_END } },
        billing,
        usageLimits: { documentStorage: 10 * GB, assetStorage: 50 * GB },
      },
    ],
    privateBrains: [
      {
        brainId: BRAIN_ID,
        workspaceId: WORKSPACE_ID,
        storedBytes: { text: GB, files: assetsUsedGb * GB },
      },
    ],
  });
  return { ...h, router };
}

function planCard(): HTMLElement {
  return screen.getByTestId('billing-plan-card');
}

function sidebarPlan(): string {
  return screen.getByTestId('shell-plan-card').textContent ?? '';
}

function calls(fake: SettingsApiFake, operation: Parameters<SettingsApiFake['hold']>[0]) {
  return fake.requests.filter((request) => request.operation === operation).length;
}

async function expectPage(page: {
  readonly plan: string;
  readonly onTrial: boolean;
  readonly sidebar: string;
}) {
  await vi.waitFor(() => {
    const card = within(planCard());
    expect(card.getByRole('heading', { name: page.plan })).toBeTruthy();
    expect(card.queryByRole('region', { name: 'Plan limits' })).toBeNull();
    expect(card.queryByText('Trial') !== null).toBe(page.onTrial);
    expect(sidebarPlan()).toBe(page.sidebar);
  });
}

const ON_MAX_TRIAL = {
  plan: 'Max',
  onTrial: true,
  sidebar: 'Max trial',
};

const ON_CREATOR = {
  plan: 'Creator',
  onTrial: false,
  sidebar: 'Creator',
};

describe('the Billing settings route', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'], now: DURING_TRIAL });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('a cardless personal owner switches between the Max trial and Creator without a reload', async () => {
    const h = mountBillingPage(null, 1);
    await expectPage(ON_MAX_TRIAL);

    await h.user.click(within(planCard()).getByRole('button', { name: 'Change plan' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Change plan' }));
    await h.user.click(dialog.getByRole('button', { name: 'Switch to Creator' }));

    await expectPage(ON_CREATOR);
    expect((await screen.findByText('Switched to Creator.')).getAttribute('role')).toBe('status');
    expect(screen.queryByRole('dialog')).toBeNull();
    const plans = within(screen.getByRole('region', { name: 'Plans' }));
    const max = plans.getByText('Max').closest('li') as HTMLElement;
    expect(within(max).getByText('No card needed')).toBeTruthy();
    expect(within(max).getByText('Free trial until January 1, 2027')).toBeTruthy();

    await h.user.click(within(max).getByRole('button', { name: 'Back to Max trial' }));

    await expectPage(ON_MAX_TRIAL);
    expect(screen.queryByRole('region', { name: 'Plans' })).toBeNull();
    expect(within(planCard()).getByRole('button', { name: 'Change plan' })).toBeTruthy();
    expect(
      (await screen.findByText('Back on the Max trial until January 1, 2027.')).getAttribute(
        'role',
      ),
    ).toBe('status');
    expect(
      h.fake.requests
        .filter((request) => request.operation === 'workspaces.trial.update')
        .map((request) => [request.method, request.body]),
    ).toEqual([
      ['PATCH', { status: 'ended_early' }],
      ['PATCH', { status: 'active' }],
    ]);
    expect(calls(h.fake, 'workspaces.billing.checkout.create')).toBe(0);
    expect(h.router.state.location.pathname).toBe('/sam/~/settings/billing');
  });

  test('a workspace with a card sees storage usage at 90% of its asset limit', async () => {
    mountBillingPage({ status: 'trialing', cancelAt: null }, 45);

    const card = within(await screen.findByTestId('billing-plan-card'));
    const limits = within(await card.findByRole('region', { name: 'Plan limits' }));
    expect(await limits.findByText('Assets 45 GB of 50 GB')).toBeTruthy();
  });
});
