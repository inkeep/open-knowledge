import {
  type MeasureId,
  type PublicApiOutputs,
  readWorkspaceCapabilities,
  whyNot,
} from '@inkeep/openknowledge-core/public-api';
import {
  knownPlanPriceInterval,
  type PlanPriceInterval,
} from '@inkeep/openknowledge-core/public-api-values';
import type { KindOffer, OfferedPlan } from '@/lib/plan-offers';
import { msUntil } from '@/lib/time';
import { absoluteTime } from '@/lib/time-display';

type WorkspaceEntry = PublicApiOutputs['workspaces']['list']['items'][number];
export type WorkspacePlan = WorkspaceEntry['plan'];
export type WorkspaceBilling = WorkspaceEntry['billing'];
export type WorkspaceTrial = WorkspaceEntry['trial'];
export type BillingPlan = OfferedPlan;
export type BillingPlanLimit = BillingPlan['limits'][number];

export interface WorkspaceBillingView {
  readonly plan: WorkspacePlan;
  readonly trial: WorkspaceTrial;
  readonly billing: WorkspaceBilling;
  readonly plans: Pick<KindOffer, 'paid' | 'free'>;
}

export type BillingStateKind =
  | 'trial'
  | 'card-added'
  | 'paid'
  | 'payment-failed'
  | 'ending'
  | 'free'
  | 'no-subscription'
  | 'read-only';

export interface WorkspaceAccess {
  readonly state: 'full' | 'read_only';
  readonly readOnlyAt: string | null;
}

export function workspaceAccessOf(
  entry: Pick<WorkspaceEntry, 'capabilities' | 'trial' | 'billing'>,
): WorkspaceAccess {
  const reasons = whyNot(readWorkspaceCapabilities(entry.capabilities), 'createBrains');
  return {
    state: reasons.includes('workspace_read_only') ? 'read_only' : 'full',
    readOnlyAt: isSubscribed(entry) ? null : activeTrialEnd(entry.trial),
  };
}

export type BillingArrival =
  | { readonly kind: 'checkout-start'; readonly interval: PlanPriceInterval }
  | { readonly kind: 'checkout-success' }
  | { readonly kind: 'checkout-cancelled'; readonly pricedSeats: number | null }
  | { readonly kind: 'portal-return' };

const BILLING_CHECKOUT_START = 'start';

export interface BillingCheckoutStart {
  readonly checkout: typeof BILLING_CHECKOUT_START;
  readonly interval?: PlanPriceInterval;
}

export interface BillingSearch {
  readonly checkout?: typeof BILLING_CHECKOUT_START | 'success' | 'cancelled';
  readonly interval?: PlanPriceInterval;
  readonly seats?: number;
  readonly portal?: 'return';
}

function searchedInterval(
  search: Readonly<Record<string, unknown>>,
): PlanPriceInterval | undefined {
  return typeof search.interval === 'string' ? knownPlanPriceInterval(search.interval) : undefined;
}

export function billingCheckoutStart(
  search: Readonly<Record<string, unknown>>,
): Partial<BillingCheckoutStart> {
  if (search.checkout !== BILLING_CHECKOUT_START) return {};
  const interval = searchedInterval(search);
  return { checkout: BILLING_CHECKOUT_START, ...(interval === undefined ? {} : { interval }) };
}

export function billingCheckoutHref(href: string, interval: PlanPriceInterval): string {
  const url = new URL(href);
  url.searchParams.set('checkout', BILLING_CHECKOUT_START);
  if (interval !== 'month') url.searchParams.set('interval', interval);
  return url.href;
}

export function billingSearch(search: Readonly<Record<string, unknown>>): BillingSearch {
  const checkout =
    search.checkout === BILLING_CHECKOUT_START ||
    search.checkout === 'success' ||
    search.checkout === 'cancelled'
      ? search.checkout
      : undefined;
  const interval = checkout === BILLING_CHECKOUT_START ? searchedInterval(search) : undefined;
  const seats =
    typeof search.seats === 'number' && Number.isSafeInteger(search.seats) && search.seats > 0
      ? search.seats
      : undefined;
  const portal = search.portal === 'return' ? search.portal : undefined;
  return {
    ...(checkout === undefined ? {} : { checkout }),
    ...(interval === undefined ? {} : { interval }),
    ...(seats === undefined ? {} : { seats }),
    ...(portal === undefined ? {} : { portal }),
  };
}

