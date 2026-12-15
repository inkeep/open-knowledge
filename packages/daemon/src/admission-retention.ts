import { isErrno } from './errno.ts';

type RetentionFailureCause =
  | 'permission-denied'
  | 'store-locked'
  | 'read-only'
  | 'storage-io'
  | 'store-corrupt'
  | 'storage-full'
  | 'store-unavailable'
  | 'unknown';

const SQLITE_RETENTION_CAUSES: ReadonlyMap<number, RetentionFailureCause> = new Map([
  [3, 'permission-denied'],
  [5, 'store-locked'],
  [6, 'store-locked'],
  [8, 'read-only'],
  [10, 'storage-io'],
  [11, 'store-corrupt'],
  [13, 'storage-full'],
  [14, 'store-unavailable'],
  [26, 'store-corrupt'],
]);

export function retentionFailureCause(error: unknown): RetentionFailureCause {
  if (error instanceof AdmissionReplicaRetentionError) return error.category;
  if (isErrno(error, 'ENOSPC') || isErrno(error, 'EDQUOT')) return 'storage-full';
  if (isErrno(error, 'EROFS')) return 'read-only';
  if (isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) return 'permission-denied';
  if (isErrno(error, 'EIO')) return 'storage-io';
  if (
    isErrno(error, 'ERR_SQLITE_ERROR') &&
    typeof error === 'object' &&
    error !== null &&
    'errcode' in error &&
    typeof error.errcode === 'number'
  )
    return SQLITE_RETENTION_CAUSES.get(error.errcode & 0xff) ?? 'unknown';
  return 'unknown';
}

export class AdmissionReplicaRetentionError extends Error {
  readonly category: RetentionFailureCause;

  constructor(cause: Error) {
    super('Local recovery could not be saved before shutdown', { cause });
    this.name = 'AdmissionReplicaRetentionError';
    this.category = retentionFailureCause(cause);
  }
}
