import type { ProblemDetails } from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import {
  type UploadProblemType,
  UploadProblemTypeSchema,
  uploadRefusalOfProblem,
} from '@inkeep/openknowledge-core/uploads';
import { t } from '@lingui/core/macro';
import { getBrainOpenState } from '@/lib/brain-open-store';
import { formatLocalizedDecimalByteSize, formatLocalizedFileSize } from '@/lib/byte-size';
import { folderSyncPausedReason } from '@/lib/folder-sync-refusal';
import { failedOpenWriteGuidance, openingWriteGuidance } from '@/lib/public-api-failure';
import { REASON_COPY } from '@/lib/reason-copy';
import {
  type StorageRefusedLimit,
  workspaceStorageRefusalMessage,
} from '@/lib/workspace-storage-refusal';
import type { EditorTeardownCause } from '../editor-teardown.ts';
import { singleFileUploadMessage } from './upload-admission.ts';
import {
  messageCopy,
  outOfStorageCopy,
  type UploadFailureCopy,
  uploadRefusalCopy,
} from './upload-refusal-copy.ts';

export type UploadFailureKind = 'file-unreadable' | 'network' | 'single-file-mode';

export class UploadFailedError extends Error {
  readonly kind: UploadFailureKind | 'refused' | 'left-page' | 'stopped';
  readonly outOfStorage: StorageRefusedLimit | undefined;

  constructor(
    message: string,
    kind: UploadFailureKind | 'refused' | 'left-page' | 'stopped',
    outOfStorage?: StorageRefusedLimit,
  ) {
    super(message);
    this.name = 'UploadFailedError';
    this.kind = kind;
    this.outOfStorage = outOfStorage;
  }
}

export function uploadCancelledMessage(cause: EditorTeardownCause, storedName: string): string {
  const fileName = escapeNameForDisplay(storedName);
  switch (cause) {
    case 'closed':
      return t`Upload of ${fileName} was cancelled because you left the page.`;
    case 'renamed':
      return t`Upload of ${fileName} was cancelled because the page was moved or renamed. Add it again.`;
    default:
      return cause satisfies never;
  }
}

export function uploadFailureMessage(kind: UploadFailureKind, storedName: string): string {
  if (kind === 'single-file-mode') return singleFileUploadMessage();
  const fileName = escapeNameForDisplay(storedName);
  return kind === 'file-unreadable'
    ? t`Couldn't read ${fileName}. It may have been moved, deleted, or not finished downloading. Try adding it again.`
    : t`Couldn't reach the OpenKnowledge server to upload ${fileName}.`;
}

export function unsupportedFileTypeMessage(): string {
  return t`This file type can't be uploaded. Try a different file.`;
}

export function folderDropMessage(): string {
  return t`Folders can't be dropped here. Drop the files inside the folder instead.`;
}

type ProblemCopy = (problem: ProblemDetails) => string;

function storageQuotaExceededMessage(problem: ProblemDetails): string {
  return t(
    REASON_COPY.storage_quota_exceeded(
      typeof problem.limitBytes === 'number'
        ? formatLocalizedDecimalByteSize(problem.limitBytes)
        : undefined,
    ),
  );
}

function fileTooLargeMessage(problem: ProblemDetails): string {
  if (typeof problem.limitBytes !== 'number') return t`This file is too large to upload`;
  const limit = formatLocalizedFileSize(problem.limitBytes);
  return t`This file is larger than the ${limit} upload limit.`;
}

export function uploadCredentialMessage(): string {
  return t`Your cloud sign-in expired or changed to a different account. Try again and sign in with the same account.`;
}

function uploadTookTooLongMessage(): string {
  return t`The upload took too long to finish. Try again.`;
}

function brainUnavailableMessage(): string {
  return t`Your access was removed or this brain is no longer available. Ask a workspace administrator if you think this is a mistake.`;
}

function folderSyncRefusedMessage(): string {
  return t`Folder sync stopped accepting this file. Try again.`;
}

