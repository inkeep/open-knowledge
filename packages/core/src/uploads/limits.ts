import {
  CLOUD_UPLOAD_CONCURRENT_PARTS_CEILING,
  CLOUD_UPLOAD_MIN_PART_BYTES,
  CLOUD_UPLOAD_SINGLE_PART_MAX_BYTES,
} from '../constants/upload.ts';
import type { UploadLimits, UploadLimitsSchema } from '../schemas/api/uploads.ts';

function integerField(
  input: object,
  key: keyof typeof UploadLimitsSchema.shape,
): number | undefined {
  const value: unknown = Reflect.get(input, key);
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function normalizeUploadLimits(input: unknown): UploadLimits | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const maxSize = integerField(input, 'maxSize');
  const singlePartMaxSize = integerField(input, 'singlePartMaxSize');
  const partSize = integerField(input, 'partSize');
  const maxConcurrentParts = integerField(input, 'maxConcurrentParts');
  if (
    maxSize === undefined ||
    singlePartMaxSize === undefined ||
    partSize === undefined ||
    maxConcurrentParts === undefined ||
    maxSize < 1
  )
    return null;
  const safeMaxSize = Math.min(maxSize, Number.MAX_SAFE_INTEGER);
  return {
    maxSize: safeMaxSize,
    singlePartMaxSize: clamp(singlePartMaxSize, 1, safeMaxSize),
    partSize: clamp(partSize, CLOUD_UPLOAD_MIN_PART_BYTES, Number.MAX_SAFE_INTEGER),
    maxConcurrentParts: clamp(maxConcurrentParts, 1, CLOUD_UPLOAD_CONCURRENT_PARTS_CEILING),
  };
}

export type AdvertisedUploadLimits = Pick<
  UploadLimits,
  'maxSize' | 'singlePartMaxSize' | 'maxConcurrentParts'
> & {
  readonly basePartSize: number;
};

export function advertisedUploadLimits(limits: UploadLimits): AdvertisedUploadLimits {
  return {
    maxSize: limits.maxSize,
    singlePartMaxSize: limits.singlePartMaxSize,
    basePartSize: limits.partSize,
    maxConcurrentParts: limits.maxConcurrentParts,
  };
}

export function brainServerUploadLimits(advertised: AdvertisedUploadLimits): UploadLimits {
  return {
    maxSize: advertised.maxSize,
    singlePartMaxSize: advertised.singlePartMaxSize,
    partSize: advertised.basePartSize,
    maxConcurrentParts: advertised.maxConcurrentParts,
  };
}

export const UPLOAD_MAX_SIZE_RULE = `a whole number of bytes, at least ${CLOUD_UPLOAD_SINGLE_PART_MAX_BYTES}`;

export function parseUploadMaxSize(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const bytes = Number(value);
  return Number.isSafeInteger(bytes) && bytes >= CLOUD_UPLOAD_SINGLE_PART_MAX_BYTES ? bytes : null;
}
