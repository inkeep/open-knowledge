import { uploadRefusal, uploadRefusalOfNameReason } from '@inkeep/openknowledge-core/uploads';
import { t } from '@lingui/core/macro';
import type { DaemonWriteRefusal } from '@/lib/daemon-upload-path';
import { cloudUploadFailureCopy } from './cloud-upload-queue.ts';
import { unsupportedFileTypeMessage } from './upload-failure.ts';
import { messageCopy, type UploadFailureCopy, uploadRefusalCopy } from './upload-refusal-copy.ts';

export function daemonWriteRefusalCopy(
  refusal: DaemonWriteRefusal,
  fileName: string,
): UploadFailureCopy {
  switch (refusal.reason) {
    case 'too-large':
      return uploadRefusalCopy(
        uploadRefusal({ cause: 'too-large', fileName, limitBytes: refusal.maxSize }),
      );
    case 'unreadable':
      return cloudUploadFailureCopy({ kind: 'unreadable' }, fileName);
    case 'unsupported-file':
      return messageCopy(unsupportedFileTypeMessage());
    case 'name-refused':
      return uploadRefusalCopy(
        uploadRefusalOfNameReason(fileName, refusal.nameReason, refusal.clashesWith),
      );
    case 'staging-unavailable':
      return messageCopy(t`You're signed out of this brain. Sign in again to reconnect.`);
    case 'folder-missing':
      return messageCopy(t`The folder is missing`);
    case 'disk':
      return messageCopy(t`The file could not be saved. Try again.`);
    case 'not-cloud-window':
    case 'invalid-request':
    case 'path-escape':
    case 'failed':
      return messageCopy(t`Upload failed`);
    default: {
      const exhaustive: never = refusal;
      return exhaustive;
    }
  }
}