export function uploadFolderCollisionMessage(): string {
  return t`A file already uses the name of a folder this upload needs. Rename that file and try again.`;
}

function uploadPermissionMessage(): string {
  return t`You do not have permission to upload files to this brain. Ask a brain Owner or Editor for edit access.`;
}

export function uploadPermissionCopy(storedName: string): UploadFailureCopy {
  const fileName = escapeNameForDisplay(storedName);
  return {
    title: t`You do not have permission to upload ${fileName} to this brain.`,
    description: t`Ask a brain Owner or Editor for edit access.`,
  };
}

const UPLOAD_PROBLEM_COPY = {
  'urn:openknowledge:error:brain-action-credential': uploadCredentialMessage,
  'urn:openknowledge:error:brain-action-permission': uploadPermissionMessage,
  'urn:openknowledge:error:brain-action-superseded': () =>
    t`Your brain access changed. Ask a brain Owner to check your access before trying again.`,
  'urn:openknowledge:error:brain-action-stale': () =>
    t`Brain permissions could not be checked. Try again shortly.`,
  'urn:openknowledge:error:invalid-request': () =>
    t`This upload could not be read. Try adding the file again.`,
  'urn:openknowledge:error:content-mismatch': () => t`The file changed while uploading. Try again.`,
  'urn:openknowledge:error:part-size-mismatch': () =>
    t`Part of this file arrived with the wrong size. Try adding it again.`,
  'urn:openknowledge:error:membership-unavailable': brainUnavailableMessage,
  'urn:openknowledge:error:forbidden': () =>
    t`Only the person who started this upload can change it.`,
  'urn:openknowledge:error:upload-not-found': (problem) =>
    problem.reason === 'expired'
      ? t`This upload expired before it finished. Add the file again.`
      : t`This upload ended before it finished. Add the file again.`,
  'urn:openknowledge:error:upload-state-conflict': () =>
    t`This upload has already finished or ended.`,
  'urn:openknowledge:error:idempotency-key-reused': () =>
    t`This upload clashed with an earlier one. Try adding the file again.`,
  'urn:openknowledge:error:concurrent-operation': () =>
    t`This upload is busy. Try again in a moment.`,
  'urn:openknowledge:error:asset-uploading': assetStillUploadingMessage,
  'urn:openknowledge:error:asset-not-ready': () => t`This file hasn't finished uploading.`,
  'urn:openknowledge:error:asset-not-found': () => t`The file to replace no longer exists.`,
  'urn:openknowledge:error:document-not-found': () =>
    t`The page this file was added to no longer exists. Open the page again and add the file.`,
  'urn:openknowledge:error:asset-name-refused': (problem) =>
    assetNameRefusedMessage(problem.nameReason ?? problem.reason),
  'urn:openknowledge:error:not-a-folder': uploadFolderCollisionMessage,
  'urn:openknowledge:error:reserved-document-name': () => t`That name is reserved. Choose another.`,
  'urn:openknowledge:error:document-already-exists': () =>
    t`Something with that name already exists.`,
  'urn:openknowledge:error:name-collision': uploadFolderCollisionMessage,
  'urn:openknowledge:error:asset-precondition-failed': () =>
    t`The file changed while you were replacing it. Try again.`,
  'urn:openknowledge:error:precondition-required': () =>
    t`Replacing this file needs its current version. Try again.`,
  'urn:openknowledge:error:file-too-large': fileTooLargeMessage,
  'urn:openknowledge:error:unsupported-asset-type': unsupportedFileTypeMessage,
  'urn:openknowledge:error:rate-limited': () => t`Too many uploads at once. Try again in a moment.`,
  'urn:openknowledge:error:brain-busy': () =>
    getBrainOpenState().phase === 'checking'
      ? openingWriteGuidance()
      : t`This brain is busy with other requests. Try again in a moment.`,
  'urn:openknowledge:error:sync-not-active': () => folderSyncPausedReason(),
  'urn:openknowledge:error:request-timeout': uploadTookTooLongMessage,
  'urn:openknowledge:error:api-timeout': uploadTookTooLongMessage,
  'urn:openknowledge:error:payload-too-large': fileTooLargeMessage,
  'urn:openknowledge:error:brain-importing': () =>
    t`This brain is still being set up from an import. Try again in a moment.`,
  'urn:openknowledge:error:principal-mismatch': uploadCredentialMessage,
  'urn:openknowledge:error:upgrade-required': () =>
    t`Update OpenKnowledge to keep uploading to this brain.`,
  'urn:openknowledge:error:folder-sync-binding-not-current': folderSyncRefusedMessage,
  'urn:openknowledge:error:folder-sync-operation-required': folderSyncRefusedMessage,
  'urn:openknowledge:error:unknown-brain': brainUnavailableMessage,
  'urn:openknowledge:error:api-unavailable': () =>
    t`The server is unavailable right now. Try again in a moment.`,
  'urn:openknowledge:error:storage-full': () => t`There is no storage space left for this upload.`,
  'urn:openknowledge:error:storage-quota-exceeded': storageQuotaExceededMessage,
  'urn:openknowledge:error:storage-limit-reached': () =>
    workspaceStorageRefusalMessage('assetStorage'),
  'urn:openknowledge:error:storage-error': () => t`The file could not be saved. Try again.`,
  'urn:openknowledge:error:upload-page-link-unavailable': () =>
    t`Something went wrong on the server. Try again.`,
  'urn:openknowledge:error:internal': () => t`Upload failed`,
  'urn:openknowledge:error:brain-open-failed': failedOpenWriteGuidance,
} as const satisfies Record<UploadProblemType, ProblemCopy>;

