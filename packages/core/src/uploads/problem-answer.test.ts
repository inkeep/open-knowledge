import { describe, expect, test } from 'vitest';
import { CAUSES, isCauseCode } from '../public-api/errors/causes/index.ts';
import type { UploadLifecycleProblemType } from '../schemas/api/uploads.ts';
import {
  type UploadProblemFields,
  uploadProblemAnswer,
  uploadProblemName,
  uploadProblemOfAnswer,
  uploadProblemStatus,
} from './problem-answer.ts';

const urn = (name: string) => `urn:openknowledge:error:${name}` as UploadLifecycleProblemType;

describe('an upload problem answered on a /v1 operation', () => {
  test.for([
    {
      problem: {
        type: urn('upload-not-found'),
        reason: 'discarded',
        discardCause: 'member_delete',
        retryAfterSeconds: 5,
      },
      code: 'UPLOAD_NOT_FOUND',
      data: { uploadEnd: 'discarded', discardCause: 'member_delete', retryAfterSeconds: 5 },
    },
    {
      problem: { type: urn('document-not-found') },
      code: 'NOT_FOUND',
      data: { resource: 'document' },
    },
    {
      problem: { type: urn('asset-not-found') },
      code: 'NOT_FOUND',
      data: { resource: 'asset' },
    },
    {
      problem: { type: urn('storage-full'), reason: 'storage_full', reasons: ['storage_full'] },
      code: 'STORAGE_FULL',
      data: undefined,
    },
    {
      problem: {
        type: urn('storage-limit-reached'),
        reason: 'storage_limit_reached',
        reasons: ['storage_limit_reached'],
      },
      code: 'STORAGE_LIMIT_REACHED',
      data: undefined,
    },
    {
      problem: {
        type: urn('storage-limit-reached'),
        reason: 'storage_limit_reached',
        reasons: ['storage_limit_reached', 'workspace_read_only'],
      },
      code: 'STORAGE_LIMIT_REACHED',
      data: { reasons: ['storage_limit_reached', 'workspace_read_only'] },
    },
    {
      problem: {
        type: urn('rate-limited'),
        capScope: 'member',
        agentHolds: 2,
        retryAfterSeconds: 30,
      },
      code: 'TOO_MANY_REQUESTS',
      data: { capScope: 'member', agentHolds: 2 },
    },
    {
      problem: { type: urn('invalid-request'), field: 'target.folder', detail: 'bad' },
      code: 'BAD_REQUEST',
      data: { field: 'target.folder' },
    },
    {
      problem: { type: urn('asset-name-refused'), nameReason: 'case_clash', clashesWith: 'A.png' },
      code: 'ASSET_NAME_REFUSED',
      data: { nameReason: 'case_clash', clashesWith: 'A.png' },
    },
    {
      problem: { type: urn('brain-busy'), reason: 'request_limit', retryAfterSeconds: 1 },
      code: 'BRAIN_BUSY',
      data: undefined,
    },
    {
      problem: { type: urn('asset-precondition-failed'), etag: '"sha256-x"' },
      code: 'PRECONDITION_FAILED',
      data: { etag: '"sha256-x"' },
    },
  ])('$problem.type answers $code with only that code’s data', ({ problem, code, data }) => {
    const answer = uploadProblemAnswer(problem as UploadProblemFields);
    expect(answer).toEqual({ code, data });
    if (isCauseCode(answer.code) && CAUSES[answer.code].data !== undefined)
      expect(CAUSES[answer.code].data?.safeParse(answer.data).success).toBe(true);
  });

  test.for([
    ['precondition-required', 428, 'precondition-required'],
    ['internal', 500, 'internal'],
    ['api-timeout', 408, 'request-timeout'],
    ['asset-precondition-failed', 412, 'precondition-failed'],
    ['membership-unavailable', 401, 'connection-unauthorized'],
    ['brain-busy', 429, 'brain-busy'],
  ] as const)('%s answers %i under the name %s', ([type, status, name]) => {
    expect(uploadProblemStatus(urn(type))).toBe(status);
    expect(uploadProblemName(urn(type))).toBe(name);
  });
});

describe('a /v1 upload error read back as its upload problem', () => {
  test('restores the problem type and the end reason', () => {
    expect(
      uploadProblemOfAnswer('UPLOAD_NOT_FOUND', { uploadEnd: 'expired', retryAfterSeconds: 3 }),
    ).toEqual({ type: urn('upload-not-found'), reason: 'expired', retryAfterSeconds: 3 });
  });

  test('reads a missing asset as asset-not-found and a missing brain as no upload problem', () => {
    expect(uploadProblemOfAnswer('NOT_FOUND', { resource: 'asset' })).toEqual({
      type: urn('asset-not-found'),
    });
    expect(uploadProblemOfAnswer('NOT_FOUND', { resource: 'document' })).toEqual({
      type: urn('document-not-found'),
    });
    expect(uploadProblemOfAnswer('NOT_FOUND', { resource: 'brain' })).toBeUndefined();
  });

  test('reads a refused brain permission as brain-action-permission with its reasons', () => {
    expect(
      uploadProblemOfAnswer('WORKSPACE_READ_ONLY', {
        permission: 'can_edit',
        reasons: ['workspace_read_only'],
      }),
    ).toEqual({
      type: 'urn:openknowledge:error:brain-action-permission',
      permission: 'can_edit',
      reasons: ['workspace_read_only'],
      retryable: false,
    });
  });

  test('leaves a code outside the upload vocabulary unread', () => {
    expect(uploadProblemOfAnswer('PAYLOAD_TOO_LARGE', {})).toBeUndefined();
    expect(uploadProblemOfAnswer('SERVICE_UNAVAILABLE', {})).toBeUndefined();
  });
});

test.each([
  ['BRAIN_SETTING_UP', true],
  ['BRAIN_REOPENING', true],
  ['INSUFFICIENT_ROLE', false],
  ['WORKSPACE_READ_ONLY', false],
])(
  'a brain-action-permission answer under %s carries its registered retryability %s',
  (code, retryable) => {
    expect(uploadProblemOfAnswer(code, {})).toMatchObject({
      type: 'urn:openknowledge:error:brain-action-permission',
      retryable,
    });
  },
);
