import type { CloudFolderReviewFailureCode } from '@inkeep/openknowledge-core/desktop-bridge';
import { folderSyncRefusalRetryable } from '@inkeep/openknowledge-core/public-api';
import { IgnorePolicyUnavailableError } from '@inkeep/openknowledge-server';
import { isSafetyRefusal } from '../binding-safety/safety-model.ts';
import { isLocalReadUnavailable } from '../errno.ts';
import {
  AssetAdmissionRefused,
  DocumentAdmissionRefused,
  FolderSyncNotReadyError,
} from '../failure-classes.ts';
import { RootUnavailableError } from '../settled-inventory.ts';
import { DaemonAuthenticationError } from '../transport.ts';
import { type FolderSyncFailure, failureOf } from './api.ts';

export const REVIEW_FAILURE_MESSAGE = {
  'local-unreadable':
    'A reviewed file could not be read. Nothing was applied. Restore file access or remove or exclude the file, then review again.',
  'folder-unavailable':
    'The bound folder could not be listed. Nothing was applied. Restore folder access and availability before reviewing again.',
  'check-failed':
    'The review could not be checked. Nothing was applied. Try again before applying these changes.',
  'cloud-retryable':
    'The cloud is not ready to apply these changes yet. Nothing was applied. Wait, then try again.',
  'cloud-unavailable':
    'The cloud could not be checked. Nothing was applied. Try again when the connection is available.',
  'cloud-access-refused':
    'The cloud refused access. Nothing was applied. Check your brain access before reviewing again.',
  'client-update-required':
    'The cloud requires a newer OpenKnowledge client. Nothing was applied. Update OpenKnowledge before reviewing again.',
  'binding-refused':
    'The cloud refused this folder binding. Nothing was applied. Contact support before reviewing again.',
  'cloud-incompatible':
    'The cloud returned an incompatible reply. Nothing was applied. Update OpenKnowledge or contact support.',
  'cloud-refused':
    'The cloud refused the reviewed changes. Nothing was applied. Check your brain in the cloud before reviewing again.',
  'registration-pending':
    'The cloud has not confirmed registration. No reviewed operations were sent. Folder sync checks registration again on its own.',
  'authentication-required':
    'Cloud sign-in is required. Nothing was applied. Sign in and review again.',
  'admission-changed':
    'A reviewed file is excluded or its policy cannot be checked. Nothing was applied. Check the folder exclusions and refresh the review.',
  held: 'Folder sync is paused for another reason. Nothing was applied. Resolve the other pause and review again.',
  'unsupported-local-choice':
    'This folder cannot apply the reviewed local conflict choices. Nothing was applied. Update OpenKnowledge and review again.',
  'registration-incompatible':
    'The cloud registration reply is incompatible. Nothing was applied. Update OpenKnowledge to continue.',
  'registration-refused':
    'The cloud refused to register the reviewed changes. Nothing was applied. Refresh the review to continue.',
  'start-failed':
    'Folder sync could not start applying the reviewed changes. Nothing was applied. Try again or refresh the review.',
} satisfies Readonly<Record<CloudFolderReviewFailureCode, string>>;

export function cloudReviewFailureCode(failure: FolderSyncFailure): CloudFolderReviewFailureCode {
  switch (failure.kind) {
    case 'unreachable':
    case 'unavailable':
      return 'cloud-unavailable';
    case 'forbidden':
      return 'cloud-access-refused';
    case 'client-outdated':
    case 'not-supported':
    case 'route-missing':
      return 'client-update-required';
    case 'identity-refused':
      return 'binding-refused';
    case 'malformed':
    case 'invalid':
      return 'cloud-incompatible';
    case 'missing':
      return 'cloud-refused';
    case 'refused':
      if (failure.reason === 'binding_revoked' || failure.reason === 'stale_incarnation')
        return 'binding-refused';
      if (failure.reason === 'not_supported') return 'client-update-required';
      return failure.retryAfterMs !== null ||
        (failure.reason !== null && folderSyncRefusalRetryable(failure.reason))
        ? 'cloud-retryable'
        : 'cloud-refused';
  }
}

export function reviewFailureCode(error: unknown): CloudFolderReviewFailureCode {
  if (error instanceof RootUnavailableError) return 'folder-unavailable';
  if (error instanceof DaemonAuthenticationError) return 'authentication-required';
  if (isSafetyRefusal(error)) return 'held';
  if (error instanceof FolderSyncNotReadyError && error.reason === 'client-outdated')
    return 'client-update-required';
  if (
    error instanceof DocumentAdmissionRefused ||
    error instanceof AssetAdmissionRefused ||
    error instanceof IgnorePolicyUnavailableError
  )
    return 'admission-changed';
  if (isLocalReadUnavailable(error)) return 'local-unreadable';
  const failure = failureOf(error);
  return failure === null ? 'start-failed' : cloudReviewFailureCode(failure);
}

export function reviewCheckFailureCode(error: unknown): CloudFolderReviewFailureCode {
  const code = reviewFailureCode(error);
  return code === 'start-failed' ? 'check-failed' : code;
}
