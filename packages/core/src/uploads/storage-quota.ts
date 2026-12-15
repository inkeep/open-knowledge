import type { Warning } from '../public-api/warnings.ts';
import type { StorageUsage } from '../schemas/api/uploads.ts';
import { formatDecimalByteSize } from '../utils/file-size.ts';

export interface StorageQuotaFigures {
  readonly limitBytes: number;
  readonly usedBytes: number;
  readonly requestedBytes: number;
}

export function storageQuotaFigures(problem: {
  readonly type: string;
  readonly limitBytes?: number | undefined;
  readonly usedBytes?: number | undefined;
  readonly requestedBytes?: number | undefined;
}): StorageQuotaFigures | undefined {
  const { type, limitBytes, usedBytes, requestedBytes } = problem;
  if (
    type !== 'urn:openknowledge:error:storage-quota-exceeded' ||
    limitBytes === undefined ||
    usedBytes === undefined ||
    requestedBytes === undefined
  )
    return undefined;
  return { limitBytes, usedBytes, requestedBytes };
}

export function storageWarningOf(usage: StorageUsage): Warning {
  return {
    code: 'storage_near_limit',
    detail: `When this upload was reserved, this brain used ${formatDecimalByteSize(usage.usedBytes)} of its ${formatDecimalByteSize(usage.limitBytes)} storage limit, including ${formatDecimalByteSize(usage.reservedBytes)} reserved by uploads then in progress.`,
  };
}
