import type { SeatBillingUnavailable, SeatRefusal } from '@inkeep/openknowledge-core/public-api';
import { type InvitationHoldUp, invitationHoldUp } from '@/lib/invitation-hold-up';

import {
  definedFailureData,
  type PublicApiFailure,
  type PublicApiModule,
} from '@/lib/public-api-failure-data';

export type SeatFailure =
  | { readonly reason: 'seat-payment-failed' }
  | { readonly reason: 'seat-billing-blocked' }
  | { readonly reason: 'seat-billing-unavailable' };

const SEAT_REFUSAL_FAILURES = {
  seat_payment_failed: { reason: 'seat-payment-failed' },
  seat_billing_blocked: { reason: 'seat-billing-blocked' },
} as const satisfies Record<SeatRefusal['reason'], SeatFailure>;

const SEAT_UNAVAILABLE_FAILURES = {
  seat_billing_unavailable: { reason: 'seat-billing-unavailable' },
} as const satisfies Record<SeatBillingUnavailable['reason'], SeatFailure>;

function isSeatRefusalReason(reason: string | null): reason is SeatRefusal['reason'] {
  return reason !== null && Object.hasOwn(SEAT_REFUSAL_FAILURES, reason);
}

function seatFailure(publicApi: PublicApiModule, failure: PublicApiFailure): SeatFailure | null {
  const data = definedFailureData(failure);
  if (failure.kind === 'conflict') {
    const { reason } = publicApi.decodeRefusal(data);
    return isSeatRefusalReason(reason) ? SEAT_REFUSAL_FAILURES[reason] : null;
  }
  if (failure.kind === 'unavailable') {
    const unavailable = publicApi.SeatBillingUnavailableSchema.safeParse(data);
    return unavailable.success ? SEAT_UNAVAILABLE_FAILURES[unavailable.data.reason] : null;
  }
  return null;
}

export type InvitationRefusal =
  | { readonly kind: 'seat'; readonly seat: SeatFailure }
  | { readonly kind: 'held'; readonly holdUp: InvitationHoldUp }
  | { readonly kind: 'unusable' }
  | { readonly kind: 'answered' }
  | { readonly kind: 'membership-limit' }
  | { readonly kind: 'unrecognized' }
  | { readonly kind: 'unexplained' };

export type ClassifiedAnswerFailure =
  | { readonly kind: 'offline' }
  | { readonly kind: 'signed-out' }
  | {
      readonly kind: 'refused';
      readonly status: 'forbidden' | 'not-found' | 'conflict';
      readonly refusal: InvitationRefusal;
    }
  | { readonly kind: 'unavailable'; readonly seat: SeatFailure | null }
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'failed' };

function refusalOf(publicApi: PublicApiModule, failure: PublicApiFailure): InvitationRefusal {
  const seat = seatFailure(publicApi, failure);
  if (seat !== null) return { kind: 'seat', seat };
  const holdUp = invitationHoldUp(publicApi, failure);
  if (holdUp !== null) return { kind: 'held', holdUp };
  const data = definedFailureData(failure);
  const { reason } = publicApi.decodeRefusal(data);
  if (reason === 'invitation_unusable') return { kind: 'unusable' };
  if (reason === 'invitation_answered') return { kind: 'answered' };
  if (reason === 'workspace_membership_limit') return { kind: 'membership-limit' };
  const laterCause =
    failure.code !== undefined &&
    !Object.hasOwn(publicApi.PUBLIC_API_ERROR_STATUS_MAP, failure.code);
  return laterCause || (typeof data === 'object' && data !== null && 'reason' in data)
    ? { kind: 'unrecognized' }
    : { kind: 'unexplained' };
}

export function classifyInvitationAnswerFailure(
  publicApi: PublicApiModule,
  failure: PublicApiFailure,
  offlineBeforeCall: boolean,
): ClassifiedAnswerFailure {
  if (offlineBeforeCall && failure.source === 'transport' && failure.kind === 'network')
    return { kind: 'offline' };
  switch (failure.kind) {
    case 'unauthorized':
      return { kind: 'signed-out' };
    case 'forbidden':
    case 'not-found':
    case 'conflict':
      return { kind: 'refused', status: failure.kind, refusal: refusalOf(publicApi, failure) };
    case 'unavailable':
      return { kind: 'unavailable', seat: seatFailure(publicApi, failure) };
    case 'rate-limited':
      return { kind: 'unavailable', seat: null };
    default:
      return publicApi.publicApiCallMayHaveApplied(failure)
        ? { kind: 'unconfirmed' }
        : { kind: 'failed' };
  }
}
