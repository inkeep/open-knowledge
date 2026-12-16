import type { CloudFolderReviewFailureCode } from '@inkeep/openknowledge-core/desktop-bridge';
import { IgnorePolicyUnavailableError } from '@inkeep/openknowledge-server';
import { describe, expect, test } from 'vitest';
import { AssetAdmissionRefused, DocumentAdmissionRefused } from '../failure-classes.ts';
import { DaemonAuthenticationError } from '../transport.ts';
import type { FolderSyncFailure } from './api.ts';
import {
  cloudReviewFailureCode,
  REVIEW_FAILURE_MESSAGE,
  reviewFailureCode,
} from './review-failure.ts';

describe('pre-send reviewed failure classification', () => {
  test.each([
    [{ kind: 'unreachable', answered: false }, 'cloud-unavailable'],
    [{ kind: 'unreachable', answered: true }, 'cloud-unavailable'],
    [{ kind: 'unavailable', cause: 'rate-limited', retryAfterMs: 3_000 }, 'cloud-unavailable'],
    [{ kind: 'forbidden', onlyWorkspaceReadOnly: false }, 'cloud-access-refused'],
    [{ kind: 'client-outdated' }, 'client-update-required'],
    [{ kind: 'not-supported', operations: [] }, 'client-update-required'],
    [{ kind: 'route-missing' }, 'client-update-required'],
    [
      { kind: 'identity-refused', refusal: 'binding_revoked', reason: 'binding_not_current' },
      'binding-refused',
    ],
    [{ kind: 'malformed' }, 'cloud-incompatible'],
    [{ kind: 'invalid' }, 'cloud-incompatible'],
    [{ kind: 'missing', resource: 'document' }, 'cloud-refused'],
    [
      {
        kind: 'refused',
        code: 'STORAGE_FULL',
        reason: 'storage_full',
        status: 507,
        retryAfterMs: null,
        activeBatchId: null,
        operations: [],
      },
      'cloud-refused',
    ],
    [
      {
        kind: 'refused',
        code: 'FOLDER_SYNC_DEPENDENCY_PENDING',
        reason: 'dependency_pending',
        status: 409,
        retryAfterMs: 2_000,
        activeBatchId: null,
        operations: [],
      },
      'cloud-retryable',
    ],
    [
      {
        kind: 'refused',
        code: 'FOLDER_SYNC_NEW_REFUSAL',
        reason: null,
        status: 409,
        retryAfterMs: null,
        activeBatchId: null,
        operations: [],
      },
      'cloud-refused',
    ],
    [
      {
        kind: 'refused',
        code: 'FOLDER_SYNC_NEW_REFUSAL',
        reason: null,
        status: 409,
        retryAfterMs: 3_000,
        activeBatchId: null,
        operations: [],
      },
      'cloud-retryable',
    ],
    [
      {
        kind: 'refused',
        code: 'FOLDER_SYNC_BINDING_REVOKED',
        reason: 'binding_revoked',
        status: 409,
        retryAfterMs: null,
        activeBatchId: null,
        operations: [],
      },
      'binding-refused',
    ],
  ] satisfies readonly (readonly [FolderSyncFailure, CloudFolderReviewFailureCode])[])(
    'keeps %j separate from connectivity as %s',
    (failure, expected) => {
      expect(cloudReviewFailureCode(failure)).toBe(expected);
    },
  );

  test.each([
    [new DaemonAuthenticationError(401), 'authentication-required'],
    [new AssetAdmissionRefused(), 'admission-changed'],
    [new DocumentAdmissionRefused(), 'admission-changed'],
    [new IgnorePolicyUnavailableError('policy unavailable'), 'admission-changed'],
    [Object.assign(new Error('disk unreadable'), { code: 'EIO' }), 'local-unreadable'],
    [new Error('unclassified failure'), 'start-failed'],
  ] as const)('keeps boundary error %s as %s', (error, expected) => {
    expect(reviewFailureCode(error)).toBe(expected);
  });
});

test.each([
  'dependency_pending',
  'batch_not_terminal',
  'manifest_incomplete',
  'upload_incomplete',
  'unavailable',
] as const)(
  'answered %s follows canonical retryability rather than the connectivity remedy',
  (reason) => {
    expect(
      cloudReviewFailureCode({
        kind: 'refused',
        code: 'FOLDER_SYNC_REFUSAL',
        reason,
        status: 409,
        retryAfterMs: null,
        activeBatchId: null,
        operations: [],
      }),
    ).toBe('cloud-retryable');
  },
);

test('the daemon gives the same supported escalation and brain remedy as its consumers', () => {
  expect(REVIEW_FAILURE_MESSAGE['binding-refused']).toContain('Contact support');
  expect(REVIEW_FAILURE_MESSAGE['binding-refused']).not.toContain('Reconnect');
  expect(REVIEW_FAILURE_MESSAGE['cloud-incompatible']).toContain('contact support');
  expect(REVIEW_FAILURE_MESSAGE['cloud-refused']).toContain('Check your brain in the cloud');
});
