import { describe, expect, test } from 'vitest';
import { resourceIdFromUuid } from '../resource-ids.ts';
import {
  UploadCreatedSchema,
  UploadCreateRequestSchema,
  UploadPartResponseSchema,
} from '../schemas/api/uploads.ts';
import { CLOUD_UPLOAD_LIMITS, planUpload } from './plan.ts';

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const created = (partSize: number, partCount: number) => ({
  kind: 'upload',
  brainId: resourceIdFromUuid('brain', '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e72'),
  id: resourceIdFromUuid('upload', '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e6f'),
  status: 'uploading',
  reason: null,
  path: 'notes/empty.txt',
  name: 'empty.txt',
  size: 0,
  mode: 'single',
  partSize,
  partCount,
  partsReceived: [],
  expiresAt: '2026-10-09T00:00:00.000Z',
  requestId: null,
  createdBy: { userId: 'usr_1', name: 'Ada', image: null, email: 'ada@example.com' },
  createdAt: '2026-10-09T00:00:00.000Z',
  result: null,
  maxConcurrentParts: 2,
  pageUrl: null,
});

describe('a zero-byte file under the shared upload protocol', () => {
  test('plans as one single-mode part of zero bytes, while a negative or fractional size stays refused', () => {
    expect(planUpload(-1, CLOUD_UPLOAD_LIMITS).ok).toBe(false);
    expect(planUpload(0.5, CLOUD_UPLOAD_LIMITS).ok).toBe(false);
    expect(planUpload(0, CLOUD_UPLOAD_LIMITS)).toEqual({
      ok: true,
      plan: { mode: 'single', size: 0, partSize: 0, partCount: 1 },
    });
  });

  test('a create request may declare a size of zero, but never a negative one', () => {
    const request = {
      target: { kind: 'new', name: 'empty.txt' },
      contentType: 'text/plain',
      sha256: EMPTY_SHA256,
    };
    expect(UploadCreateRequestSchema.safeParse({ ...request, size: -1 }).success).toBe(false);
    expect(UploadCreateRequestSchema.safeParse({ ...request, size: 0 })).toMatchObject({
      success: true,
      data: { target: { name: 'empty.txt' }, size: 0 },
    });
  });

  test('the answer to a zero-byte create carries a zero part size and still exactly one part', () => {
    expect(UploadCreatedSchema.safeParse(created(0, 0)).success).toBe(false);
    expect(UploadCreatedSchema.safeParse(created(0, 1))).toMatchObject({
      success: true,
      data: { partSize: 0, partCount: 1 },
    });
  });

  test('the answer to an empty part reports zero bytes received', () => {
    expect(UploadPartResponseSchema.safeParse({ partNumber: 0, size: 0 }).success).toBe(false);
    expect(UploadPartResponseSchema.safeParse({ partNumber: 1, size: 0 })).toMatchObject({
      success: true,
      data: { partNumber: 1, size: 0 },
    });
  });
});
