import type { ProblemType } from '@inkeep/openknowledge-core';
import { classifyFilesystemErrno, type FilesystemErrnoClass } from './fs-errno.ts';

export type UploadWriteReason = Extract<
  ProblemType,
  | 'urn:openknowledge:error:collision-exhaustion'
  | 'urn:openknowledge:error:storage-full'
  | 'urn:openknowledge:error:storage-readonly'
  | 'urn:openknowledge:error:storage-error'
  | 'urn:openknowledge:error:payload-too-large'
  | 'urn:openknowledge:error:rate-limited'
  | 'urn:openknowledge:error:content-mismatch'
>;

const UPLOAD_REASON_BY_ERRNO_CLASS = {
  full: 'urn:openknowledge:error:storage-full',
  readonly: 'urn:openknowledge:error:storage-readonly',
  error: 'urn:openknowledge:error:storage-error',
} as const satisfies Record<FilesystemErrnoClass, UploadWriteReason>;

export function classifyUploadErrno(err: NodeJS.ErrnoException): UploadWriteReason {
  return UPLOAD_REASON_BY_ERRNO_CLASS[classifyFilesystemErrno(err)];
}
