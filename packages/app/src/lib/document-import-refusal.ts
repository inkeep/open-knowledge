import {
  classifyPublicApiError,
  isPublicApiAnswerObject,
} from '@inkeep/openknowledge-core/public-api';

type ReasonedRefusal =
  | 'reserved-name'
  | 'invalid-name'
  | 'name-taken'
  | 'not-a-folder'
  | 'too-large'
  | 'quota'
  | 'out-of-storage'
  | 'busy';

export type DocumentImportRefusal =
  | { readonly reason: 'case-clash'; readonly clashesWith: string }
  | { readonly reason: ReasonedRefusal };

const REFUSAL_BY_REASON: Readonly<Record<string, ReasonedRefusal>> = {
  reserved_name: 'reserved-name',
  invalid_request: 'invalid-name',
  already_exists: 'name-taken',
  not_a_folder: 'not-a-folder',
  too_large: 'too-large',
  storage_full: 'quota',
  storage_limit_reached: 'out-of-storage',
  busy: 'busy',
};

export function documentImportRefusal(error: unknown): DocumentImportRefusal | null {
  const failure = classifyPublicApiError(error);
  if (failure.source !== 'api' || !failure.defined || !isPublicApiAnswerObject(failure.data))
    return null;
  const { clashesWith, reason } = failure.data;
  if (typeof clashesWith === 'string' && clashesWith !== '')
    return { reason: 'case-clash', clashesWith };
  const refusal =
    typeof reason === 'string' && Object.hasOwn(REFUSAL_BY_REASON, reason)
      ? REFUSAL_BY_REASON[reason]
      : undefined;
  return refusal === undefined ? null : { reason: refusal };
}
