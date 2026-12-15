import type { KindOffer, PlanOffers } from '@/lib/plan-offers';

export type StartOffer =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'plan'; readonly badge: string }
  | { readonly kind: 'read-only'; readonly badge: string }
  | {
      readonly kind: 'trial';
      readonly badge: string;
      readonly trialEndsAt: string;
      readonly afterTrial: string | null;
    };

export function deriveStartOffer(offer: KindOffer | null): StartOffer {
  if (offer === null) return { kind: 'unknown' };
  if (offer.trialEndsAt === null)
    return offer.free === null
      ? { kind: 'read-only', badge: offer.paid.name }
      : { kind: 'plan', badge: offer.free.name };
  return {
    kind: 'trial',
    badge: offer.paid.name,
    trialEndsAt: offer.trialEndsAt,
    afterTrial: offer.free?.name ?? null,
  };
}

export function editsWithoutCard(offer: KindOffer): boolean {
  return deriveStartOffer(offer).kind !== 'read-only';
}

export function teamSeatsBilled(offers: PlanOffers | null): boolean {
  return offers?.billingConfigured === true && offers.team.paid.perSeat;
}
