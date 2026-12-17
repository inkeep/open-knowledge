import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router';
import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { OFFERED_PLANS_WITHOUT_BILLING, PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { routeTree } from '@/routeTree.gen';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';

const TRIAL_PLAN = {
  id: PLAN_IDS.teamsPro,
  name: 'Teams Pro',
  trial: { status: 'active', endsAt: '2027-01-01T12:00:00.000Z' },
};
const CHECKOUT_HANDOFF = '/~/workspaces/ws_acme/settings/billing?checkout=start';

beforeEach(startPageSessionAfresh);

function mountShellAt(
  path: string,
  role: 'owner' | 'admin' | 'member',
  options: {
    readonly withoutBilling?: boolean;
    readonly planListFails?: boolean;
    readonly signedOut?: boolean;
    readonly subscribed?: boolean;
  } = {},
) {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    trailingSlash: 'preserve',
    scrollRestoration: false,
    defaultHashScrollIntoView: false,
    disableGlobalCatchBoundary: true,
  });
  const h = mountSettingsSection(() => <RouterProvider router={router} />, {
    ...(options.signedOut === true ? { account: null } : {}),
    ...(options.withoutBilling === true
      ? { plans: OFFERED_PLANS_WITHOUT_BILLING, trialOffers: [] }
      : {}),
    workspaces: [
      {
        workspaceId: 'ws_acme',
        name: 'Acme',
        alias: 'acme',
        role,
        kind: 'team',
        plan: TRIAL_PLAN,
        ...(options.subscribed === true ? { billing: { status: 'trialing', cancelAt: null } } : {}),
      },
    ],
  });
  if (options.planListFails === true)
    for (let failure = 0; failure < 3; failure += 1) h.fake.failNext('plans.list', { status: 503 });
  return { ...h, router };
}

function workspaceReads(fake: SettingsApiFake) {
  return fake.requests.filter(
    (request) =>
      request.operation === 'workspaces.get' && request.params.includeUsage === undefined,
  ).length;
}

function checkouts(fake: SettingsApiFake) {
  return fake.requests.filter(
    (request) => request.operation === 'workspaces.billing.checkout.create',
  );
}

describe('the desktop handoff to browser Checkout', () => {
  test('an owner creates one Checkout session and goes straight to Stripe', async () => {
    const navigations = recordDocumentNavigations();
    const h = mountShellAt(CHECKOUT_HANDOFF, 'owner');

    await vi.waitFor(() =>
      expect(navigations.all).toEqual([{ type: 'replace', url: h.fake.sessionUrls.checkout }]),
    );
    expect(checkouts(h.fake)).toEqual([
      expect.objectContaining({ params: { workspaceId: 'ws_acme' } }),
    ]);
    await vi.waitFor(() => expect(h.router.state.location.href).toBe('/acme/~/settings/billing'));
    expect(screen.queryByText('Confirming your payment')).toBeNull();
  });

  test('an owner handed off to Checkout for a year gets a yearly Checkout session', async () => {
    const navigations = recordDocumentNavigations();
    const h = mountShellAt(`${CHECKOUT_HANDOFF}&interval=year`, 'owner');

    await vi.waitFor(() =>
      expect(navigations.all).toEqual([{ type: 'replace', url: h.fake.sessionUrls.checkout }]),
    );
    expect(checkouts(h.fake).map(({ body }) => body)).toEqual([{ interval: 'year' }]);
    await vi.waitFor(() => expect(h.router.state.location.href).toBe('/acme/~/settings/billing'));
  });

  test('sign-in preserves the handoff and creates no Checkout session while signed out', async () => {
    const navigations = recordDocumentNavigations();
    const h = mountShellAt(CHECKOUT_HANDOFF, 'owner', { signedOut: true });

    await vi.waitFor(() => expect(navigations.urls()).toHaveLength(1));
    const signIn = new URL(navigations.urls()[0] ?? '');
    expect(signIn.pathname).toBe('/welcome');
    expect(signIn.searchParams.get('mode')).toBe('login');
    expect(signIn.searchParams.get('next')).toBe(CHECKOUT_HANDOFF);
    expect(checkouts(h.fake)).toEqual([]);
  });

  test('an administrator lands on read-only Billing without creating Checkout', async () => {
    const navigations = recordDocumentNavigations();
    const h = mountShellAt(CHECKOUT_HANDOFF, 'admin');

    expect(await screen.findByText('Only owners can manage billing.')).toBeVisible();
    await vi.waitFor(() => expect(h.router.state.location.href).toBe('/acme/~/settings/billing'));
    expect(checkouts(h.fake)).toEqual([]);
    expect(navigations.urls()).toEqual([]);
  });

  test('a subscribed owner opens regular Billing without starting a new Checkout', async () => {
    const navigations = recordDocumentNavigations();
    const h = mountShellAt(CHECKOUT_HANDOFF, 'owner', { subscribed: true });

    expect(await screen.findByRole('button', { name: 'Manage billing' })).toBeVisible();
    await vi.waitFor(() => expect(h.router.state.location.href).toBe('/acme/~/settings/billing'));
    expect(checkouts(h.fake)).toEqual([]);
    expect(navigations.all).toEqual([]);
  });

  test('after an automatic Checkout fails, manual retry stays on Billing until Stripe is ready', async () => {
    const navigations = recordDocumentNavigations();
    const h = mountShellAt(CHECKOUT_HANDOFF, 'owner');
    h.fake.failNext('workspaces.billing.checkout.create', { status: 503 });

    const addCard = await screen.findByRole('button', { name: 'Continue with monthly' });
    expect(screen.getAllByText("Couldn't open Stripe. Try again.").length).toBeGreaterThan(0);
    expect(h.router.state.location.href).toBe('/acme/~/settings/billing');
    expect(checkouts(h.fake)).toHaveLength(1);
    expect(navigations.urls()).toEqual([]);

    const pending = h.fake.hold('workspaces.billing.checkout.create');
    try {
      await userEvent.click(addCard);
      await pending.reached;
      await vi.waitFor(() => expect(addCard).toHaveAttribute('aria-busy', 'true'));
      expect(screen.getByRole('button', { name: 'Continue with monthly' })).toBe(addCard);
      expect(addCard).toHaveAttribute('aria-disabled', 'true');
      expect(addCard).toHaveFocus();
    } finally {
      pending.release();
    }

    await vi.waitFor(() =>
      expect(navigations.all).toEqual([{ type: 'push', url: h.fake.sessionUrls.checkout }]),
    );
    expect(checkouts(h.fake)).toHaveLength(2);
  });
});