const LOCAL_UPLOAD_PROBLEM_COPY: Readonly<Record<string, ProblemCopy>> = {
  'urn:openknowledge:error:storage-readonly': () =>
    t`Storage is read-only, so this file was not saved.`,
  'urn:openknowledge:error:asset-record-write-failed': () =>
    t`The file was saved but could not be listed. Add it again to finish.`,
};

function isUploadProblemType(type: string): type is UploadProblemType {
  return UploadProblemTypeSchema.safeParse(type).success;
}

export function assetStillUploadingMessage(): string {
  return t`This file is still uploading. Try again once it finishes.`;
}

export function uploadProblemMessage(problem: ProblemDetails): string {
  const type: string = problem.type;
  if (isUploadProblemType(type)) return UPLOAD_PROBLEM_COPY[type](problem);
  return LOCAL_UPLOAD_PROBLEM_COPY[type]?.(problem) ?? problem.title;
}

export function uploadProblemCopy(
  problem: ProblemDetails,
  fileName: string,
  advertisedMaxSize?: number,
  destination?: string,
): UploadFailureCopy {
  if (problem.type === 'urn:openknowledge:error:brain-action-permission')
    return uploadPermissionCopy(fileName);
  if (problem.type === 'urn:openknowledge:error:storage-limit-reached')
    return outOfStorageCopy('assetStorage');
  if (problem.type === 'urn:openknowledge:error:sync-not-active') return pausedUploadCopy(fileName);
  const refusal = uploadRefusalOfProblem(fileName, problem, advertisedMaxSize);
  return refusal === undefined
    ? messageCopy(uploadProblemMessage(problem))
    : uploadRefusalCopy(refusal, destination);
}

function pausedUploadCopy(storedName: string): UploadFailureCopy {
  const fileName = escapeNameForDisplay(storedName);
  return { title: t`Couldn't upload ${fileName}.`, description: folderSyncPausedReason() };
}

function assetNameRefusedMessage(reason: unknown): string {
  if (reason === 'reserved_device_name')
    return t`That file name is reserved by the operating system. Rename the file and try again.`;
  if (reason === 'trailing_space')
    return t`That file name ends in a space, which cannot be stored. Rename the file and try again.`;
  if (reason === 'collision_exhausted')
    return t`Too many files in that folder share this name. Rename the file and try again.`;
  return t`That file name cannot be used in this folder. Rename the file and try again.`;
}
