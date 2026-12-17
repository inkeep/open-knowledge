import {
  classifyPublicApiError,
  decodeRefusal,
  REASON,
} from '@inkeep/openknowledge-core/public-api';
import {
  NO_BILLING_ACCOUNT_REASON,
  type PlanPriceInterval,
} from '@inkeep/openknowledge-core/public-api-values';

type PortalOrigin = 'card' | 'change' | 'switch';

type StripeTarget =
  | { readonly action: 'checkout'; readonly interval: PlanPriceInterval }
  | { readonly action: 'portal'; readonly from: PortalOrigin };

type TrialEndTarget = { readonly action: 'trial-end'; readonly fallback: string };

type TrialRestoreTarget = { readonly action: 'trial-restore'; readonly until: string };

type TrialTarget = TrialEndTarget | TrialRestoreTarget;

export type BillingActionTarget = StripeTarget | TrialTarget;

const STRIPE_SESSION_FAILURE_REASONS = [
  REASON.billing_not_configured,
  REASON.interval_not_offered,
  REASON.not_switchable,
  REASON.switch_after_trial,
  NO_BILLING_ACCOUNT_REASON,
] as const;

export type StripeSessionFailure =
  | (typeof STRIPE_SESSION_FAILURE_REASONS)[number]
  | 'forbidden'
  | 'unavailable';

type TrialChangeFailure = 'trial_ended' | 'paid_subscription' | 'no_free_plan' | 'unavailable';

export type BillingActionFailed =
  | (StripeTarget & { readonly kind: 'failed'; readonly reason: StripeSessionFailure })
  | (TrialTarget & { readonly kind: 'failed'; readonly reason: TrialChangeFailure });

export type BillingActionState =
  | { readonly kind: 'idle' }
  | (BillingActionTarget & { readonly kind: 'working' })
  | (StripeTarget & { readonly kind: 'leaving' })
  | (TrialTarget & { readonly kind: 'changed' })
  | BillingActionFailed;

export type BillingActionEvent =
  | { readonly kind: 'started'; readonly target: BillingActionTarget }
  | { readonly kind: 'stripe-opened' }
  | { readonly kind: 'trial-changed' }
  | { readonly kind: 'refused'; readonly error: unknown }
  | { readonly kind: 'page-restored' }
  | { readonly kind: 'dismissed' };

export type BillingActionSurface = 'plan-card' | 'price' | 'plans' | 'change';

export const IDLE_BILLING_ACTION: BillingActionState = { kind: 'idle' };

function conflictData(error: unknown): { readonly data: unknown } | null {
  const failure = classifyPublicApiError(error);
  return failure.defined && failure.code === 'CONFLICT' ? { data: failure.data } : null;
}

function stripeSessionFailure(error: unknown): StripeSessionFailure {
  if (classifyPublicApiError(error).code === 'FORBIDDEN') return 'forbidden';
  const data = conflictData(error)?.data;
  const reason = typeof data === 'object' && data !== null && 'reason' in data ? data.reason : null;
  return STRIPE_SESSION_FAILURE_REASONS.find((known) => known === reason) ?? 'unavailable';
}

export function checkoutRefusedAsSubscribed(error: unknown): boolean {
  const conflict = conflictData(error);
  return conflict !== null && decodeRefusal(conflict.data).reason === REASON.already_subscribed;
}

function trialChangeFailure(error: unknown): TrialChangeFailure {
  const conflict = conflictData(error);
  const reason = conflict === null ? null : decodeRefusal(conflict.data).reason;
  return reason === 'trial_ended' || reason === 'paid_subscription' || reason === 'no_free_plan'
    ? reason
    : 'unavailable';
}

function trialOfferWithdrawn(failed: BillingActionFailed): boolean {
  return failed.reason === 'paid_subscription' || failed.reason === 'no_free_plan';
}

function refusal(target: BillingActionTarget, error: unknown): BillingActionFailed {
  switch (target.action) {
    case 'checkout':
    case 'portal':
      return { ...target, kind: 'failed', reason: stripeSessionFailure(error) };
    case 'trial-end':
    case 'trial-restore':
      return { ...target, kind: 'failed', reason: trialChangeFailure(error) };
    default:
      return target satisfies never;
  }
}

function leavesForStripe(target: BillingActionTarget): target is StripeTarget {
  return target.action === 'checkout' || target.action === 'portal';
}

export function transitionBillingAction(
  state: BillingActionState,
  event: BillingActionEvent,
): BillingActionState {
  switch (event.kind) {
    case 'started':
      return billingActionBusy(state) ? state : { ...event.target, kind: 'working' };
    case 'stripe-opened':
      return state.kind === 'working' && leavesForStripe(state)
        ? { ...state, kind: 'leaving' }
        : state;
    case 'trial-changed':
      return state.kind === 'working' && !leavesForStripe(state)
        ? { ...state, kind: 'changed' }
        : state;
    case 'refused':
      return state.kind === 'working' ? refusal(state, event.error) : state;
    case 'page-restored':
      return state.kind === 'leaving' || (state.kind === 'failed' && leavesForStripe(state))
        ? IDLE_BILLING_ACTION
        : state;
    case 'dismissed':
      return state.kind === 'failed' || state.kind === 'changed' ? IDLE_BILLING_ACTION : state;
    default:
      return event satisfies never;
  }
}

export function billingActionBusy(state: BillingActionState): boolean {
  return state.kind === 'working' || state.kind === 'leaving';
}

export function billingActionPending(
  state: BillingActionState,
  action: BillingActionTarget['action'],
): boolean {
  return billingActionBusy(state) && state.kind !== 'idle' && state.action === action;
}

const SHOWN_AT = {
  'plan-card': (failed) =>
    failed.action === 'checkout' || (failed.action === 'portal' && failed.from === 'card'),
  price: (failed) => failed.action === 'portal' && failed.from === 'switch',
  plans: (failed) => failed.action === 'checkout' || failed.action === 'trial-restore',
  change: (failed) =>
    failed.action === 'trial-end' || (failed.action === 'portal' && failed.from === 'change'),
} as const satisfies Record<BillingActionSurface, (failed: BillingActionFailed) => boolean>;

export function billingActionFailureAt(
  state: BillingActionState,
  surface: BillingActionSurface,
): BillingActionFailed | null {
  return state.kind === 'failed' && SHOWN_AT[surface](state) ? state : null;
}

export function billingActionToast(state: BillingActionState): BillingActionFailed | null {
  if (state.kind !== 'failed') return null;
  return state.action !== 'trial-restore' || trialOfferWithdrawn(state) ? state : null;
}

export function stripePortalPending(state: BillingActionState, from: PortalOrigin): boolean {
  return billingActionBusy(state) && state.kind !== 'idle' && state.action === 'portal'
    ? state.from === from
    : false;
}

export function trialRestoreSettled(state: BillingActionState): boolean {
  return (state.kind === 'changed' || state.kind === 'failed') && state.action === 'trial-restore';
}