describe('the Stripe return through the real settings route', () => {
  test('an owner keeps the Checkout return long enough to confirm it, then the address drops it', async () => {
    const h = mountShellAt('/acme/~/settings/billing?checkout=success', 'owner');

    await vi.waitFor(() => expect(workspaceReads(h.fake)).toBeGreaterThan(1), { timeout: 10_000 });
    await vi.waitFor(() => expect(h.router.state.location.searchStr).toBe(''));
    expect(h.router.state.location.pathname).toBe('/acme/~/settings/billing');
    expect(await screen.findByRole('button', { name: 'Continue with monthly' })).toBeTruthy();
  });

  test('an owner back from a Checkout priced for another seat count is told nothing was charged, and the address drops the return', async () => {
    const h = mountShellAt('/acme/~/settings/billing?checkout=cancelled&seats=2', 'owner');
    const stopped =
      'Nothing was charged. Someone joined or left this workspace while you were paying.';

    const notice = (await screen.findByText(stopped, undefined, { timeout: 10_000 })).closest(
      '[role="status"]',
    );
    expect(notice?.textContent).toBe(`${stopped}Add a card to pay for 1 seat.`);
    await vi.waitFor(() => expect(h.router.state.location.searchStr).toBe(''));
    expect(screen.getByText(stopped).closest('[role="status"]')).toBe(notice);
    expect(screen.getByRole('button', { name: 'Continue with monthly' })).toBeTruthy();
  });

  test('an administrator reads Billing without confirming a payment, and the address drops the return', async () => {
    const h = mountShellAt('/acme/~/settings/billing?checkout=success', 'admin');

    expect(
      await screen.findByText('Only owners can manage billing.', undefined, { timeout: 10_000 }),
    ).toBeTruthy();
    await vi.waitFor(() => expect(h.router.state.location.searchStr).toBe(''));
    expect(screen.queryByText('Confirming your payment')).toBeNull();
  });

  test('a member sees Billing refused where they opened it, without the return parameters', async () => {
    const h = mountShellAt('/acme/~/settings/billing?checkout=success', 'member');

    expect(
      await screen.findByText("You don't have access to this page", undefined, {
        timeout: 10_000,
      }),
    ).toBeTruthy();
    expect(
      screen.getByText(
        (_, element) =>
          element?.textContent ===
          "Your role in Acme doesn't include this page. Ask an owner or admin if you need it.",
      ),
    ).toBeTruthy();
    expect(h.router.state.location.pathname).toBe('/acme/~/settings/billing');
    expect(h.router.state.location.searchStr).toBe('');
    const recovery = await screen.findByRole('link', { name: 'Go to Home' });
    await expect.element(recovery).toHaveAttribute('href', '/acme');
    expect(recovery.getAttribute('aria-current')).toBeNull();
  });

  test('an owner whose plan list failed to load still confirms the Checkout return', async () => {
    const h = mountShellAt('/acme/~/settings/billing?checkout=success', 'owner', {
      planListFails: true,
    });

    await vi.waitFor(() => expect(workspaceReads(h.fake)).toBeGreaterThan(1), { timeout: 10_000 });
    expect(h.router.state.location.pathname).toBe('/acme/~/settings/billing');
  });

  test('a deployment without billing has no Billing section, so the return lands on General', async () => {
    const h = mountShellAt('/acme/~/settings/billing?checkout=success', 'owner', {
      withoutBilling: true,
    });

    await vi.waitFor(
      () => expect(h.router.state.location.pathname).toBe('/acme/~/settings/general'),
      { timeout: 10_000 },
    );
  });
});
