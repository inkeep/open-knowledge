import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import type {
  PlanPriceInterval,
  WorkspaceKind,
} from '@inkeep/openknowledge-core/public-api-values';
import { toDate, toIsoString } from '@/lib/time';

export type OfferedPlan = PublicApiOutputs['plans']['get'];
export type OfferedPrice = OfferedPlan['prices'][number];
export type TrialOffer = PublicApiOutputs['trialOffers']['get'];

export function offeredPrice(plan: OfferedPlan, interval: PlanPriceInterval): OfferedPrice | null {
  return plan.prices.find((price) => price.interval === interval) ?? null;
}

export function monthlyPrice(plan: OfferedPlan): OfferedPrice | null {
  return offeredPrice(plan, 'month');
}

export interface KindOffer {
  readonly paid: OfferedPlan;
  readonly free: OfferedPlan | null;
  readonly trialEndsAt: string | null;
}

export interface PlanOffers {
  readonly billingConfigured: boolean;
  readonly personal: KindOffer;
  readonly team: KindOffer;
  readonly plans: readonly OfferedPlan[];
}

export function planOffers(
  plans: readonly OfferedPlan[],
  trialOffers: readonly TrialOffer[],
  now: number,
): PlanOffers {
  const offered = (kind: WorkspaceKind, paid: boolean) =>
    plans.find((plan) => plan.paid === paid && plan.workspaceKind === kind);
  const sold = (kind: WorkspaceKind): OfferedPlan => {
    const plan = offered(kind, true);
    if (plan === undefined) throw new Error(`No paid ${kind} plan is offered.`);
    return plan;
  };
  const paid = { personal: sold('personal'), team: sold('team') };
  const billingConfigured =
    paid.personal.prices.length > 0 || paid.team.prices.length > 0 || trialOffers.length > 0;
  const kindOffer = (kind: WorkspaceKind): KindOffer => {
    if (!billingConfigured) return { paid: paid[kind], free: paid[kind], trialEndsAt: null };
    const offer = trialOffers.find((candidate) => candidate.workspaceKind === kind);
    return {
      paid: paid[kind],
      free: offered(kind, false) ?? null,
      trialEndsAt: offer === undefined ? null : trialEnd(offer, now),
    };
  };
  return {
    billingConfigured,
    personal: kindOffer('personal'),
    team: kindOffer('team'),
    plans,
  };
}

export function workspaceOffer(
  offers: PlanOffers,
  kind: WorkspaceKind,
  free: OfferedPlan | null,
): KindOffer {
  const offer = offers[kind];
  if (!offers.billingConfigured) return offer;
  return { ...offer, free };
}

const DAY_MS = 86_400_000;

function trialEnd(offer: TrialOffer, now: number): string | null {
  const end =
    offer.endsAt !== null
      ? (toDate(offer.endsAt)?.getTime() ?? null)
      : offer.days !== null
        ? now + offer.days * DAY_MS
        : null;
  return end !== null && now < end ? toIsoString(end) : null;
}