export function billingArrivalOf(search: BillingSearch): BillingArrival | null {
  if (search.checkout === BILLING_CHECKOUT_START)
    return { kind: 'checkout-start', interval: search.interval ?? 'month' };
  if (search.checkout === 'success') return { kind: 'checkout-success' };
  if (search.checkout === 'cancelled')
    return { kind: 'checkout-cancelled', pricedSeats: search.seats ?? null };
  if (search.portal === 'return') return { kind: 'portal-return' };
  return null;
}

export function isSubscribed(answer: { readonly billing?: WorkspaceBilling }): boolean {
  return answer.billing !== undefined && answer.billing !== null;
}

export function changedBilledSeats(
  members: number | null,
  pricedSeats: number | null,
): number | null {
  if (pricedSeats === null || members === null) return null;
  const billed = Math.max(1, members);
  return billed === pricedSeats ? null : billed;
}

export function activeTrialEnd(trial: WorkspaceTrial | undefined): string | null {
  return trial?.status === 'active' ? trial.endsAt : null;
}

export function leftTrialEnd(trial: WorkspaceTrial | undefined, now: number): string | null {
  if (trial?.status !== 'ended_early') return null;
  const remaining = msUntil(trial.endsAt, now);
  return remaining !== null && remaining > 0 ? trial.endsAt : null;
}

export function onTrial(trial: WorkspaceTrial | undefined, now: number): boolean {
  const left = msUntil(activeTrialEnd(trial), now);
  return left !== null && left > 0;
}

export function billingState(
  view: WorkspaceBillingView,
  access: WorkspaceAccess,
  now: number,
): BillingStateKind {
  if (view.billing?.status === 'past_due') return 'payment-failed';
  if (view.billing !== null && view.billing.cancelAt !== null) return 'ending';
  if (isSubscribed(view)) return onTrial(view.trial, now) ? 'card-added' : 'paid';
  if (onTrial(view.trial, now)) return 'trial';
  if (access.state === 'read_only') return 'read-only';
  if (view.plans.free === null) return 'no-subscription';
  return 'free';
}

export function onFreePlan(view: WorkspaceBillingView): boolean {
  return view.plan.id === view.plans.free?.id;
}

export function paidPlanIsFree(view: WorkspaceBillingView): boolean {
  return view.plans.free?.id === view.plans.paid.id;
}

export function planLimitEntry(plan: BillingPlan, id: MeasureId): BillingPlanLimit | undefined {
  return plan.limits.find((limit) => limit.name === id);
}

export function planLimit(plan: BillingPlan, id: MeasureId): number | null | undefined {
  return planLimitEntry(plan, id)?.limit;
}

export function minorUnitAmount(amount: number, currency: string, locale: string): string {
  const format = new Intl.NumberFormat(locale || undefined, {
    style: 'currency',
    currency: currency.toUpperCase(),
  });
  const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
  const value = amount / 10 ** digits;
  return new Intl.NumberFormat(locale || undefined, {
    style: 'currency',
    currency: currency.toUpperCase(),
    ...(Number.isInteger(value) ? { minimumFractionDigits: 0, maximumFractionDigits: 0 } : {}),
  }).format(value);
}

export function billingDate(iso: string, locale: string): string {
  return absoluteTime(iso, locale, 'longDate', undefined, 'UTC') ?? '';
}

export function storageSize(bytes: number, locale: string): string {
  return new Intl.NumberFormat(locale || undefined, {
    style: 'unit',
    unit: 'gigabyte',
    maximumFractionDigits: 1,
  }).format(bytes / 1_000_000_000);
}
