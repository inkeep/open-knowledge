import {
  CLOUD_UPLOAD_MAX_ASSET_BYTES,
  CLOUD_UPLOAD_MAX_CONCURRENT_PARTS,
  CLOUD_UPLOAD_MAX_PART_COUNT,
  CLOUD_UPLOAD_PART_BYTES,
  CLOUD_UPLOAD_SINGLE_PART_MAX_BYTES,
} from '../constants/upload.ts';
import type { UploadLimits, UploadMode } from '../schemas/api/uploads.ts';

export const CLOUD_UPLOAD_LIMITS: UploadLimits = Object.freeze({
  maxSize: CLOUD_UPLOAD_MAX_ASSET_BYTES,
  singlePartMaxSize: CLOUD_UPLOAD_SINGLE_PART_MAX_BYTES,
  partSize: CLOUD_UPLOAD_PART_BYTES,
  maxConcurrentParts: CLOUD_UPLOAD_MAX_CONCURRENT_PARTS,
});

const MIB = 1024 * 1024;

export interface UploadPlan {
  readonly mode: UploadMode;
  readonly size: number;
  readonly partSize: number;
  readonly partCount: number;
}

export type UploadPlanRefusal = 'invalid-size' | 'too-large';

export type UploadPlanResult =
  | { readonly ok: true; readonly plan: UploadPlan }
  | { readonly ok: false; readonly reason: UploadPlanRefusal };

function grownPartSize(size: number, basePartSize: number): number {
  const needed = Math.ceil(size / CLOUD_UPLOAD_MAX_PART_COUNT);
  if (needed <= basePartSize) return basePartSize;
  return Math.ceil(needed / MIB) * MIB;
}

export function planUpload(size: number, limits: UploadLimits): UploadPlanResult {
  if (!Number.isSafeInteger(size) || size < 0) return { ok: false, reason: 'invalid-size' };
  if (size > limits.maxSize) return { ok: false, reason: 'too-large' };
  if (size <= limits.singlePartMaxSize)
    return { ok: true, plan: { mode: 'single', size, partSize: size, partCount: 1 } };
  const partSize = grownPartSize(size, limits.partSize);
  return {
    ok: true,
    plan: { mode: 'parts', size, partSize, partCount: Math.ceil(size / partSize) },
  };
}

export interface UploadPartRange {
  readonly partNumber: number;
  readonly start: number;
  readonly end: number;
}

export function uploadPartRange(plan: UploadPlan, partNumber: number): UploadPartRange | undefined {
  if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > plan.partCount)
    return undefined;
  const start = (partNumber - 1) * plan.partSize;
  return { partNumber, start, end: Math.min(plan.size, start + plan.partSize) };
}
