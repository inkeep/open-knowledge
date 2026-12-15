import { constants } from 'node:os';

export type FilesystemErrnoClass = 'full' | 'readonly' | 'error';

export function errnoCodeOf(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

export function knownFilesystemErrorCode(err: unknown): string {
  const code = errnoCodeOf(err);
  return code !== undefined && Object.hasOwn(constants.errno, code) ? code : 'unknown';
}

function classifyFilesystemErrnoCode(code: string | undefined): FilesystemErrnoClass {
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'full';
  if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') return 'readonly';
  return 'error';
}

export function classifyFilesystemErrno(err: unknown): FilesystemErrnoClass {
  return classifyFilesystemErrnoCode(errnoCodeOf(err));
}

export type StorageFailureClass = 'full' | 'busy' | 'error';

const STORAGE_FAILURE_CODE = /^(?:E[A-Z0-9]+|SQLITE_[A-Z0-9_]+|CLOUD_DB_BUSY)$/;
const MAX_CAUSE_DEPTH = 4;

export function storageFailureCode(err: unknown): string | undefined {
  let node = err;
  for (
    let depth = 0;
    depth < MAX_CAUSE_DEPTH && typeof node === 'object' && node !== null;
    depth++
  ) {
    const code = errnoCodeOf(node);
    if (code !== undefined && STORAGE_FAILURE_CODE.test(code)) return code;
    node = (node as { readonly cause?: unknown }).cause;
  }
  return undefined;
}

export function classifyStorageFailureCode(code: string): StorageFailureClass {
  if (code === 'SQLITE_FULL' || classifyFilesystemErrnoCode(code) === 'full') return 'full';
  if (code === 'CLOUD_DB_BUSY' || code.startsWith('SQLITE_BUSY') || code === 'SQLITE_LOCKED')
    return 'busy';
  return 'error';
}
