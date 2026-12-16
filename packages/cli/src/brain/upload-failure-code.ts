import { assetCollisionCandidates } from '@inkeep/openknowledge-core/asset-naming';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import { type ErrorName, problemTypeName } from '@inkeep/openknowledge-core/public-api';
import {
  isRetryableUploadFailure,
  type UploadCallFailure,
  type UploadProblem,
} from '@inkeep/openknowledge-core/uploads';
import { asSentence } from '../utils/as-sentence.ts';
import { cloudAuthGuidance } from './generator/failure.ts';

export function uploadFailureCode(failure: UploadCallFailure): ErrorName {
  switch (failure.kind) {
    case 'network':
      return 'cloud-unavailable';
    case 'unserved':
      return 'server-outdated';
    case 'unexpected':
      if (failure.clientOutdated !== undefined) return 'client-outdated';
      if (failure.status === 401) return 'cloud-sign-in-refused';
      if (failure.status === 403) return 'brain-access-denied';
      return failure.status >= 500 ? 'cloud-unavailable' : 'upload-failed';
    case 'problem':
      return failure.status === 401
        ? 'cloud-sign-in-refused'
        : problemTypeName(failure.problem.type);
  }
}

export function uploadFailureRetryable(failure: UploadCallFailure): boolean {
  if (failure.kind !== 'problem') return isRetryableUploadFailure(failure);
  const { problem } = failure;
  if (problem.retryable !== undefined) return problem.retryable;
  if (failure.retryAfterMs !== undefined || typeof problem.retryAfterSeconds === 'number')
    return true;
  return isRetryableUploadFailure(failure);
}

export const BRAIN_ACTION_PERMISSION = 'urn:openknowledge:error:brain-action-permission';

export function nothingUploaded(problem: UploadProblem): string {
  const remedy =
    problem.detail ??
    (problem.type === 'urn:openknowledge:error:forbidden'
      ? cloudAuthGuidance().forbidden.next
      : undefined);
  return [problem.title, remedy, 'Nothing was uploaded.']
    .filter((part) => part !== undefined)
    .map(asSentence)
    .join(' ');
}

export const UPLOAD_LANDING_CODES = {
  unread: 'api-unreadable',
  gone: 'asset-not-found',
  unconfirmed: 'write-outcome-unknown',
} as const satisfies Record<string, ErrorName>;

export const uploadForbiddenMessage = () =>
  `You don't have permission to do this in ${DESKTOP_PRODUCTS.cloud.productName}, so nothing was uploaded. ${cloudAuthGuidance().forbidden.next}`;

export function numberedBeside(path: string): string {
  const leaf = path.lastIndexOf('/') + 1;
  return path.slice(0, leaf) + assetCollisionCandidates(path.slice(leaf))[1];
}
