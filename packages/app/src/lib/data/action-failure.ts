import {
  classifyPublicApiError,
  isPrincipalMismatchRefusal,
  type PublicApiErrorClassification,
} from '@inkeep/openknowledge-core/public-api';
import { failureMayHaveApplied, type PublicApiCallEffect } from '@/lib/public-api-failure';

export interface ActionRefusal {
  readonly reason: string;
}

export type ActionFailure =
  | { readonly kind: 'superseded' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'hidden' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'declined'; readonly refusal: ActionRefusal }
  | { readonly kind: 'unanswered' }
  | { readonly kind: 'failed' };

const SUPERSEDED = { kind: 'superseded' } as const;
const REFUSED = { kind: 'refused' } as const;
const HIDDEN = { kind: 'hidden' } as const;
const BUSY = { kind: 'busy' } as const;
const UNANSWERED = { kind: 'unanswered' } as const;
const FAILED = { kind: 'failed' } as const;

function declaredRefusal(classified: PublicApiErrorClassification): ActionRefusal | undefined {
  if (!classified.defined) return undefined;
  const { data } = classified;
  if (typeof data !== 'object' || data === null) return undefined;
  const reason: unknown = Reflect.get(data, 'reason');
  return typeof reason === 'string' ? { ...data, reason } : undefined;
}

function declinedOr(
  classified: PublicApiErrorClassification,
  otherwise: ActionFailure,
): ActionFailure {
  const refusal = declaredRefusal(classified);
  return refusal === undefined ? otherwise : { kind: 'declined', refusal };
}

export function classifyActionFailure(error: unknown, effect: PublicApiCallEffect): ActionFailure {
  if (isPrincipalMismatchRefusal(error)) return SUPERSEDED;
  const classified = classifyPublicApiError(error);
  if (failureMayHaveApplied(classified, effect)) return UNANSWERED;
  if (classified.source !== 'api') return FAILED;
  switch (classified.code) {
    case 'UNAUTHORIZED':
      return SUPERSEDED;
    case 'FORBIDDEN':
      return REFUSED;
    case 'NOT_FOUND':
      return HIDDEN;
    case 'BAD_REQUEST':
      return declinedOr(classified, FAILED);
    case 'CONFLICT':
      return declinedOr(classified, BUSY);
    case 'PRECONDITION_FAILED':
    case 'SERVICE_UNAVAILABLE':
      return BUSY;
    default:
      return FAILED;
  }
}
