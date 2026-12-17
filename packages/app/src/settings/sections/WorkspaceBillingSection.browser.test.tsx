import { refusalData } from '@inkeep/openknowledge-core/public-api';
import { act, screen, within } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { Button } from '@/components/ui/base-button';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { managesWorkspaceBilling } from '@/lib/data/settings-access';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiFailure,
  type SettingsApiFake,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { type SettingsLayerScope, settingsKeys, workspaceReads } from '@/lib/data/settings-keys';
import { workspaceListReadOptions, workspaceUsageReadOptions } from '@/lib/data/settings-reads';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import type { OfferedPlan } from '@/lib/plan-offers';
import {
  CREATOR_PLAN,
  MAX_PLAN,
  PLAN_IDS,
  TEAMS_PRO_PLAN,
  withoutBilling,
} from '@/lib/plan-offers.test-helper';
import {
  applyTheme,
  THEME_CASES,
  withAppStylesheet,
} from '../../../tests/foundation/theme-cases.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import type { BillingArrival } from './billing-view';
import { WorkspaceBillingSection } from './WorkspaceBillingSection';

const TRIAL_END = '2027-01-01T12:00:00.000Z';
const RUNNING_TRIAL = { status: 'active', endsAt: TRIAL_END };
const TRIAL_PLAN = { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: RUNNING_TRIAL };
const DURING_TRIAL = new Date('2026-11-02T09:30:00.000Z');

interface BillingSeed {
  readonly plan?: NonNullable<SettingsApiWorkspaceSeed['plan']>;
  readonly billing?: SettingsApiWorkspaceSeed['billing'];
  readonly members?: number;
  readonly removedMembers?: number;
}

const DATES = { readOnlyAt: '2027-01-31T12:00:00.000Z' };
const UNPAID: BillingSeed = {
  plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
  billing: null,
};

function acme(
  role: 'owner' | 'admin' | 'member' = 'owner',
  kind: 'team' | 'personal' = 'team',
  access?: SettingsApiWorkspaceSeed['access'],
): SettingsApiWorkspaceSeed {
  return {
    workspaceId: 'ws_acme',
    name: 'Acme',
    alias: 'acme',
    role,
    kind,
    plan: TRIAL_PLAN,
    ...(access === undefined ? {} : { access }),
  };
}

const USAGE_BRAIN_ID = '8b3e1f6a-2c4d-4e9b-a7f0-3d5c1b2e4f6a';

const SCOPE: SettingsLayerScope<'workspace'> = {
  layer: 'workspace',
  accountId: SETTINGS_API_ACCOUNT.userId,
  workspaceId: 'ws_acme',
};

function ownPrice(period: 'month' | 'year', perSeat: boolean) {
  return {
    interval: period,
    unitAmount: period === 'month' ? 1000 : 12000,
    currency: 'usd',
    perSeat,
  };
}

const CARD_ADDED = {
  plan: TRIAL_PLAN,
  billing: {
    status: 'trialing',
    cancelAt: null,
    price: ownPrice('month', true),
    nextCharge: { dueAt: TRIAL_END, amount: 3000, currency: 'usd' },
  },
  members: 3,
} satisfies BillingSeed;

const MAX_TRIAL = { id: PLAN_IDS.max, name: 'Max', trial: RUNNING_TRIAL };

const MAX_PAID = {
  plan: { id: PLAN_IDS.max, name: 'Max', trial: null },
  billing: {
    status: 'active',
    cancelAt: null,
    price: ownPrice('month', false),
    nextCharge: { dueAt: '2027-02-01T00:00:00.000Z', amount: 1000, currency: 'usd' },
  },
} satisfies BillingSeed;

const TEAM_PAID = {
  plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
  billing: {
    status: 'active',
    cancelAt: null,
    price: ownPrice('month', true),
    nextCharge: { dueAt: '2027-02-01T00:00:00.000Z', amount: 3000, currency: 'usd' },
  },
  members: 3,
} satisfies BillingSeed;

const TEAM_YEARLY = {
  plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
  billing: {
    status: 'active',
    cancelAt: null,
    price: ownPrice('year', true),
    nextCharge: { dueAt: '2027-11-02T12:00:00.000Z', amount: 48000, currency: 'usd' },
  },
  members: 4,
} satisfies BillingSeed;

const LEFT_EARLY = {
  plan: {
    id: PLAN_IDS.creator,
    name: 'Creator',
    trial: { status: 'ended_early', endsAt: TRIAL_END },
  },
  billing: null,
} satisfies BillingSeed;

const PAYMENT_FAILED = { status: 'past_due', cancelAt: null, nextCharge: null };

const NEXT_BILL_UNAVAILABLE = { status: 'active', cancelAt: null, nextCharge: null };

function ending(at: string) {
  return { status: 'trialing', cancelAt: at, nextCharge: null };
}

function trialRefusal(reason: string) {
  return { ...refusalData({ reason }), reasons: [reason] };
}

function paidBy(seed: BillingSeed): Pick<BillingSeed, 'plan' | 'billing'> {
  return { plan: seed.plan, billing: seed.billing };
}

const MAX_NOT_SOLD: readonly OfferedPlan[] = [
  CREATOR_PLAN,
  withoutBilling(MAX_PLAN),
  TEAMS_PRO_PLAN,
];
const TEAMS_PRO_NOT_SOLD: readonly OfferedPlan[] = [
  CREATOR_PLAN,
  MAX_PLAN,
  withoutBilling(TEAMS_PRO_PLAN),
];

function activeMembers(
  count: number,
  removed = 0,
): NonNullable<SettingsApiWorkspaceSeed['members']> {
  const active = Array.from({ length: count }, (_, index) => ({
    userId: index === 0 ? SETTINGS_API_ACCOUNT.userId : `user_seat_${index}`,
    name: index === 0 ? SETTINGS_API_ACCOUNT.name : `Person ${index}`,
    email: index === 0 ? SETTINGS_API_ACCOUNT.email : `person${index}@acme.test`,
    role: index === 0 ? 'owner' : 'member',
    status: 'active',
    removedAt: null,
  }));
  const gone = Array.from({ length: removed }, (_, index) => ({
    userId: `user_gone_${index}`,
    name: `Former ${index}`,
    email: `former${index}@acme.test`,
    role: 'member',
    status: 'removed',
    removedAt: '2026-10-01T12:00:00.000Z',
  }));
  return [...active, ...gone];
}

const NEXT_BILL = 'Next billJanuary 1, 2027$30';

function nextBill(text: string) {
  return (_: string, element: Element | null) => element?.textContent === text;
}

function Leaveable({
  enabled,
  children,
}: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}) {
  const [shown, setShown] = useState(true);
  if (!enabled) return children;
  return (
    <>
      {shown ? children : null}
      <Button onClick={() => setShown(false)}>Leave</Button>
    </>
  );
}

function mountBilling({
  role = 'owner',
  kind = 'team',
  billing,
  returned = null,
  storageRow = <span>Storage row</span>,
  access,
  assetUsage = 0,
  neighboringControl,
  plans,
  browserBillingUrl = null,
  leaveable = false,
}: {
  readonly role?: 'owner' | 'admin' | 'member';
  readonly kind?: 'team' | 'personal';
  readonly access?: SettingsApiWorkspaceSeed['access'];
  readonly billing?: BillingSeed;
  readonly returned?: BillingArrival | null;
  readonly storageRow?: ReactNode;
  readonly assetUsage?: number;
  readonly neighboringControl?: ReactNode;
  readonly plans?: readonly OfferedPlan[];
  readonly browserBillingUrl?: string | null;
  readonly leaveable?: boolean;
} = {}) {
  const leave = vi.fn<(url: string) => void>();
  const clearReturn = vi.fn<() => void>();
  const h = mountSettingsSection(
    ({ host }) => (
      <Leaveable enabled={leaveable}>
        {neighboringControl}
        <WorkspaceBillingSection
          host={host}
          scope={SCOPE}
          returned={returned}
          clearReturn={clearReturn}
          browserBillingUrl={browserBillingUrl}
          leave={leave}
          storageRow={storageRow}
          membersLink={<a href="#members">Manage</a>}
          unavailable={({ retry }) => (
            <div role="alert">
              unavailable
              <Button onClick={retry}>Retry</Button>
            </div>
          )}
        />
      </Leaveable>
    ),
    {
      workspaces: [
        {
          ...acme(role, kind, access),
          ...(billing?.plan === undefined ? {} : { plan: billing.plan }),
          ...(billing?.billing === undefined ? {} : { billing: billing.billing }),
          members: activeMembers(billing?.members ?? 1, billing?.removedMembers),
          usageLimits: { assetStorage: 100 },
        },
      ],
      privateBrains: [
        {
          brainId: USAGE_BRAIN_ID,
          workspaceId: SCOPE.workspaceId,
          storedBytes: { files: assetUsage },
        },
      ],
      ...(plans === undefined ? {} : { plans }),
    },
  );
  return { ...h, leave, clearReturn };
}

function controlTimers() {
  vi.useFakeTimers({
    shouldAdvanceTime: true,
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    now: DURING_TRIAL,
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

function reads(h: { readonly fake: SettingsApiFake }) {
  return h.fake.requests.filter(
    (request) =>
      request.operation === 'workspaces.get' && request.params.includeUsage === undefined,
  ).length;
}

async function anotherRead(h: { readonly fake: SettingsApiFake }) {
  const before = reads(h);
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(500);
    expect(reads(h)).toBeGreaterThan(before);
  });
}

async function nextReadHeld(h: { readonly fake: SettingsApiFake }) {
  const held = h.fake.hold('workspaces.get', { phase: 'request' });
  await vi.advanceTimersByTimeAsync(2_000);
  await held.reached;
  return held;
}

function listedAcme(h: ReturnType<typeof mountBilling>) {
  return h.queries
    .getQueryData(workspaceListReadOptions(h.host, SCOPE).queryKey)
    ?.items.find((item) => item.id === SCOPE.workspaceId);
}

function LeavableBilling({ host }: { readonly host: SettingsWriteHost }) {
  const [open, setOpen] = useState(true);
  if (!open) return <p>Members</p>;
  return (
    <>
      <Button onClick={() => setOpen(false)}>Leave Billing</Button>
      <WorkspaceBillingSection
        host={host}
        scope={SCOPE}
        returned={{ kind: 'checkout-success' }}
        clearReturn={() => undefined}
        leave={() => undefined}
        storageRow={null}
        membersLink={null}
        unavailable={() => <div role="alert">unavailable</div>}
      />
    </>
  );
}

function calls(fake: SettingsApiFake, operation: Parameters<SettingsApiFake['hold']>[0]) {
  return fake.requests.filter((request) => request.operation === operation).length;
}

function checkoutBodies(fake: SettingsApiFake) {
  return fake.requests
    .filter((request) => request.operation === 'workspaces.billing.checkout.create')
    .map((request) => request.body);
}

function monthlyOnly(plan: OfferedPlan): OfferedPlan {
  return { ...plan, prices: plan.prices.filter(({ interval }) => interval === 'month') };
}

function withYearlyAmount(plan: OfferedPlan, unitAmount: number | null): OfferedPlan {
  return {
    ...plan,
    prices: plan.prices.map((price) =>
      price.interval === 'year' ? { ...price, unitAmount } : price,
    ),
  };
}

function toastTitles(): string[] {
  return shownNotices().map(({ title }) => title ?? '');
}

function toastTitleElements() {
  return [...document.querySelectorAll('[data-slot="notice-card"] [data-slot="notice-title"]')];
}

function observeNewToasts() {
  const previousTitles = new Set(toastTitleElements());
  const published = new Set<Element>();
  const collect = (records: MutationRecord[]) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches('[data-slot="notice-title"]')) published.add(node);
        for (const title of node.querySelectorAll('[data-slot="notice-title"]'))
          published.add(title);
      }
    }
  };
  const viewport = document.querySelector('[data-slot="toast-viewport"]');
  if (!viewport) throw new Error('The Base toast viewport is missing');
  const observer = new MutationObserver(collect);
  observer.observe(viewport, { childList: true, subtree: true });
  onTestFinished(() => observer.disconnect());
  const publishedCount = () => {
    collect(observer.takeRecords());
    return published.size;
  };
  return {
    publishedCount,
    rendered: () =>
      vi.waitFor(() => {
        const currentTitles = toastTitleElements();
        expect(publishedCount()).toBeGreaterThan(0);
        return {
          published: publishedCount(),
          titles: currentTitles
            .filter((title) => !previousTitles.has(title))
            .map((title) => title.textContent),
        };
      }),
  };
}

async function openTrialChangePlan(h: ReturnType<typeof mountBilling>) {
  const card = await screen.findByTestId('billing-plan-card');
  await h.user.click(within(card).getByRole('button', { name: 'Change plan' }));
  const dialog = await screen.findByRole('dialog', { name: 'Change plan' });
  const creator = within(dialog).getByText('Creator').closest('li') as HTMLElement;
  return {
    card,
    dialog,
    creator,
    switchToCreator: within(creator).getByRole('button', { name: 'Switch to Creator' }),
  };
}

