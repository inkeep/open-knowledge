import {
  classifyPublicApiError,
  isPublicApiAnswerObject,
} from '@inkeep/openknowledge-core/public-api';
import type { ProblemType } from '@inkeep/openknowledge-core/schemas/api';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { AssetNotReadyError } from '@/lib/asset-read';
import { historyRefusalMessage } from '@/lib/history-refusal';
import {
  failureMayHaveApplied,
  type PublicApiCallEffect,
  refusedAfterFailedOpen,
} from '@/lib/public-api-failure';
import { REASON_COPY } from '@/lib/reason-copy';

export type FileRestoreRefusal =
  | 'changed'
  | 'editor-needed'
  | 'workspace-read-only'
  | 'deleted'
  | 'unreadable'
  | 'skill-folder'
  | 'uploading'
  | 'upload-unfinished'
  | 'unavailable'
  | 'project-open-failed'
  | 'unconfirmed'
  | 'failed';

const INVALID_REQUEST = 'urn:openknowledge:error:invalid-request' satisfies ProblemType;
const ASSET_NOT_READY = 'urn:openknowledge:error:asset-not-ready' satisfies ProblemType;
const VERSION_UNREADABLE = 'urn:openknowledge:error:version-unreadable' satisfies ProblemType;

export function fileRestoreRefusalOf(
  error: unknown,
  effect: PublicApiCallEffect,
): FileRestoreRefusal {
  if (error instanceof AssetNotReadyError)
    return error.status === 'incomplete' ? 'upload-unfinished' : 'uploading';
  const failure = classifyPublicApiError(error);
  if (failureMayHaveApplied(failure, effect)) return 'unconfirmed';
  if (failure.source !== 'api') return 'failed';
  if (failure.cause === 'WORKSPACE_READ_ONLY') return 'workspace-read-only';
  const data = failure.defined && isPublicApiAnswerObject(failure.data) ? failure.data : undefined;
  switch (failure.code) {
    case 'PRECONDITION_FAILED':
      return 'changed';
    case 'BAD_REQUEST':
      return data?.type === INVALID_REQUEST && data.field === 'version' ? 'skill-folder' : 'failed';
    case 'CONFLICT':
      if (data?.type !== ASSET_NOT_READY) return 'failed';
      return data.state === 'uploading' ? 'uploading' : 'upload-unfinished';
    case 'FORBIDDEN':
      return 'editor-needed';
    case 'NOT_FOUND':
      return data?.resource === 'version' ? 'unreadable' : 'deleted';
    case 'GONE':
      return data?.type === VERSION_UNREADABLE ? 'unreadable' : 'failed';
    case 'SERVICE_UNAVAILABLE':
      if (data?.committed === true) return 'unconfirmed';
      return refusedAfterFailedOpen(error) ? 'project-open-failed' : 'unavailable';
    default:
      return 'failed';
  }
}

export function fileRestoreRefusalRelists(refusal: FileRestoreRefusal): boolean {
  return refusal === 'changed' || refusal === 'deleted' || refusal === 'unconfirmed';
}

export function fileRestoreRefusalCopy(
  refusal: FileRestoreRefusal,
  translate: (message: MessageDescriptor) => string,
): string {
  switch (refusal) {
    case 'changed':
      return translate(msg`This file changed since you opened its history`);
    case 'editor-needed':
      return translate(
        msg`Only editors can restore a version. Ask a brain Owner or Editor for edit access.`,
      );
    case 'workspace-read-only':
      return translate(REASON_COPY.workspace_read_only());
    case 'deleted':
      return translate(msg`This file was deleted, so its versions can’t be restored.`);
    case 'unreadable':
      return translate(historyRefusalMessage('unreadable'));
    case 'skill-folder':
      return translate(
        msg`This version is a skill file, and this file is no longer in a skill folder. Move it into a skill folder to restore this version.`,
      );
    case 'uploading':
      return translate(msg`This file is still uploading. Try again once it finishes.`);
    case 'upload-unfinished':
      return translate(msg`This file’s upload did not finish. Upload the file again.`);
    case 'unavailable':
      return translate(historyRefusalMessage('unavailable'));
    case 'project-open-failed':
      return translate(msg`This brain couldn't finish opening, so editing is off.`);
    case 'unconfirmed':
      return translate(
        msg`Couldn’t confirm the restore. The list shows the file’s current version.`,
      );
    case 'failed':
      return translate(msg`Restore failed. The file is unchanged.`);
  }
}