describe('Workspace Billing', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'], now: DURING_TRIAL });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('an owner on the trial without a card sees each price once and adds a card through Checkout', async () => {
    const h = mountBilling();

    const card = await screen.findByTestId('billing-plan-card');
    expect(within(card).getAllByText('$10 per seat a month')).toHaveLength(1);
    expect(within(card).getAllByText('$120 per seat a year')).toHaveLength(1);
    expect(card.textContent).not.toContain('after the trial');
    expect(screen.getByText('Seats in use')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Plan' })).getByText('1')).toBeTruthy();
    expect(
      screen.getByText(
        'Free until January 1, 2027. After that, the workspace is read-only until an owner subscribes.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('Seats are free until January 1, 2027')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Plans' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Manage billing' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Talk to sales' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Plan limits' })).toBeNull();
    expect(screen.getByText('Nothing is charged until your trial ends.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add a card' })).toBeNull();
    await h.user.click(screen.getByRole('button', { name: 'Continue with monthly' }));

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
    expect(calls(h.fake, 'workspaces.billing.checkout.create')).toBe(1);
    expect(checkoutBodies(h.fake)).toEqual([{ interval: 'month' }]);
    expect(screen.getByRole('button', { name: 'Continue with monthly' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  test('an owner on the trial chooses yearly billing, sees the yearly price, and adds a card through Checkout for a year', async () => {
    const h = mountBilling();

    const plan = within(await screen.findByRole('region', { name: 'Plan' }));
    const period = plan.getByRole('radiogroup', { name: 'Billing period' });
    expect(within(period).getByRole('radio', { name: 'Monthly' })).toBeChecked();
    expect(within(period).getByRole('radio', { name: 'Monthly' })).toHaveAccessibleDescription(
      '$10 per seat a month',
    );
    expect(within(period).getByRole('radio', { name: 'Yearly' })).toHaveAccessibleDescription(
      '$120 per seat a year',
    );
    await h.user.click(within(period).getByRole('radio', { name: 'Yearly' }));

    expect(within(period).getByRole('radio', { name: 'Yearly' })).toBeChecked();
    expect(screen.getByTestId('billing-plan-card').textContent).not.toMatch(/save/i);
    expect(plan.queryByRole('button', { name: 'Continue with monthly' })).toBeNull();
    await h.user.click(plan.getByRole('button', { name: 'Continue with yearly' }));

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
    expect(checkoutBodies(h.fake)).toEqual([{ interval: 'year' }]);
  });

  test('an owner whose yearly price costs less than twelve months sees the saving on the Yearly card only', async () => {
    mountBilling({ plans: [CREATOR_PLAN, MAX_PLAN, withYearlyAmount(TEAMS_PRO_PLAN, 10000)] });

    const period = await screen.findByRole('radiogroup', { name: 'Billing period' });
    expect(within(period).getByRole('radio', { name: 'Yearly' })).toHaveAccessibleDescription(
      '$100 per seat a year Save 17%',
    );
    expect(within(period).getByRole('radio', { name: 'Monthly' })).toHaveAccessibleDescription(
      '$10 per seat a month',
    );
    expect(
      within(period)
        .getAllByText(/save/i)
        .map((node) => node.textContent),
    ).toEqual(['Save 17%']);
  });

  test.each([
    { yearly: 11925, why: 'a saving under one percent' },
    { yearly: 0, why: 'a free yearly price' },
  ])('an owner sees no saving badge for $why', async ({ yearly }) => {
    mountBilling({ plans: [CREATOR_PLAN, MAX_PLAN, withYearlyAmount(TEAMS_PRO_PLAN, yearly)] });

    const period = await screen.findByRole('radiogroup', { name: 'Billing period' });
    expect(within(period).getByRole('radio', { name: 'Yearly' })).toBeTruthy();
    expect(period.textContent).not.toMatch(/save/i);
  });

  test('an owner never sees a yearly price that still costs something claimed as a full saving', async () => {
    mountBilling({ plans: [CREATOR_PLAN, MAX_PLAN, withYearlyAmount(TEAMS_PRO_PLAN, 50)] });

    const period = await screen.findByRole('radiogroup', { name: 'Billing period' });
    expect(within(period).getByText(/^Save /).textContent).toBe('Save 99%');
  });

  test('an owner whose yearly price has no fixed amount sees it as unavailable on its card', async () => {
    mountBilling({ plans: [CREATOR_PLAN, MAX_PLAN, withYearlyAmount(TEAMS_PRO_PLAN, null)] });

    const period = await screen.findByRole('radiogroup', { name: 'Billing period' });
    expect(within(period).getByRole('radio', { name: 'Yearly' })).toHaveAccessibleDescription(
      'Price unavailable',
    );
    expect(period.textContent).not.toMatch(/save/i);
  });

  test('the trial note describes the billing period choice', async () => {
    mountBilling();

    expect(
      await screen.findByRole('radiogroup', { name: 'Billing period' }),
    ).toHaveAccessibleDescription('Nothing is charged until your trial ends.');
  });

  test('an owner adding a card on the last trial day is told nothing is charged until the trial ends for either period', async () => {
    vi.setSystemTime(Date.parse(TRIAL_END) - 24 * 60 * 60 * 1000);
    const h = mountBilling();

    const plan = within(await screen.findByRole('region', { name: 'Plan' }));
    expect(plan.getByText('Nothing is charged until your trial ends.')).toBeTruthy();
    await h.user.click(
      within(plan.getByRole('radiogroup', { name: 'Billing period' })).getByRole('radio', {
        name: 'Yearly',
      }),
    );

    expect(await plan.findByRole('button', { name: 'Continue with yearly' })).toBeTruthy();
    expect(plan.getByText('Nothing is charged until your trial ends.')).toBeTruthy();
  });

  test('an owner with a card can manage billing but cannot switch to annual in the last two days of the trial', async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ['Date', 'setInterval', 'clearInterval'],
      now: new Date(Date.parse(TRIAL_END) - 48 * 60 * 60 * 1000 - 60 * 1000),
    });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    mountBilling({ billing: CARD_ADDED });
    const plan = within(await screen.findByRole('region', { name: 'Plan' }));
    plan.getByRole('button', { name: 'Switch to annual' }).focus();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    });

    await vi.waitFor(() =>
      expect(plan.queryByRole('button', { name: 'Switch to annual' })).toBeNull(),
    );
    expect(plan.getByRole('button', { name: 'Manage billing' })).toBeTruthy();
    expect(plan.getByRole('heading', { name: 'Teams Pro' })).toHaveFocus();
  });

  test('drops the free-seat message when the subscribed team trial expires on the open page', async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ['Date', 'setInterval', 'clearInterval'],
      now: new Date(Date.parse(TRIAL_END) - 60_000),
    });
    mountBilling({ billing: CARD_ADDED });
    const message = 'Seats are free until January 1, 2027';
    expect(await screen.findByText(message)).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(screen.queryByText(message)).toBeNull();
    expect(screen.getByText('Seats in use')).toBeTruthy();
  });

  test('when a personal trial expires on the open page, Creator is current and the owner can upgrade to Max', async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ['Date', 'setInterval', 'clearInterval'],
      now: new Date(Date.parse(TRIAL_END) - 60_000),
    });
    const h = mountBilling({ kind: 'personal', billing: { plan: MAX_TRIAL } });
    const plan = within(await screen.findByRole('region', { name: 'Plan' }));
    expect(plan.getByRole('heading', { name: 'Max' })).toBeTruthy();
    plan.getByRole('button', { name: 'Continue with monthly' }).focus();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });

    const plans = within(await screen.findByRole('region', { name: 'Plans' }));
    expect(plan.getByRole('heading', { name: 'Creator' })).toHaveFocus();
    const creator = plans.getByText('Creator').closest('li');
    expect(creator).toBeTruthy();
    expect(plans.getByRole('button', { name: 'Current plan' }).closest('li')).toBe(creator);
    await h.user.click(plans.getByRole('button', { name: 'Upgrade to Max' }));
    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
  });

  test('an expired trial that the owner left early can no longer be resumed on the open page', async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ['Date', 'setInterval', 'clearInterval'],
      now: new Date(Date.parse(TRIAL_END) - 60_000),
    });
    mountBilling({ kind: 'personal', billing: LEFT_EARLY });
    const plans = within(await screen.findByRole('region', { name: 'Plans' }));
    plans.getByRole('button', { name: 'Back to Max trial' }).focus();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });

    expect(plans.queryByRole('button', { name: 'Back to Max trial' })).toBeNull();
    expect(plans.getByRole('button', { name: 'Upgrade to Max' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Creator' })).toHaveFocus();
  });

  test.each([
    { role: 'link', name: 'Continue with monthly', billing: { plan: MAX_TRIAL } },
    { role: 'link', name: 'Change plan', billing: { plan: MAX_TRIAL } },
    { role: 'button', name: 'Change plan', billing: { plan: MAX_TRIAL } },
    { role: 'link', name: 'Back to Max trial', billing: LEFT_EARLY },
  ])('moves focus to Creator when the $name $role expires', async ({ role, name, billing }) => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ['Date', 'setInterval', 'clearInterval'],
      now: new Date(Date.parse(TRIAL_END) - 60_000),
    });
    mountBilling({
      kind: 'personal',
      billing,
      browserBillingUrl: role === 'link' ? 'https://app.example.test/billing' : null,
    });
    const action = await screen.findByRole(role, { name });
    action.focus();
    expect(action).toHaveFocus();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });

    expect(screen.queryByRole(role, { name })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Creator' })).toHaveFocus();
  });

  test('an owner on the trial who keeps monthly billing adds a card through Checkout for a month', async () => {
    const h = mountBilling();

    const plan = within(await screen.findByRole('region', { name: 'Plan' }));
    await h.user.click(plan.getByRole('button', { name: 'Continue with monthly' }));

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
    expect(checkoutBodies(h.fake)).toEqual([{ interval: 'month' }]);
  });

  test('an owner whose plan has no yearly price is offered only the monthly price', async () => {
    mountBilling({ plans: [CREATOR_PLAN, MAX_PLAN, monthlyOnly(TEAMS_PRO_PLAN)] });

    const plan = within(await screen.findByRole('region', { name: 'Plan' }));
    expect(plan.getByText('$10 per seat a month after the trial')).toBeTruthy();
    expect(plan.queryByRole('radiogroup', { name: 'Billing period' })).toBeNull();
    expect(plan.queryByText(/a year/)).toBeNull();
  });

  test('an owner of a team on its trial is told the workspace is read-only from the trial end', async () => {
    mountBilling();

    const card = await screen.findByTestId('billing-plan-card');
    expect(within(card).getByText('Trial')).toBeTruthy();
    expect(
      within(card).getByText(
        'Free until January 1, 2027. After that, the workspace is read-only until an owner subscribes.',
      ),
    ).toBeTruthy();
    expect(card.textContent).not.toContain('deleted');
    expect(within(card).getByRole('button', { name: 'Continue with monthly' })).toBeTruthy();
  });

  test('an owner who comes back from Stripe through a back-forward restore can use the billing buttons again', async () => {
    const h = mountBilling({ billing: CARD_ADDED });
    const manage = await screen.findByRole('button', { name: 'Manage billing' });
    await h.user.click(manage);
    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
    const cancelPlan = screen.getByRole('button', { name: 'Cancel plan' }) as HTMLButtonElement;
    expect(manage).toHaveAttribute('aria-disabled', 'true');
    expect(cancelPlan.disabled).toBe(true);

    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
    await h.settled();
    expect(manage).toHaveAttribute('aria-disabled', 'true');
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));

    await vi.waitFor(() => expect(manage).not.toHaveAttribute('aria-disabled', 'true'));
    expect(manage.hasAttribute('aria-busy')).toBe(false);
    expect(cancelPlan.disabled).toBe(false);
  });

  test('a team owner whose plan ends is told the workspace is read-only from the end date, and keeps Teams Pro in the portal', async () => {
    const h = mountBilling({ billing: { ...CARD_ADDED, billing: ending(TRIAL_END) } });

    const card = await screen.findByTestId('billing-plan-card');
    expect(within(card).getByText('Ending')).toBeTruthy();
    expect(
      within(card).getByText(
        'Ends on January 1, 2027. After that, the workspace is read-only until an owner subscribes.',
      ),
    ).toBeTruthy();
    expect(card.textContent).not.toContain('Creator');
    await h.user.click(within(card).getByRole('button', { name: 'Keep Teams Pro' }));

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
  });

  test('a team owner whose plan ends after one more renewal sees that bill beside the end date', async () => {
    mountBilling({
      billing: {
        ...TEAM_PAID,
        billing: {
          status: 'active',
          cancelAt: '2027-03-01T00:00:00.000Z',
          nextCharge: { dueAt: '2027-02-01T00:00:00.000Z', amount: 3000, currency: 'usd' },
        },
      },
    });

    const card = await screen.findByTestId('billing-plan-card');
    expect(within(card).getByText('Ending')).toBeTruthy();
    expect(
      within(card).getByText(
        'Ends on March 1, 2027. After that, the workspace is read-only until an owner subscribes.',
      ),
    ).toBeTruthy();
    expect(within(card).getByText(nextBill('Next billFebruary 1, 2027$30'))).toBeTruthy();
  });

  test('a team owner whose payment failed is told the workspace becomes read-only once every retry fails', async () => {
    mountBilling({ billing: { ...TEAM_PAID, billing: PAYMENT_FAILED } });

    expect(await screen.findByText("Your last payment didn't go through.")).toBeTruthy();
    expect(
      screen.getByText(
        'Stripe will retry the card. Update it to keep Teams Pro. If every retry fails, the subscription ends and the workspace becomes read-only unless an owner subscribes.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Update card' })).toBeTruthy();
  });

  test('a personal trial whose plan cannot be bought here names the free plan and never offers a card', async () => {
    const h = mountBilling({ kind: 'personal', billing: { plan: MAX_TRIAL }, plans: MAX_NOT_SOLD });

    expect(
      await screen.findByText('Free until January 1, 2027, then Creator (free).'),
    ).toBeTruthy();
    expect(screen.queryByText(/unless a card is added/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add a card' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Continue with/ })).toBeNull();
    await h.user.click(
      within(screen.getByTestId('billing-plan-card')).getByRole('button', { name: 'Change plan' }),
    );
    const dialog = within(await screen.findByRole('dialog', { name: 'Change plan' }));
    expect(
      dialog.getByText(
        "Creator starts as soon as you switch. Existing brains stay accessible, but you can't create a new one once you reach 3 brains. You can go back to the Max trial until January 1, 2027, without a card.",
      ),
    ).toBeTruthy();
    expect(dialog.getByRole('button', { name: 'Switch to Creator' })).toBeTruthy();
  });

  test('a personal owner on the free plan compares both plans and upgrades from the paid one', async () => {
    const h = mountBilling({
      kind: 'personal',
      billing: { plan: { id: PLAN_IDS.creator, name: 'Creator', trial: null }, billing: null },
    });

    const plans = within(await screen.findByRole('region', { name: 'Plans' }));
    const creator = plans.getByText('Creator').closest('li');
    const max = plans.getByText('Max').closest('li');
    expect(creator?.textContent).toContain('Current plan');
    expect(
      within(creator as HTMLElement)
        .getByText('Brains')
        .closest('li')?.textContent,
    ).toBe('Brains3');
    expect(
      within(max as HTMLElement)
        .getByText('Brains')
        .closest('li')?.textContent,
    ).toBe('BrainsUnlimited');
    expect(
      within(max as HTMLElement)
        .getByText('Documents')
        .closest('li')?.textContent,
    ).toBe('Documents10 GB');
    expect(
      within(max as HTMLElement)
        .getByText('Assets')
        .closest('li')?.textContent,
    ).toBe('Assets50 GB');
    expect(screen.getAllByRole('button', { name: 'Upgrade to Max' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Change plan' })).toBeNull();
    await h.user.click(within(max as HTMLElement).getByRole('button', { name: 'Upgrade to Max' }));

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
  });

  test('a team that is not paying is read-only, never on the free plan, and adds a card to edit again', async () => {
    const h = mountBilling({ billing: UNPAID, access: { state: 'read_only', ...DATES } });

    const card = await screen.findByTestId('billing-plan-card');
    expect(within(card).getByRole('heading', { name: 'Teams Pro' })).toBeTruthy();
    expect(within(card).getByText('Read-only')).toBeTruthy();
    expect(card.textContent).toContain('No one can edit this workspace until an owner subscribes.');
    expect(card.textContent).not.toContain('deleted');
    expect(card.textContent).not.toContain('April 1, 2027');
    expect(screen.queryByText('Creator')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Plans' })).toBeNull();
    expect(card.textContent).not.toContain('Nothing is charged until your trial ends.');
    await h.user.click(within(card).getByRole('button', { name: 'Continue with monthly' }));

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
  });

  test('a team whose trial passed before its access was read again shows Teams Pro without a subscription and lets an owner add a card', async () => {
    vi.setSystemTime(new Date(Date.parse(TRIAL_END) + 60_000));
    mountBilling();

    const card = await screen.findByTestId('billing-plan-card');
    expect(within(card).getByRole('heading', { name: 'Teams Pro' })).toBeTruthy();
    expect(within(card).getByText('No subscription')).toBeTruthy();
    expect(within(card).queryByText('Active')).toBeNull();
    expect(within(card).getByRole('button', { name: 'Continue with monthly' })).toBeTruthy();
    expect(card.textContent).not.toContain('Nothing is charged until your trial ends.');
    expect(screen.queryByRole('region', { name: 'Plan limits' })).toBeNull();
    expect(card.textContent).not.toContain('the free plan');
  });

  test('a personal trial says on the plan card that the workspace moves to the free plan unless a card is added', async () => {
    mountBilling({ kind: 'personal', billing: { plan: MAX_TRIAL } });

    const card = await screen.findByTestId('billing-plan-card');
    expect(card.textContent).toContain(
      'Free until January 1, 2027. After that, this workspace moves to Creator (free) unless you add a card.',
    );
    const planLink = within(card).getByRole('link', {
      name: 'Creator (free), compare plans',
    });
    expect(planLink).toHaveAccessibleDescription('Opens in a new tab');
    expect(planLink.getAttribute('href')).toBe('https://openknowledge.com/pricing');
    expect(planLink.getAttribute('target')).toBe('_blank');
    expect(screen.queryByRole('region', { name: 'Plan limits' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Plans' })).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Continue with monthly' })).toHaveLength(1);
    expect(within(card).getByRole('button', { name: 'Change plan' })).toBeTruthy();
  });

  test('a personal workspace on the trial offers no Change plan to someone who is not its owner', async () => {
    mountBilling({ role: 'admin', kind: 'personal', billing: { plan: MAX_TRIAL } });

    expect(await screen.findByText('Only owners can manage billing.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Change plan' })).toBeNull();
  });

  test('a personal owner on the trial switches to Creator from Change plan without leaving for Stripe', async () => {
    const h = mountBilling({ kind: 'personal', billing: { plan: MAX_TRIAL } });

    const card = await screen.findByTestId('billing-plan-card');
    expect(within(card).getByRole('button', { name: 'Continue with monthly' })).toBeTruthy();
    await h.user.click(within(card).getByRole('button', { name: 'Change plan' }));

    const dialog = within(await screen.findByRole('dialog', { name: 'Change plan' }));
    expect(dialog.getByText('This workspace is on Max.')).toBeTruthy();
    const creator = dialog.getByText('Creator').closest('li') as HTMLElement;
    const max = dialog.getByText('Max').closest('li') as HTMLElement;
    expect(within(creator).getByText('Brains').closest('li')?.textContent).toBe('Brains3');
    expect(within(max).getByText('Trial')).toBeTruthy();
    const currentPlan = within(max).getByRole('button', { name: 'Current plan' });
    expect((currentPlan as HTMLButtonElement).disabled).toBe(true);
    expect(
      dialog.getByText(
        "Creator starts as soon as you switch. Existing brains stay accessible, but you can't create a new one once you reach 3 brains. You can go back to the Max trial until January 1, 2027, without a card.",
      ),
    ).toBeTruthy();
    expect(dialog.queryByText(/Stripe/)).toBeNull();
    const switchToCreator = within(creator).getByRole('button', { name: 'Switch to Creator' });
    expect(switchToCreator.querySelector('.lucide-arrow-up-right')).toBeNull();
    await h.user.click(switchToCreator);

    const heading = await screen.findByRole('heading', { name: 'Creator' });
    await vi.waitFor(() => expect(document.activeElement).toBe(heading));
    await h.settled();
    expect(document.activeElement).toBe(heading);
    expect(screen.queryByRole('dialog', { name: 'Change plan' })).toBeNull();
    expect(screen.getByText('Switched to Creator.').getAttribute('role')).toBe('status');
    expect(calls(h.fake, 'workspaces.trial.update')).toBe(1);
    expect(h.leave).not.toHaveBeenCalled();
    expect(
      (screen.getByRole('button', { name: 'Back to Max trial' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  test('while the switch to Creator is pending the dialog shows progress, keeps focus on the switch and cannot be closed', async () => {
    const h = mountBilling({ kind: 'personal', billing: { plan: MAX_TRIAL } });
    const { card, dialog, switchToCreator } = await openTrialChangePlan(h);
    const switching = h.fake.hold('workspaces.trial.update', { phase: 'request' });
    await h.user.click(switchToCreator);
    await switching.reached;

    expect(switchToCreator.getAttribute('aria-busy')).toBe('true');
    expect(switchToCreator.querySelector('.animate-spin')).not.toBeNull();
    await new Promise((rendered) => requestAnimationFrame(() => requestAnimationFrame(rendered)));
    expect(document.activeElement).toBe(switchToCreator);
    expect(
      (within(dialog).getByRole('button', { name: 'Close' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (
        within(card).getByRole('button', {
          name: 'Continue with monthly',
          hidden: true,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (within(card).getByRole('button', { name: 'Change plan', hidden: true }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    await h.user.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: 'Change plan' })).toBe(dialog);
    switching.release();

    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Change plan' })).toBeNull(),
    );
    expect(calls(h.fake, 'workspaces.trial.update')).toBe(1);
  });

  test('a switch to Creator that fails keeps the dialog open and says so under Creator and in a toast', async () => {
    const h = mountBilling({ kind: 'personal', billing: { plan: MAX_TRIAL } });
    const { dialog, creator, switchToCreator } = await openTrialChangePlan(h);
    const reads = calls(h.fake, 'workspaces.list');
    h.fake.failNext('workspaces.trial.update', { status: 503 });
    await h.user.click(switchToCreator);

    const failure = await within(dialog).findByRole('alert');
    expect(failure.textContent).toBe("Couldn't switch to Creator. Try again.");
    expect(failure.closest('li')).toBe(creator);
    await vi.waitFor(() =>
      expect(toastTitles()).toContain("Couldn't switch to Creator. Try again."),
    );
    await vi.waitFor(() => expect(calls(h.fake, 'workspaces.list')).toBeGreaterThan(reads));
    expect(screen.getByRole('dialog', { name: 'Change plan' })).toBe(dialog);
    expect(screen.getByRole('heading', { name: 'Max', hidden: true })).toBeTruthy();

    await h.user.keyboard('{Escape}');
    const changePlan = await screen.findByRole('button', { name: 'Change plan' });
    await vi.waitFor(() => expect(document.activeElement).toBe(changePlan));
    await h.user.click(changePlan);
    const reopened = await screen.findByRole('dialog', { name: 'Change plan' });
    expect(within(reopened).queryByRole('alert')).toBeNull();
  });

  test.each([
    {
      what: 'the trial has already ended',
      now: { plan: { id: PLAN_IDS.creator, name: 'Creator', trial: null } },
      failure: { status: 409, data: trialRefusal('trial_ended') },
      message: 'The Max trial has ended, so this workspace is already on Creator.',
      planName: 'Creator',
    },
    {
      what: 'a paid plan has started',
      now: { ...paidBy(CARD_ADDED), plan: MAX_TRIAL },
      failure: { status: 409, data: trialRefusal('paid_subscription') },
      message: 'This workspace now has a paid plan.',
      planName: 'Max',
    },
    {
      what: 'the switch went through but its answer was lost',
      failure: { answer: 'none', applied: true },
      message: "Couldn't switch to Creator. Try again.",
      planName: 'Creator',
    },
  ] satisfies ReadonlyArray<{
    readonly what: string;
    readonly now?: Pick<BillingSeed, 'plan' | 'billing'>;
    readonly failure: SettingsApiFailure;
    readonly message: string;
    readonly planName: string;
  }>)(
    'when a switch to Creator fails and $what, the dialog gives way to the page as it now is and the failure stays in a toast',
    async ({ now, failure, message, planName }) => {
      const h = mountBilling({ kind: 'personal', billing: { plan: MAX_TRIAL } });
      const { switchToCreator } = await openTrialChangePlan(h);
      if (now !== undefined) h.fake.setBilling('ws_acme', now);
      h.fake.failNext('workspaces.trial.update', failure);
      await h.user.click(switchToCreator);

      const heading = await screen.findByRole('heading', { name: planName });
      await vi.waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Change plan' })).toBeNull(),
      );
      await vi.waitFor(() => expect(document.activeElement).toBe(heading));
      await vi.waitFor(() => expect(toastTitles()).toContain(message));
      expect(screen.queryByText('Switched to Creator.')).toBeNull();
    },
  );

  test('a personal owner who left the trial early goes back to the Max trial from the Creator screen without a card', async () => {
    const h = mountBilling({ kind: 'personal', billing: LEFT_EARLY });

    const plans = within(await screen.findByRole('region', { name: 'Plans' }));
    const max = plans.getByText('Max').closest('li') as HTMLElement;
    expect(max.textContent).toContain('Free trial until January 1, 2027');
    expect(within(max).getByText('$0')).toBeTruthy();
    expect(within(max).getByText('$10')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Upgrade to Max' })).toBeNull();
    const back = within(max).getByRole('button', { name: 'Back to Max trial' });
    expect(back.querySelector('.lucide-arrow-up-right')).toBeNull();
    expect(document.getElementById(back.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
      'No card needed',
    );
    await h.user.click(back);

    const heading = await screen.findByRole('heading', { name: 'Max' });
    await vi.waitFor(() => expect(document.activeElement).toBe(heading));
    await h.settled();
    expect(document.activeElement).toBe(heading);
    expect(
      screen.getByText('Back on the Max trial until January 1, 2027.').getAttribute('role'),
    ).toBe('status');
    expect(screen.queryByRole('region', { name: 'Plans' })).toBeNull();
    expect(screen.getByText('Trial')).toBeTruthy();
    expect(calls(h.fake, 'workspaces.trial.update')).toBe(1);
    expect(h.leave).not.toHaveBeenCalled();
    expect(
      (screen.getByRole('button', { name: 'Continue with monthly' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  test('a team owner whose workspace has its own free plan goes back to the Teams Pro trial after leaving it', async () => {
    const teamsFree: OfferedPlan = {
      ...CREATOR_PLAN,
      id: 'plan_00000000000000000teamsfr33',
      name: 'Teams Free',
      workspaceKind: 'team',
      offered: false,
    };
    const h = mountBilling({
      plans: [CREATOR_PLAN, MAX_PLAN, teamsFree, TEAMS_PRO_PLAN],
      billing: {
        plan: {
          id: teamsFree.id,
          name: teamsFree.name,
          basePlanId: teamsFree.id,
          trial: { status: 'ended_early', endsAt: TRIAL_END },
        },
        billing: null,
      },
    });

    const back = await screen.findByRole('button', { name: 'Back to Teams Pro trial' });
    await h.user.click(back);

    await screen.findByText('Back on the Teams Pro trial until January 1, 2027.');
    expect(calls(h.fake, 'workspaces.trial.update')).toBe(1);
  });

  test('a team whose retired free plan cannot be read shows Billing as unavailable, and Retry shows the page once it can', async () => {
    const teamsFree: OfferedPlan = {
      ...CREATOR_PLAN,
      id: 'plan_00000000000000000teamsfr33',
      name: 'Teams Free',
      workspaceKind: 'team',
      offered: false,
    };
    const h = mountBilling({
      plans: [CREATOR_PLAN, MAX_PLAN, teamsFree, TEAMS_PRO_PLAN],
      billing: {
        plan: {
          id: teamsFree.id,
          name: teamsFree.name,
          basePlanId: teamsFree.id,
          trial: { status: 'ended_early', endsAt: TRIAL_END },
        },
        billing: null,
      },
    });
    const restore = h.fake.failEvery('plans.get', { status: 404 });
    onTestFinished(restore);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('unavailable');
    expect(screen.queryByRole('button', { name: 'Back to Teams Pro trial' })).toBeNull();

    restore();
    await h.user.click(within(alert).getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('button', { name: 'Back to Teams Pro trial' })).toBeTruthy();
  });

  test('a personal workspace whose own free plan is Max shows Max, with nothing to upgrade to', async () => {
    mountBilling({
      kind: 'personal',
      billing: {
        plan: { id: PLAN_IDS.max, name: 'Max', basePlanId: PLAN_IDS.max, trial: null },
        billing: null,
      },
    });

    expect(await screen.findByRole('heading', { name: 'Max' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Creator' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Upgrade to Max' })).toBeNull();
  });

  test('while going back to the Max trial is pending the button shows progress and keeps focus', async () => {
    const h = mountBilling({ kind: 'personal', billing: LEFT_EARLY });
    const back = await screen.findByRole('button', { name: 'Back to Max trial' });
    const rejoining = h.fake.hold('workspaces.trial.update', { phase: 'request' });
    await h.user.click(back);
    await rejoining.reached;

    expect(back.getAttribute('aria-busy')).toBe('true');
    expect(back.querySelector('.animate-spin')).not.toBeNull();
    await new Promise((rendered) => requestAnimationFrame(() => requestAnimationFrame(rendered)));
    expect(document.activeElement).toBe(back);
    rejoining.release();

    await vi.waitFor(() => expect(screen.queryByRole('region', { name: 'Plans' })).toBeNull());
    expect(calls(h.fake, 'workspaces.trial.update')).toBe(1);
  });

  test('going back to the Max trial that fails says so at the button and reads billing again', async () => {
    const h = mountBilling({ kind: 'personal', billing: LEFT_EARLY });
    const back = await screen.findByRole('button', { name: 'Back to Max trial' });
    const reads = calls(h.fake, 'workspaces.list');
    h.fake.failNext('workspaces.trial.update', { status: 503 });
    await h.user.click(back);

    const failure = await screen.findByRole('alert');
    expect(failure.textContent).toBe("Couldn't go back to the Max trial. Try again.");
    expect(failure.closest('li')).toBe(back.closest('li'));
    await vi.waitFor(() => expect(calls(h.fake, 'workspaces.list')).toBeGreaterThan(reads));
    await h.settled();
    expect(screen.getByRole('button', { name: 'Back to Max trial' })).toBe(back);
    expect(back.hasAttribute('aria-busy')).toBe(false);
    expect(document.activeElement).toBe(back);
    expect(screen.queryByText(/Back on the Max trial/)).toBeNull();
  });

  test('a restore refused after Plans disappears announces the refusal in the tray', async () => {
    const h = mountBilling({ kind: 'personal', billing: LEFT_EARLY });
    const back = await screen.findByRole('button', { name: 'Back to Max trial' });
    const operation = 'workspaces.trial.update';
    const reply = h.fake.hold(operation, { phase: 'answer' });
    onTestFinished(reply.release);
    h.fake.failNext(operation, { status: 409, data: trialRefusal('paid_subscription') });
    await h.user.click(back);
    await reply.reached;
    h.fake.setBilling('ws_acme', MAX_PAID);
    await h.queries.refetchQueries({
      queryKey: settingsKeys(SCOPE.accountId).workspaceUsage(SCOPE.workspaceId),
    });
    await vi.waitFor(() => expect(back).not.toBeInTheDocument());
    reply.release();
    await h.settled();
    const message = 'This workspace now has a paid plan.';
    await vi.waitFor(() => expect(toastTitles()).toEqual([message]));
    const tray = screen.getByRole('region', { name: 'Notifications' });
    expect(within(tray).getByRole('dialog')).toHaveAccessibleName(message);
  });

  test('going back to the Max trial after it has ended says so beside the upgrade, keeps focus on the plan, and a later Checkout failure replaces the message', async () => {
    const h = mountBilling({ kind: 'personal', billing: LEFT_EARLY });
    const back = await screen.findByRole('button', { name: 'Back to Max trial' });
    h.fake.setBilling('ws_acme', { plan: { ...LEFT_EARLY.plan, trial: null } });
    h.fake.failNext('workspaces.trial.update', { status: 409, data: trialRefusal('trial_ended') });
    await h.user.click(back);

    const upgrade = await screen.findByRole('button', { name: 'Upgrade to Max' });
    expect(screen.queryByRole('button', { name: 'Back to Max trial' })).toBeNull();
    const failure = screen.getByRole('alert');
    expect(failure.textContent).toBe('The Max trial has ended.');
    expect(failure.closest('li')).toBe(upgrade.closest('li'));
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Creator' })),
    );

    h.fake.failNext('workspaces.billing.checkout.create', { status: 503 });
    await h.user.click(upgrade);
    await vi.waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe("Couldn't open Stripe. Try again."),
    );
  });

  test('going back to the Max trial after it has ended where Max cannot be bought still says why on the Max card', async () => {
    const h = mountBilling({ kind: 'personal', billing: LEFT_EARLY, plans: MAX_NOT_SOLD });
    const back = await screen.findByRole('button', { name: 'Back to Max trial' });
    const max = back.closest('li') as HTMLElement;
    h.fake.setBilling('ws_acme', { plan: { ...LEFT_EARLY.plan, trial: null } });
    h.fake.failNext('workspaces.trial.update', { status: 409, data: trialRefusal('trial_ended') });
    await h.user.click(back);

    expect((await within(max).findByRole('alert')).textContent).toBe('The Max trial has ended.');
    await vi.waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Back to Max trial' })).toBeNull(),
    );
    expect(within(max).getByRole('alert').textContent).toBe('The Max trial has ended.');
    expect(screen.queryByRole('button', { name: 'Upgrade to Max' })).toBeNull();
  });

  test('an owner who moves focus elsewhere while going back to the Max trial keeps it there', async () => {
    const h = mountBilling({
      kind: 'personal',
      billing: LEFT_EARLY,
      neighboringControl: <Button>Workspace settings</Button>,
    });
    const back = await screen.findByRole('button', { name: 'Back to Max trial' });
    const rejoining = h.fake.hold('workspaces.trial.update', { phase: 'request' });
    await h.user.click(back);
    await rejoining.reached;
    const settings = screen.getByRole('button', { name: 'Workspace settings' });
    settings.focus();
    rejoining.release();

    expect(await screen.findByRole('heading', { name: 'Max' })).toBeTruthy();
    await h.settled();
    expect(document.activeElement).toBe(settings);
  });

  test('a personal owner who left the trial early can go back to it when Max cannot be bought here', async () => {
    const h = mountBilling({ kind: 'personal', billing: LEFT_EARLY, plans: MAX_NOT_SOLD });

    await h.user.click(await screen.findByRole('button', { name: 'Back to Max trial' }));

    expect(await screen.findByRole('heading', { name: 'Max' })).toBeTruthy();
    expect(calls(h.fake, 'workspaces.trial.update')).toBe(1);
  });

  test('someone who is not the owner is not offered the Max trial back', async () => {
    mountBilling({ role: 'admin', kind: 'personal', billing: LEFT_EARLY });

    expect(await screen.findByRole('region', { name: 'Plans' })).toBeTruthy();
    expect(screen.getByText('Only owners can manage billing.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Back to Max trial' })).toBeNull();
    expect(screen.queryByText('No card needed')).toBeNull();
  });

  test('a personal owner whose payment failed sees the plan card without plans to compare or Change plan, and keeps Manage billing', async () => {
    mountBilling({ kind: 'personal', billing: { ...MAX_PAID, billing: PAYMENT_FAILED } });

    expect(await screen.findByTestId('billing-plan-card')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Manage billing' })).toBeTruthy();
    expect(screen.queryByText('Next bill')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Plan limits' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Plans' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change plan' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Switch to Creator' })).toBeNull();
  });

  test('a personal owner who added a card finds the free plan only behind Change plan and switches to it straight in the portal', async () => {
    const h = mountBilling({
      kind: 'personal',
      billing: {
        ...CARD_ADDED,
        plan: MAX_TRIAL,
        billing: { ...CARD_ADDED.billing, price: ownPrice('month', false) },
      },
    });

    const card = await screen.findByTestId('billing-plan-card');
    expect(screen.queryByRole('region', { name: 'Plans' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Switch to Creator' })).toBeNull();
    expect(within(card).getByRole('button', { name: 'Manage billing' })).toBeTruthy();
    await h.user.click(within(card).getByRole('button', { name: 'Change plan' }));

    const dialogElement = await screen.findByRole('dialog', { name: 'Change plan' });
    const dialog = within(dialogElement);
    await vi.waitFor(() => expect(document.activeElement).toBe(dialogElement));
    expect(dialog.getByText('This workspace is on Max.')).toBeTruthy();
    const creator = dialog.getByText('Creator').closest('li') as HTMLElement;
    const max = dialog.getByText('Max').closest('li') as HTMLElement;
    expect(creator.textContent).toContain('Free');
    expect(within(creator).getByText('Brains').closest('li')?.textContent).toBe('Brains3');
    expect(creator.textContent).not.toContain('Current plan');
    expect(max.textContent).toContain('Current plan');
    expect(max.textContent).toContain('$10 a month');
    expect(within(max).getByText('Brains').closest('li')?.textContent).toBe('BrainsUnlimited');
    expect((within(max).getByRole('button') as HTMLButtonElement).disabled).toBe(true);
    expect(
      dialog.getByText(
        "If you switch, you won't be charged. Max stays until January 1, 2027, then this workspace moves to Creator. You'll finish the change in Stripe.",
      ),
    ).toBeTruthy();
    const switchToCreator = within(creator).getByRole('button', { name: 'Switch to Creator' });
    expect(switchToCreator.querySelector('.lucide-arrow-up-right')).not.toBeNull();
    await h.user.click(switchToCreator);

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(calls(h.fake, 'workspaces.billing.portal.create')).toBe(1);
  });

  test('a paying personal owner is told Max stays until the period ends if they switch', async () => {
    const h = mountBilling({ kind: 'personal', billing: MAX_PAID });

    const card = await screen.findByTestId('billing-plan-card');
    expect(screen.queryByRole('region', { name: 'Plans' })).toBeNull();
    await h.user.click(within(card).getByRole('button', { name: 'Change plan' }));

    const dialog = within(await screen.findByRole('dialog', { name: 'Change plan' }));
    expect(
      dialog.getByText(
        "If you switch, Max stays until February 1, 2027, then this workspace moves to Creator. You'll finish the change in Stripe.",
      ),
    ).toBeTruthy();
    expect(dialog.queryByText(/won't be charged/)).toBeNull();
  });

  test('a portal that cannot open from Change plan is reported once, in the dialog next to Switch to Creator', async () => {
    const h = mountBilling({ kind: 'personal', billing: MAX_PAID });
    const card = await screen.findByTestId('billing-plan-card');
    h.fake.failNext('workspaces.billing.portal.create', { status: 503 });
    await h.user.click(within(card).getByRole('button', { name: 'Manage billing' }));
    expect((await within(card).findByRole('alert')).textContent).toBe(
      "Couldn't open Stripe. Try again.",
    );

    await h.user.click(within(card).getByRole('button', { name: 'Change plan' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Change plan' }));
    expect(dialog.queryByRole('alert')).toBeNull();
    h.fake.failNext('workspaces.billing.portal.create', { status: 503 });
    await h.user.click(dialog.getByRole('button', { name: 'Switch to Creator' }));

    expect((await dialog.findByRole('alert')).textContent).toBe("Couldn't open Stripe. Try again.");
    await vi.waitFor(() => expect(calls(h.fake, 'workspaces.billing.portal.create')).toBe(2));
    expect(screen.getByRole('dialog', { name: 'Change plan' })).toBeTruthy();
    expect(within(card).queryByRole('alert', { hidden: true })).toBeNull();
    expect(h.leave).not.toHaveBeenCalled();
  });

  test('a paid Change plan refusal after closing the dialog is announced by the toast', async () => {
    const h = mountBilling({ kind: 'personal', billing: MAX_PAID });
    const card = await screen.findByTestId('billing-plan-card');
    await h.user.click(within(card).getByRole('button', { name: 'Change plan' }));
    const dialog = await screen.findByRole('dialog', { name: 'Change plan' });
    const operation = 'workspaces.billing.portal.create';
    const reply = h.fake.hold(operation, { phase: 'answer' });
    onTestFinished(reply.release);
    h.fake.failNext(operation, { status: 503 });
    await h.user.click(within(dialog).getByRole('button', { name: 'Switch to Creator' }));
    await reply.reached;
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(dialog).not.toBeInTheDocument());
    reply.release();
    await h.settled();
    const message = "Couldn't open Stripe. Try again.";
    await vi.waitFor(() => expect(toastTitles()).toEqual([message]));
    const tray = screen.getByRole('region', { name: 'Notifications' });
    expect(within(tray).getByRole('dialog')).toHaveAccessibleName(message);
  });

  test('at 90% with a card, Billing shows plan limits and the owner can talk to sales', async () => {
    mountBilling({
      billing: CARD_ADDED,
      assetUsage: 90,
      storageRow: <span>Assets 90 B of 100 B</span>,
    });

    await screen.findByTestId('billing-plan-card');
    const plan = within(await screen.findByRole('region', { name: 'Plan' }));
    const limits = within(await screen.findByRole('region', { name: 'Plan limits' }));
    expect(plan.getByText('Seats in use')).toBeTruthy();
    expect(limits.queryByText('Seats in use')).toBeNull();
    expect(limits.getByText('Brains')).toBeTruthy();
    expect(limits.getByText('Unlimited')).toBeTruthy();
    expect(limits.getByText('Assets 90 B of 100 B')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Talk to sales' }).getAttribute('href')).toMatch(
      /^mailto:/,
    );
    expect(screen.getByTestId('billing-plan-card').textContent).not.toContain('10 GB of documents');
  });

  test('a cardless Teams Pro owner near the limit sees no plan limits or sales prompt', async () => {
    const h = mountBilling({ assetUsage: 95 });
    await h.queries.fetchQuery(workspaceUsageReadOptions(h.host, SCOPE));

    expect(await screen.findByRole('button', { name: 'Continue with monthly' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Plan limits' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Talk to sales' })).toBeNull();
  });

  test('a paying owner near the limit can contact sales, and Billing reads no storage route', async () => {
    const h = mountBilling({ assetUsage: 95, billing: TEAM_PAID });

    expect(await screen.findByRole('region', { name: 'Plan limits' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Talk to sales' })).toBeTruthy();
    expect(
      h.fake.requests
        .filter((request) => request.operation === 'workspaces.get')
        .map((request) => request.params),
    ).toContainEqual({ workspaceId: SCOPE.workspaceId, includeUsage: 'true' });
    expect(
      h.fake.requests.filter((request) =>
        /\/(storage|entitlements)$/.test(new URL(request.url, window.location.origin).pathname),
      ),
    ).toEqual([]);
  });

  test('during a trial the seats info icon explains how seats are billed once it ends', async () => {
    const h = mountBilling({ billing: CARD_ADDED });

    await h.user.click(await screen.findByRole('button', { name: 'How seats are billed' }));

    const explanation = await screen.findByRole('dialog', { name: 'How seats are billed' });
    expect(explanation.textContent).toContain('After the trial, each added seat is charged');
    expect(explanation.textContent).toContain("if that payment fails, they aren't added");
  });

  test('on a paid plan the seats info icon explains how seats are billed', async () => {
    const h = mountBilling({ billing: TEAM_PAID });

    await h.user.click(await screen.findByRole('button', { name: 'How seats are billed' }));

    const explanation = await screen.findByRole('dialog', { name: 'How seats are billed' });
    expect(explanation.textContent).toContain(
      'charged when they join for the rest of the billing period',
    );
    expect(explanation.textContent).toContain('At each renewal, every seat is billed');
    expect(explanation.textContent).not.toMatch(/month|the 1st/);
    expect(explanation.textContent).not.toContain('After the trial');
  });

  test('a personal workspace offers no Talk to sales', async () => {
    mountBilling({ kind: 'personal' });

    expect(await screen.findByRole('button', { name: 'Continue with monthly' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Talk to sales' })).toBeNull();
  });

  test('a personal owner whose plan ends is told which free plan follows, and keeps Max in the portal', async () => {
    const h = mountBilling({
      kind: 'personal',
      billing: { plan: MAX_TRIAL, billing: ending(TRIAL_END) },
    });

    const card = await screen.findByTestId('billing-plan-card');
    expect(
      within(card).getByText(
        'Max ends on January 1, 2027. After that, this workspace moves to Creator, the free plan, which allows 3 brains. Nothing is deleted.',
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Plans' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change plan' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Switch to Creator' })).toBeNull();
    await h.user.click(within(card).getByRole('button', { name: 'Keep Max' }));

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
  });

  test('an owner whose subscription row lacks the next bill is told it is unavailable and where to see it', async () => {
    mountBilling({ billing: { ...TEAM_PAID, billing: NEXT_BILL_UNAVAILABLE } });

    expect(await screen.findByText('Next bill is unavailable.')).toBeTruthy();
    expect(
      screen.getByText(
        'Your plan is shown without its next bill. Manage billing shows it in Stripe.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Manage billing' })).toBeTruthy();
  });

  test('an owner whose subscription row lacks the next bill during the trial sees no bill date guessed from the trial', async () => {
    mountBilling({
      billing: { ...CARD_ADDED, billing: { ...NEXT_BILL_UNAVAILABLE, status: 'trialing' } },
    });

    const card = await screen.findByTestId('billing-plan-card');
    expect(screen.getByText('Next bill is unavailable.')).toBeTruthy();
    expect(card.textContent).not.toContain('Next bill');
  });

  test('an owner whose payment failed on a subscription set to end is told it still ends, what follows, and keeps Teams Pro in the portal', async () => {
    const h = mountBilling({
      billing: {
        ...TEAM_PAID,
        billing: { ...PAYMENT_FAILED, cancelAt: '2027-02-01T12:00:00.000Z' },
      },
    });

    expect(await screen.findByText("Your last payment didn't go through.")).toBeTruthy();
    expect(
      screen.getByText(
        'Ends on February 1, 2027. After that, the workspace is read-only until an owner subscribes. Updating the card pays what is owed but does not keep Teams Pro after that date.',
      ),
    ).toBeTruthy();
    const card = screen.getByTestId('billing-plan-card');
    await h.user.click(within(card).getByRole('button', { name: 'Keep Teams Pro' }));

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
  });

  test('an owner with a known next bill sees no unavailable notice', async () => {
    mountBilling({ billing: TEAM_PAID });

    await screen.findByTestId('billing-plan-card');
    expect(screen.queryByText('Next bill is unavailable.')).toBeNull();
  });

  test('an administrator, who is never sent the next bill, sees no unavailable notice', async () => {
    mountBilling({ role: 'admin', billing: { ...TEAM_PAID, billing: NEXT_BILL_UNAVAILABLE } });

    await screen.findByTestId('billing-plan-card');
    expect(screen.queryByText('Next bill is unavailable.')).toBeNull();
  });

  test('an administrator of a yearly subscription, who is sent neither its price nor its next charge, sees no price, billing day or next bill', async () => {
    mountBilling({ role: 'admin', billing: TEAM_YEARLY });

    const card = await screen.findByTestId('billing-plan-card');
    expect(within(card).getByRole('heading', { name: 'Teams Pro' })).toBeTruthy();
    expect(within(card).getByText('Seats in use')).toBeTruthy();
    expect(within(card).queryByText('Price')).toBeNull();
    expect(within(card).queryByText('Next bill')).toBeNull();
    expect(card.textContent).not.toMatch(/\$|a month|a year|the 1st/);
  });

  test('counts the people still in the workspace as seats in use, not the people who left', async () => {
    mountBilling({ billing: { ...TEAM_PAID, members: 2, removedMembers: 3 } });

    const plan = within(await screen.findByRole('region', { name: 'Plan' }));
    expect(plan.getByText('Seats in use')).toBeTruthy();
    expect(plan.getByText('2')).toBeTruthy();
    expect(plan.queryByText('5')).toBeNull();
  });

  test('an administrator reads the plan with no billing actions', async () => {
    mountBilling({ role: 'admin' });

    expect(await screen.findByText('Only owners can manage billing.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Continue with monthly' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Manage billing' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Switch to Creator' })).toBeNull();
  });

  test('a team owner who added a card sees the next bill with no trial wording, and cancels from the danger zone, straight in the portal', async () => {
    const h = mountBilling({ billing: CARD_ADDED });

    const card = await screen.findByTestId('billing-plan-card');
    expect(await within(card).findByText(nextBill(NEXT_BILL))).toBeTruthy();
    expect(within(card).getByText('Active')).toBeTruthy();
    expect(card.textContent).toContain('$10 per seat a month');
    expect(screen.getByText('Seats in use')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Plan' })).getByText('3')).toBeTruthy();
    expect(card.textContent).not.toMatch(/trial/i);
    expect(within(card).queryByRole('button', { name: 'Switch to Creator' })).toBeNull();
    expect(within(card).queryByRole('button', { name: 'Change plan' })).toBeNull();
    expect(within(card).queryByRole('link', { name: 'Talk to sales' })).toBeNull();
    expect(within(card).getByRole('button', { name: 'Manage billing' })).toBeTruthy();

    const zone = within(await screen.findByRole('region', { name: 'Subscription' }));
    expect(zone.getByText('Cancel Teams Pro')).toBeTruthy();
    expect(zone.getByText('Stays active until January 1, 2027')).toBeTruthy();
    await h.user.click(zone.getByRole('button', { name: 'Cancel plan' }));

    const confirm = within(await screen.findByRole('alertdialog'));
    expect(confirm.getByRole('heading', { name: 'Cancel Teams Pro?' })).toBeTruthy();
    expect(
      confirm.getByText(
        "Nothing changes today, and you can keep Teams Pro until it ends. You'll finish in Stripe.",
      ),
    ).toBeTruthy();
    expect(confirm.getAllByRole('listitem')).toHaveLength(1);
    expect(confirm.getByText('January 1, 2027')).toBeTruthy();
    expect(
      confirm.getByText(
        'Teams Pro ends and the workspace becomes read-only unless an owner subscribes.',
      ),
    ).toBeTruthy();
    expect(confirm.queryByText(/days later/)).toBeNull();
    expect(confirm.getByRole('button', { name: 'Keep Teams Pro' })).toBeTruthy();
    const cancel = confirm.getByRole('button', { name: 'Cancel in Stripe' });
    expect(cancel.querySelector('.lucide-arrow-up-right')).not.toBeNull();
    await h.user.click(cancel);

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
    expect(calls(h.fake, 'workspaces.billing.portal.create')).toBe(1);
  });

  test('a paying team owner keeps Teams Pro by closing the cancel confirmation', async () => {
    const h = mountBilling({ billing: TEAM_PAID });

    const zone = within(await screen.findByRole('region', { name: 'Subscription' }));
    expect(zone.getByText('Stays active until February 1, 2027')).toBeTruthy();
    await h.user.click(zone.getByRole('button', { name: 'Cancel plan' }));

    const confirm = within(await screen.findByRole('alertdialog'));
    expect(confirm.getByText('February 1, 2027')).toBeTruthy();
    await h.user.click(confirm.getByRole('button', { name: 'Keep Teams Pro' }));

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(h.leave).not.toHaveBeenCalled();
    expect(calls(h.fake, 'workspaces.billing.portal.create')).toBe(0);
  });

  test('keeps the cancellation confirmation open when the billing refresh loses its connection', async () => {
    const h = mountBilling({ billing: TEAM_PAID });
    await h.user.click(await screen.findByRole('button', { name: 'Cancel plan' }));
    const confirm = within(await screen.findByRole('alertdialog'));

    const restore = h.fake.failEvery('workspaces.get', { answer: 'none', applied: false });
    onTestFinished(restore);
    await h.queries.refetchQueries({
      queryKey: settingsKeys(SCOPE.accountId).workspaceUsage(SCOPE.workspaceId),
      exact: true,
    });
    await h.settled();
    restore();

    expect(screen.getByRole('alertdialog')).toBeVisible();
    await h.user.click(confirm.getByRole('button', { name: 'Cancel in Stripe' }));
    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
  });

  test.each([
    ['an owner on the trial without a card', {}],
    ['an owner whose payment failed', { ...CARD_ADDED, billing: PAYMENT_FAILED }],
    ['an owner whose plan is ending', { ...CARD_ADDED, billing: ending(TRIAL_END) }],
    [
      'an owner of a read-only workspace',
      { plan: { id: PLAN_IDS.creator, name: 'Creator', trial: null }, billing: null },
    ],
  ] satisfies ReadonlyArray<readonly [string, BillingSeed]>)(
    '%s below the usage threshold sees no sales link or plan change action',
    async (_, billing) => {
      const { queries } = mountBilling({ billing, assetUsage: 89 });

      const card = await screen.findByTestId('billing-plan-card');
      if (billing.billing != null) {
        const keys = settingsKeys(SCOPE.accountId);
        await vi.waitFor(() =>
          expect(queries.getQueryState(keys.workspaceUsage(SCOPE.workspaceId))?.status).toBe(
            'success',
          ),
        );
      }
      expect(within(card).queryByRole('link', { name: 'Talk to sales' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Change plan' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Cancel plan' })).toBeNull();
    },
  );

  test('an administrator who cannot manage billing is not offered Talk to sales', async () => {
    mountBilling({ role: 'admin', billing: CARD_ADDED });

    expect(await screen.findByText('Only owners can manage billing.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Talk to sales' })).toBeNull();
  });

  test.each([
    ['an owner', 'owner'],
    ['an administrator', 'admin'],
  ] as const)('%s sees an informational alert when checkout is unavailable', async (_, role) => {
    mountBilling({ role, plans: TEAMS_PRO_NOT_SOLD });

    expect(
      await screen.findByText("Teams Pro can't be bought on this deployment yet."),
    ).toBeTruthy();
    expect(
      screen.getByText('Free until January 1, 2027. After that, the workspace is read-only.'),
    ).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Talk to sales' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Plan limits' })).toBeNull();
  });

  test('a button that opens Stripe marks it as external until it starts opening', async () => {
    const h = mountBilling({ billing: CARD_ADDED });
    const card = await screen.findByTestId('billing-plan-card');
    const manage = within(card).getByRole('button', { name: 'Manage billing' });
    expect(manage.querySelector('.lucide-arrow-up-right')).not.toBeNull();

    const opening = h.fake.hold('workspaces.billing.portal.create', { phase: 'request' });
    await h.user.click(manage);
    await opening.reached;
    expect(manage.getAttribute('aria-busy')).toBe('true');
    expect(manage.querySelector('.lucide-arrow-up-right')).toBeNull();
    opening.release();

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
  });

  test('a Stripe page that cannot be opened from the danger zone is reported once, in the confirmation', async () => {
    const h = mountBilling({ billing: CARD_ADDED });
    const card = await screen.findByTestId('billing-plan-card');
    h.fake.failNext('workspaces.billing.portal.create', { status: 503 });
    await h.user.click(within(card).getByRole('button', { name: 'Manage billing' }));
    expect((await within(card).findByRole('alert')).textContent).toBe(
      "Couldn't open Stripe. Try again.",
    );

    const zone = within(await screen.findByRole('region', { name: 'Subscription' }));
    await h.user.click(zone.getByRole('button', { name: 'Cancel plan' }));
    const confirm = within(await screen.findByRole('alertdialog'));
    expect(confirm.queryByRole('alert')).toBeNull();
    h.fake.failNext('workspaces.billing.portal.create', { status: 503 });
    await h.user.click(confirm.getByRole('button', { name: 'Cancel in Stripe' }));

    const failure = await confirm.findByRole('alert');
    expect(failure.textContent).toBe("Couldn't open Stripe. Try again.");
    await vi.waitFor(() => expect(calls(h.fake, 'workspaces.billing.portal.create')).toBe(2));
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(within(card).queryByRole('alert', { hidden: true })).toBeNull();
    expect(h.leave).not.toHaveBeenCalled();
  });

  test.each([
    { kind: 'the same failure', status: 503, message: "Couldn't open Stripe. Try again." },
    { kind: 'a different failure', status: 403, message: 'Only owners can manage billing.' },
  ])('shows one toast on each failed cancellation when the retry returns $kind', async (retry) => {
    const h = mountBilling({ billing: CARD_ADDED });
    const subscription = within(await screen.findByRole('region', { name: 'Subscription' }));
    await h.user.click(subscription.getByRole('button', { name: 'Cancel plan' }));
    const dialog = await screen.findByRole('alertdialog');
    const confirm = within(dialog);
    const operation = 'workspaces.billing.portal.create';
    const unavailable = "Couldn't open Stripe. Try again.";
    expect(toastTitles()).toEqual([]);
    const firstToasts = observeNewToasts();

    h.fake.failNext(operation, { status: 503 });
    await h.user.click(confirm.getByRole('button', { name: 'Cancel in Stripe' }));
    expect((await confirm.findByRole('alert')).textContent).toBe(unavailable);
    await h.settled();
    expect(calls(h.fake, operation)).toBe(1);
    expect(screen.getByRole('alertdialog')).toBe(dialog);
    expect.soft(await firstToasts.rendered()).toEqual({ published: 1, titles: [unavailable] });

    const retryToasts = observeNewToasts();
    const response = h.fake.hold(operation, { phase: 'answer' });
    onTestFinished(response.release);
    h.fake.failNext(operation, { status: retry.status });
    await h.user.click(confirm.getByRole('button', { name: 'Cancel in Stripe' }));
    await response.reached;
    await confirm.findByRole('button', { name: 'Opening Stripe' });
    response.release();
    expect((await confirm.findByRole('alert')).textContent).toBe(retry.message);
    await h.settled();
    expect(calls(h.fake, operation)).toBe(2);
    expect(screen.getByRole('alertdialog')).toBe(dialog);
    expect(h.leave).not.toHaveBeenCalled();
    expect.soft(await retryToasts.rendered()).toEqual({ published: 1, titles: [retry.message] });
  });

  test.each(['before', 'after'] as const)(
    'shows one cancellation toast when Billing refreshes %s the refusal',
    async (refresh) => {
      const h = mountBilling({ billing: CARD_ADDED });
      const subscription = within(await screen.findByRole('region', { name: 'Subscription' }));
      await h.user.click(subscription.getByRole('button', { name: 'Cancel plan' }));
      const dialog = within(await screen.findByRole('alertdialog'));
      const operation = 'workspaces.billing.portal.create';
      const unavailable = "Couldn't open Stripe. Try again.";
      const failureToasts = observeNewToasts();
      const response = h.fake.hold(operation, { phase: 'answer' });
      onTestFinished(response.release);
      h.fake.failNext(operation, { status: 503 });
      await h.user.click(dialog.getByRole('button', { name: 'Cancel in Stripe' }));
      await response.reached;

      if (refresh === 'after') {
        response.release();
        expect((await dialog.findByRole('alert')).textContent).toBe(unavailable);
        await h.settled();
        expect
          .soft(await failureToasts.rendered())
          .toEqual({ published: 1, titles: [unavailable] });
      }

      h.fake.setBilling('ws_acme', { billing: ending(TRIAL_END) });
      await h.queries.refetchQueries({
        queryKey: settingsKeys(SCOPE.accountId).workspaceUsage(SCOPE.workspaceId),
      });
      await within(screen.getByTestId('billing-plan-card')).findByText('Ending');
      expect(screen.queryByRole('alertdialog')).toBeNull();
      if (refresh === 'before') response.release();
      await h.settled();

      expect(calls(h.fake, operation)).toBe(1);
      expect(h.leave).not.toHaveBeenCalled();
      if (refresh === 'before') {
        expect((await failureToasts.rendered()).titles).toEqual([unavailable]);
      }
      expect(failureToasts.publishedCount()).toBe(1);
      const tray = screen.getByRole('region', { name: 'Notifications' });
      expect(within(tray).getByRole('dialog')).toHaveAccessibleName(
        refresh === 'before' ? unavailable : 'There was a problem',
      );
    },
  );

  test('a Stripe page that cannot be opened is reported at the button and the owner stays', async () => {
    const h = mountBilling();
    h.fake.failNext('workspaces.billing.checkout.create', { status: 503 });

    await h.user.click(await screen.findByRole('button', { name: 'Continue with monthly' }));

    expect((await screen.findByRole('alert')).textContent).toBe("Couldn't open Stripe. Try again.");
    expect(h.leave).not.toHaveBeenCalled();
    expect(
      (screen.getByRole('button', { name: 'Continue with monthly' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  const ALREADY_SUBSCRIBED: SettingsApiFailure = {
    status: 409,
    data: { reason: 'already_subscribed', retryable: false, reasons: ['already_subscribed'] },
  };

  test('Checkout for a workspace that already has a subscription opens the customer portal instead', async () => {
    const h = mountBilling();
    h.fake.failNext('workspaces.billing.checkout.create', ALREADY_SUBSCRIBED);

    await h.user.click(await screen.findByRole('button', { name: 'Continue with monthly' }));

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
    expect(calls(h.fake, 'workspaces.billing.checkout.create')).toBe(1);
    expect(calls(h.fake, 'workspaces.billing.portal.create')).toBe(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a subscribed workspace whose portal cannot be opened either is reported at the button', async () => {
    const h = mountBilling();
    h.fake.failNext('workspaces.billing.checkout.create', ALREADY_SUBSCRIBED);
    h.fake.failNext('workspaces.billing.portal.create', { status: 503 });

    await h.user.click(await screen.findByRole('button', { name: 'Continue with monthly' }));

    expect((await screen.findByRole('alert')).textContent).toBe("Couldn't open Stripe. Try again.");
    expect(calls(h.fake, 'workspaces.billing.portal.create')).toBe(1);
    expect(h.leave).not.toHaveBeenCalled();
    const retry = screen.getByRole('button', {
      name: 'Continue with monthly',
    }) as HTMLButtonElement;
    expect(retry.disabled).toBe(false);
    expect(retry.getAttribute('aria-disabled')).not.toBe('true');
    h.fake.failNext('workspaces.billing.checkout.create', ALREADY_SUBSCRIBED);

    await h.user.click(retry);

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
    expect(calls(h.fake, 'workspaces.billing.checkout.create')).toBe(2);
    expect(calls(h.fake, 'workspaces.billing.portal.create')).toBe(2);
  });

  test('a subscribed workspace whose owner lost billing access is told so, not shown the Checkout refusal', async () => {
    const h = mountBilling();
    h.fake.failNext('workspaces.billing.checkout.create', ALREADY_SUBSCRIBED);
    h.fake.failNext('workspaces.billing.portal.create', { status: 403 });

    await h.user.click(await screen.findByRole('button', { name: 'Continue with monthly' }));

    expect((await screen.findByRole('alert')).textContent).toBe('Only owners can manage billing.');
    expect(h.leave).not.toHaveBeenCalled();
  });

  test('leaving Billing before Checkout answers sends the owner to neither Checkout nor the portal', async () => {
    const h = mountBilling({ leaveable: true });
    const reply = h.fake.hold('workspaces.billing.checkout.create', { phase: 'answer' });
    onTestFinished(reply.release);
    h.fake.failNext('workspaces.billing.checkout.create', ALREADY_SUBSCRIBED);
    await h.user.click(await screen.findByRole('button', { name: 'Continue with monthly' }));
    await reply.reached;

    await h.user.click(screen.getByRole('button', { name: 'Leave' }));
    reply.release();
    await h.settled();

    expect(calls(h.fake, 'workspaces.billing.portal.create')).toBe(0);
    expect(h.leave).not.toHaveBeenCalled();
  });

  test('leaving Billing before Checkout answers with its page does not send the owner to Stripe', async () => {
    const h = mountBilling({ leaveable: true });
    const reply = h.fake.hold('workspaces.billing.checkout.create', { phase: 'answer' });
    onTestFinished(reply.release);
    await h.user.click(await screen.findByRole('button', { name: 'Continue with monthly' }));
    await reply.reached;

    await h.user.click(screen.getByRole('button', { name: 'Leave' }));
    expect(screen.queryByRole('button', { name: 'Continue with monthly' })).toBeNull();
    reply.release();
    await h.settled();

    expect(calls(h.fake, 'workspaces.billing.checkout.create')).toBe(1);
    expect(h.leave).not.toHaveBeenCalled();
  });

  test.each([
    {
      what: 'Checkout on a deployment that does not sell the plan',
      billing: undefined,
      button: 'Continue with monthly',
      operation: 'workspaces.billing.checkout.create',
      failure: { status: 409, data: { reason: 'billing_not_configured', retryable: false } },
      message: "This plan can't be bought on this deployment.",
    },
    {
      what: 'the portal for someone who is no longer an owner',
      billing: CARD_ADDED,
      button: 'Manage billing',
      operation: 'workspaces.billing.portal.create',
      failure: { status: 403 },
      message: 'Only owners can manage billing.',
    },
    {
      what: 'the portal of a workspace nobody has added a card for',
      billing: CARD_ADDED,
      button: 'Manage billing',
      operation: 'workspaces.billing.portal.create',
      failure: { status: 409, data: { reason: 'no_billing_account', retryable: false } },
      message: 'Add a card first.',
    },
  ] satisfies ReadonlyArray<{
    readonly what: string;
    readonly billing: BillingSeed | undefined;
    readonly button: string;
    readonly operation: Parameters<SettingsApiFake['failNext']>[0];
    readonly failure: SettingsApiFailure;
    readonly message: string;
  }>)(
    '$what refused by the server says why at the button',
    async ({ billing, button, operation, failure, message }) => {
      const h = mountBilling(billing === undefined ? {} : { billing });
      h.fake.failNext(operation, failure);

      await h.user.click(await screen.findByRole('button', { name: button }));

      expect((await screen.findByRole('alert')).textContent).toBe(message);
      await vi.waitFor(() => expect(toastTitles()).toContain(message));
      expect(h.leave).not.toHaveBeenCalled();
    },
  );

  test('offers Checkout when Stripe has a price without a fixed amount', async () => {
    const h = mountBilling({
      kind: 'personal',
      billing: { plan: MAX_TRIAL },
      plans: [
        CREATOR_PLAN,
        {
          ...MAX_PLAN,
          prices: [{ interval: 'month', unitAmount: null, currency: 'usd', perSeat: false }],
        },
        TEAMS_PRO_PLAN,
      ],
    });

    await h.user.click(await screen.findByRole('button', { name: 'Add a card' }));
    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
  });

  test('shows the current subscription when the cached workspace list still shows the trial', async () => {
    const h = mountBilling();
    const read = h.fake.hold('workspaces.get', { phase: 'request' });
    onTestFinished(read.release);
    await read.reached;
    expect(listedAcme(h)?.billing).toBeNull();
    h.fake.setBilling('ws_acme', paidBy(CARD_ADDED));
    read.release();

    expect(await screen.findByText(nextBill(NEXT_BILL))).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Continue with monthly' })).toBeNull();
    expect(listedAcme(h)?.billing).toBeNull();
  });

  test('continues to confirm Checkout after the first billing preview fails', async () => {
    controlTimers();
    const h = mountBilling({ returned: { kind: 'checkout-success' } });
    const restore = h.fake.failEvery('workspaces.get', { status: 500 });
    onTestFinished(restore);
    expect(await screen.findByText('unavailable')).toBeVisible();
    await anotherRead(h);

    restore();
    h.fake.setBilling('ws_acme', paidBy(CARD_ADDED));
    await anotherRead(h);

    expect(await screen.findByText(nextBill(NEXT_BILL))).toBeVisible();
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));
  });

  test('after Checkout the page keeps reading the workspace until the subscription shows, then stops and announces the card added', async () => {
    controlTimers();
    const h = mountBilling({ returned: { kind: 'checkout-success' } });

    expect(await screen.findByText('Confirming your payment')).toBeTruthy();
    expect(h.clearReturn).toHaveBeenCalledTimes(1);
    await anotherRead(h);
    await anotherRead(h);
    h.fake.setBilling('ws_acme', paidBy(CARD_ADDED));
    await anotherRead(h);

    expect(await screen.findByText(nextBill(NEXT_BILL))).toBeTruthy();
    await vi.waitFor(() =>
      expect(toastTitles()).toContain('Card added. Your next bill is on January 1, 2027.'),
    );
    expect(screen.queryByText('Confirming your payment')).toBeNull();
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));
    const subscribed = reads(h);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(reads(h)).toBe(subscribed);
  });

  test('after Checkout confirms, the page shows the subscription while the workspace list refreshes, and stays confirmed when that refresh still lacks it', async () => {
    controlTimers();
    const h = mountBilling({ returned: { kind: 'checkout-success' } });

    expect(await screen.findByText('Confirming your payment')).toBeTruthy();
    const listRefresh = h.fake.hold('workspaces.list', { phase: 'request' });
    onTestFinished(listRefresh.release);
    h.fake.setBilling('ws_acme', paidBy(CARD_ADDED));
    await anotherRead(h);
    await listRefresh.reached;

    expect(await screen.findByText(nextBill(NEXT_BILL))).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Continue with monthly' })).toBeNull();
    h.fake.setBilling('ws_acme', { billing: null });
    listRefresh.release();
    await vi.waitFor(() => expect(listedAcme(h)?.billing).toBeNull());
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));
    const settled = reads(h);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(reads(h)).toBe(settled);
    expect(screen.queryByText('Confirming your payment')).toBeNull();
    expect(screen.getByText(nextBill(NEXT_BILL))).toBeTruthy();
  });

  test('after Checkout confirms and the workspace list shows the subscription, a later read without it shows the workspace unsubscribed again', async () => {
    controlTimers();
    const h = mountBilling({ returned: { kind: 'checkout-success' } });

    expect(await screen.findByText('Confirming your payment')).toBeTruthy();
    h.fake.setBilling('ws_acme', paidBy(CARD_ADDED));
    await anotherRead(h);
    await vi.waitFor(() => expect(listedAcme(h)?.billing).not.toBeNull());
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));
    expect(await screen.findByText(nextBill(NEXT_BILL))).toBeTruthy();

    h.fake.setBilling('ws_acme', { billing: null });
    for (const queryKey of workspaceReads(SCOPE.accountId))
      void h.queries.invalidateQueries({ queryKey });
    await vi.waitFor(() => expect(listedAcme(h)?.billing).toBeNull());

    expect(await screen.findByRole('button', { name: 'Continue with monthly' })).toBeTruthy();
    expect(screen.queryByText(nextBill(NEXT_BILL))).toBeNull();
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));
    const settled = reads(h);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads(h)).toBe(settled);
    expect(screen.queryByText('Confirming your payment')).toBeNull();
  });

  test('a confirmation that outlasts its window reads billing again at once on Try again and confirms', async () => {
    controlTimers();
    const h = mountBilling({ returned: { kind: 'checkout-success' } });

    expect(await screen.findByText('Confirming your payment')).toBeTruthy();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await screen.findByText("Our records don't show your payment yet.")).toBeTruthy();
    const poll = await nextReadHeld(h);
    onTestFinished(poll.release);
    const before = reads(h);
    const retry = h.fake.hold('workspaces.get', { phase: 'request' });
    onTestFinished(retry.release);

    await h.user.click(screen.getByRole('button', { name: 'Try again' }));
    await retry.reached;
    expect(reads(h)).toBe(before + 1);
    h.fake.setBilling('ws_acme', paidBy(CARD_ADDED));
    retry.release();

    expect(await screen.findByText(nextBill(NEXT_BILL))).toBeTruthy();
    await vi.waitFor(() =>
      expect(screen.queryByText("Our records don't show your payment yet.")).toBeNull(),
    );
  });

  test('a portal return reads the billing preview once and shows no confirmation', async () => {
    controlTimers();
    const h = mountBilling({ returned: { kind: 'portal-return' }, billing: CARD_ADDED });

    expect(await screen.findByText(nextBill(NEXT_BILL))).toBeTruthy();
    expect(h.clearReturn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(calls(h.fake, 'workspaces.list')).toBe(1);
    expect(reads(h)).toBe(0);
    expect(
      h.fake.requests.filter(
        (request) =>
          request.operation === 'workspaces.get' && request.params.includeUsage === 'true',
      ),
    ).toHaveLength(1);
    expect(screen.queryByText('Confirming your payment')).toBeNull();
  });

  test('a cancelled Checkout return reads the billing preview once and shows no confirmation', async () => {
    controlTimers();
    const h = mountBilling({ returned: { kind: 'checkout-cancelled', pricedSeats: null } });

    expect(await screen.findByRole('button', { name: 'Continue with monthly' })).toBeTruthy();
    expect(h.clearReturn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(calls(h.fake, 'workspaces.list')).toBe(1);
    expect(reads(h)).toBe(0);
    expect(
      h.fake.requests.filter(
        (request) =>
          request.operation === 'workspaces.get' && request.params.includeUsage === 'true',
      ),
    ).toHaveLength(1);
    expect(screen.queryByText('Confirming your payment')).toBeNull();
  });

  test('a cancelled Checkout priced for fewer seats than the team now has says nothing was charged and how many seats to add a card for', async () => {
    const h = mountBilling({
      returned: { kind: 'checkout-cancelled', pricedSeats: 2 },
      billing: { members: 3 },
    });

    const title = await screen.findByText(
      'Nothing was charged. Someone joined or left this workspace while you were paying.',
    );
    expect(title.closest('[role="status"]')?.textContent).toBe(
      'Nothing was charged. Someone joined or left this workspace while you were paying.Add a card to pay for 3 seats.',
    );
    await h.user.click(
      within(screen.getByTestId('billing-plan-card')).getByRole('button', {
        name: 'Continue with monthly',
      }),
    );

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
  });

  test.each([
    {
      case: 'priced for the seats the team has',
      pricedSeats: 3,
      billing: { members: 3 },
      action: 'Continue with monthly',
    },
    {
      case: 'priced for the one seat a team with no members is billed',
      pricedSeats: 1,
      billing: { members: 0 },
      action: 'Continue with monthly',
    },
    {
      case: 'with no seat count',
      pricedSeats: null,
      billing: { members: 3 },
      action: 'Continue with monthly',
    },
    {
      case: 'for a team that already pays',
      pricedSeats: 2,
      billing: TEAM_PAID,
      action: 'Manage billing',
    },
  ])(
    'a cancelled Checkout return $case shows no stopped payment',
    async ({ pricedSeats, billing, action }) => {
      mountBilling({ returned: { kind: 'checkout-cancelled', pricedSeats }, billing });

      expect(await screen.findByRole('button', { name: action })).toBeTruthy();
      expect(screen.queryByText(/Nothing was charged/)).toBeNull();
    },
  );

  test.each([
    {
      who: 'on the trial',
      billing: { plan: MAX_TRIAL },
      button: 'Change plan',
      surface: () => screen.findByTestId('billing-plan-card'),
    },
    {
      who: 'who left the trial early',
      billing: LEFT_EARLY,
      button: 'Back to Max trial',
      surface: () => screen.findByRole('region', { name: 'Plans' }),
    },
  ])(
    'a personal owner $who is offered no trial change while a Checkout return is confirming, until the page stops reading billing 60 seconds after the return',
    async ({ billing, button, surface }) => {
      controlTimers();
      mountBilling({ kind: 'personal', billing, returned: { kind: 'checkout-success' } });

      const where = within(await surface());
      expect(screen.getByText('Confirming your payment')).toBeTruthy();
      expect(where.queryByRole('button', { name: button })).toBeNull();
      expect(where.queryByRole('button', { name: 'Upgrade to Max' })).toBeNull();
      for (let elapsed = 0; elapsed < 40_000; elapsed += 2_000)
        await vi.advanceTimersByTimeAsync(2_000);
      expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
      expect(where.queryByRole('button', { name: button })).toBeNull();
      expect(where.queryByRole('button', { name: 'Upgrade to Max' })).toBeNull();
      for (let elapsed = 0; elapsed < 22_000; elapsed += 2_000)
        await vi.advanceTimersByTimeAsync(2_000);

      expect(await where.findByRole('button', { name: button })).toBeTruthy();
    },
  );

  test('a personal owner on the trial finds Change plan again once the Checkout return confirms the card', async () => {
    controlTimers();
    const h = mountBilling({
      kind: 'personal',
      billing: { plan: MAX_TRIAL },
      returned: { kind: 'checkout-success' },
    });

    const card = within(await screen.findByTestId('billing-plan-card'));
    expect(card.queryByRole('button', { name: 'Change plan' })).toBeNull();
    const held = await nextReadHeld(h);
    expect(screen.getByText('Confirming your payment')).toBeTruthy();
    h.fake.setBilling('ws_acme', paidBy({ ...CARD_ADDED, plan: MAX_TRIAL }));
    held.release();

    expect(await card.findByRole('button', { name: 'Manage billing' })).toBeTruthy();
    await vi.waitFor(() => expect(screen.queryByText('Confirming your payment')).toBeNull());
    expect(card.getByRole('button', { name: 'Change plan' })).toBeTruthy();
  });

  test('after Checkout the page goes on reading billing past 30 seconds while no subscription shows, and stops 60 seconds after the return', async () => {
    controlTimers();
    const h = mountBilling({ returned: { kind: 'checkout-success' } });
    await vi.waitFor(() => expect(reads(h)).toBe(1));

    for (let elapsed = 0; elapsed < 54_000; elapsed += 2_000)
      await vi.advanceTimersByTimeAsync(2_000);
    await anotherRead(h);
    for (let elapsed = 0; elapsed < 10_000; elapsed += 2_000)
      await vi.advanceTimersByTimeAsync(2_000);
    const atCeiling = reads(h);
    await vi.advanceTimersByTimeAsync(20_000);

    expect(reads(h)).toBe(atCeiling);
  });

  test('leaving Billing while the payment is still confirming stops reading billing', async () => {
    controlTimers();
    const h = mountSettingsSection(({ host }) => <LeavableBilling host={host} />, {
      workspaces: [{ ...acme(), members: activeMembers(1) }],
    });
    await vi.waitFor(() => expect(reads(h)).toBe(1));
    await anotherRead(h);

    await h.user.click(screen.getByRole('button', { name: 'Leave Billing' }));
    expect(await screen.findByText('Members')).toBeTruthy();
    const left = reads(h);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(reads(h)).toBe(left);
  });

  test('an administrator landing on a Stripe return only drops the parameters and reads billing once', async () => {
    controlTimers();
    const h = mountBilling({ role: 'admin', returned: { kind: 'checkout-success' } });

    expect(await screen.findByText('Only owners can manage billing.')).toBeTruthy();
    expect(h.clearReturn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(calls(h.fake, 'workspaces.list')).toBe(1);
    expect(reads(h)).toBe(0);
    expect(
      h.fake.requests.filter(
        (request) =>
          request.operation === 'workspaces.get' && request.params.includeUsage === 'true',
      ),
    ).toHaveLength(1);
    expect(screen.queryByText('Confirming your payment')).toBeNull();
  });

  describe('a yearly subscription', () => {
    const SWITCH_DATE = '2027-11-02T12:00:00.000Z';

    async function seatExplanation(h: ReturnType<typeof mountBilling>) {
      await h.user.click(await screen.findByRole('button', { name: 'How seats are billed' }));
      return (await screen.findByRole('dialog', { name: 'How seats are billed' })).textContent;
    }

    test('an owner paying yearly sees the yearly price, the renewal date and the next bill, and nothing billed by the month', async () => {
      const h = mountBilling({ billing: TEAM_YEARLY });

      const card = await screen.findByTestId('billing-plan-card');
      expect(within(card).getByText('Active')).toBeTruthy();
      expect(within(card).getByText('$120 per seat a year')).toBeTruthy();
      expect(await within(card).findByText(nextBill('Next billNovember 2, 2027$480'))).toBeTruthy();
      expect(within(card).queryByRole('radiogroup', { name: 'Billing period' })).toBeNull();
      expect(card.textContent).not.toMatch(/a month|the 1st/);
      expect(await seatExplanation(h)).not.toMatch(/month|the 1st/);
    });

    test('an owner whose yearly subscription is in its free trial sees the yearly price and the first bill at the trial end', async () => {
      const h = mountBilling({
        billing: {
          plan: TRIAL_PLAN,
          billing: {
            status: 'trialing',
            cancelAt: null,
            price: ownPrice('year', true),
            nextCharge: { dueAt: TRIAL_END, amount: 36000, currency: 'usd' },
          },
          members: 3,
        },
      });

      const card = await screen.findByTestId('billing-plan-card');
      expect(within(card).getByText('$120 per seat a year')).toBeTruthy();
      expect(await within(card).findByText(nextBill('Next billJanuary 1, 2027$360'))).toBeTruthy();
      expect(card.textContent).not.toMatch(/a month|the 1st/);
      const explanation = await seatExplanation(h);
      expect(explanation).toContain('After the trial');
      expect(explanation).not.toMatch(/month|the 1st/);
    });

    test('an owner whose yearly subscription switches to monthly at renewal sees the yearly price and the monthly next bill', async () => {
      mountBilling({
        billing: {
          ...TEAM_YEARLY,
          billing: {
            ...TEAM_YEARLY.billing,
            nextCharge: { dueAt: SWITCH_DATE, amount: 4000, currency: 'usd' },
          },
        },
      });

      const card = await screen.findByTestId('billing-plan-card');
      expect(within(card).getByText('$120 per seat a year')).toBeTruthy();
      expect(await within(card).findByText(nextBill('Next billNovember 2, 2027$40'))).toBeTruthy();
    });

    test('a personal owner paying yearly sees the yearly Max price in Change plan', async () => {
      const h = mountBilling({
        kind: 'personal',
        billing: {
          plan: { id: PLAN_IDS.max, name: 'Max', trial: null },
          billing: {
            status: 'active',
            cancelAt: null,
            price: ownPrice('year', false),
            nextCharge: { dueAt: SWITCH_DATE, amount: 12000, currency: 'usd' },
          },
        },
      });

      const card = await screen.findByTestId('billing-plan-card');
      expect(within(card).getByText('$120 a year')).toBeTruthy();
      await h.user.click(within(card).getByRole('button', { name: 'Change plan' }));

      const dialog = await screen.findByRole('dialog', { name: 'Change plan' });
      const max = within(dialog).getByText('Max').closest('li') as HTMLElement;
      expect(max.textContent).toContain('$120 a year');
      expect(dialog.textContent).not.toMatch(/a month|the 1st/);
    });
  });

  describe('switching a monthly subscription to annual', () => {
    function portalBodies(fake: SettingsApiFake) {
      return fake.requests
        .filter((request) => request.operation === 'workspaces.billing.portal.create')
        .map((request) => request.body);
    }

    test('an owner paying monthly opens the Stripe page that confirms the switch to annual', async () => {
      const h = mountBilling({ billing: TEAM_PAID });

      const card = await screen.findByTestId('billing-plan-card');
      expect(within(card).getByText('$10 per seat a month')).toBeTruthy();
      await h.user.click(within(card).getByRole('button', { name: 'Switch to annual' }));

      await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.portal));
      expect(portalBodies(h.fake)).toEqual([{ switchTo: 'year' }]);
    });

    test.each([
      { who: 'an administrator', role: 'admin', billing: TEAM_PAID, plans: undefined },
      { who: 'an owner paying yearly', role: 'owner', billing: TEAM_YEARLY, plans: undefined },
      {
        who: 'an owner whose subscription is set to end',
        role: 'owner',
        billing: {
          ...TEAM_PAID,
          billing: { ...TEAM_PAID.billing, cancelAt: '2027-02-01T00:00:00.000Z', nextCharge: null },
        },
        plans: undefined,
      },
      {
        who: 'an owner whose payment failed',
        role: 'owner',
        billing: { ...TEAM_PAID, billing: PAYMENT_FAILED },
        plans: undefined,
      },
      {
        who: 'an owner of a plan sold monthly only',
        role: 'owner',
        billing: TEAM_PAID,
        plans: [CREATOR_PLAN, MAX_PLAN, monthlyOnly(TEAMS_PRO_PLAN)],
      },
    ] as const)('$who is not offered the switch to annual', async ({ role, billing, plans }) => {
      mountBilling({ role, billing, ...(plans === undefined ? {} : { plans }) });

      const card = await screen.findByTestId('billing-plan-card');
      expect(within(card).getByText('Teams Pro')).toBeTruthy();
      expect(within(card).queryByRole('button', { name: 'Switch to annual' })).toBeNull();
    });

    test.each([
      {
        refusal: refusalData({ reason: 'not_switchable' }),
        message: "This subscription can't switch to annual billing right now.",
      },
      {
        refusal: refusalData({ reason: 'switch_after_trial', retryAt: '2027-02-01T00:00:00.000Z' }),
        message: 'You can switch to annual billing when your trial ends.',
      },
    ])(
      'a $refusal.reason refusal explains the switch restriction on the plan card',
      async ({ refusal, message }) => {
        const h = mountBilling({ billing: TEAM_PAID });
        const card = await screen.findByTestId('billing-plan-card');
        h.fake.failNext('workspaces.billing.portal.create', {
          status: 409,
          data: { ...refusal, reasons: [refusal.reason] },
        });

        await h.user.click(within(card).getByRole('button', { name: 'Switch to annual' }));

        expect((await within(card).findByRole('alert')).textContent).toBe(message);
        expect(h.leave).not.toHaveBeenCalled();
      },
    );
  });

  test('a personal owner on the free plan chooses yearly Max and upgrades through Checkout for a year', async () => {
    const h = mountBilling({
      kind: 'personal',
      billing: { plan: { id: PLAN_IDS.creator, name: 'Creator', trial: null }, billing: null },
    });

    const plans = within(await screen.findByRole('region', { name: 'Plans' }));
    const max = within(plans.getByText('Max').closest('li') as HTMLElement);
    expect(max.getByText('a month', { exact: false }).textContent).toBe('$10 a month');
    await h.user.click(
      within(max.getByRole('radiogroup', { name: 'Billing period' })).getByRole('radio', {
        name: 'Yearly',
      }),
    );

    expect((await max.findByText('a year', { exact: false })).textContent).toBe('$120 a year');
    expect(plans.getAllByRole('radiogroup')).toHaveLength(1);
    await h.user.click(max.getByRole('button', { name: 'Upgrade to Max' }));

    await vi.waitFor(() => expect(h.leave).toHaveBeenCalledWith(h.fake.sessionUrls.checkout));
    expect(checkoutBodies(h.fake)).toEqual([{ interval: 'year' }]);
  });

  test('a yearly Checkout refused because the plan has no yearly price any more says so at the button', async () => {
    const h = mountBilling();
    h.fake.failNext('workspaces.billing.checkout.create', {
      status: 409,
      data: { reason: 'interval_not_offered', retryable: false, reasons: ['interval_not_offered'] },
    });

    const plan = within(await screen.findByRole('region', { name: 'Plan' }));
    await h.user.click(plan.getByRole('radio', { name: 'Yearly' }));
    await h.user.click(plan.getByRole('button', { name: 'Continue with yearly' }));

    expect((await screen.findByRole('alert')).textContent).toBe(
      "This billing period can't be bought right now. Choose the other one.",
    );
    expect(h.leave).not.toHaveBeenCalled();
    expect(toastTitles()).toContain(
      "This billing period can't be bought right now. Choose the other one.",
    );

    await h.user.click(plan.getByRole('radio', { name: 'Monthly' }));

    expect(plan.getByRole('button', { name: 'Continue with monthly' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(toastTitles()).not.toContain(
      "This billing period can't be bought right now. Choose the other one.",
    );
  });

  test('a Checkout refused because the plan has no offer at all stays reported after the owner changes period', async () => {
    const h = mountBilling();
    h.fake.failNext('workspaces.billing.checkout.create', {
      status: 409,
      data: {
        reason: 'billing_not_configured',
        retryable: false,
        reasons: ['billing_not_configured'],
      },
    });

    const plan = within(await screen.findByRole('region', { name: 'Plan' }));
    await h.user.click(plan.getByRole('button', { name: 'Continue with monthly' }));
    const refusal = (await screen.findByRole('alert')).textContent;

    await h.user.click(plan.getByRole('radio', { name: 'Yearly' }));

    expect(plan.getByRole('button', { name: 'Continue with yearly' })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe(refusal);
  });

  describe('the Trial tag in Change plan', () => {
    withAppStylesheet();

    test.each(THEME_CASES)(
      'sits on the dialog surface with no patch around it in the $id $kind theme',
      async (theme) => {
        const h = mountBilling({ kind: 'personal', billing: { plan: MAX_TRIAL } });
        const { dialog } = await openTrialChangePlan(h);
        applyTheme(theme);
        await settleAnimations();
        expect(document.documentElement.classList.contains('dark')).toBe(theme.kind === 'dark');

        const tag = within(dialog).getByText('Trial');
        expect(backdropWithinCard(tag)).toBe(getComputedStyle(dialog).backgroundColor);
      },
    );
  });
});

function backdropWithinCard(tag: HTMLElement): string | null {
  const card = tag.closest('li');
  for (let node = tag.parentElement; node !== null && node !== card; node = node.parentElement) {
    const color = getComputedStyle(node).backgroundColor;
    if (color !== 'rgba(0, 0, 0, 0)') return color;
  }
  return null;
}

test.each(['owner', 'admin'] as const)(
  'a team %s sees the Subscription danger zone exactly when managesWorkspaceBilling says so',
  async (role) => {
    const h = mountBilling({ role, billing: CARD_ADDED });
    const listed = workspaceListReadOptions(h.host, SCOPE).queryKey;
    await screen.findByTestId('billing-plan-card');
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));

    const entry = h.queries
      .getQueryData(listed)
      ?.items.find((item) => item.id === SCOPE.workspaceId);
    if (entry === undefined) throw new Error('Acme is not in the workspace list.');
    const offered = managesWorkspaceBilling(entry);
    expect(offered).toBe(role === 'owner');
    expect(screen.queryByRole('region', { name: 'Subscription' }) !== null).toBe(offered);
  },
);
