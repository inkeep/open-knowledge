import type { UploadLimits } from '@inkeep/openknowledge-core/uploads';
import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { assetHoldReasonCopy } from '@/lib/cloud-folder-stuck-copy';
import type { FileStatus } from '@/lib/file-status';
import { desktopUpdateGuidance } from '@/lib/public-api-guidance';

export const WAITING_TO_UPLOAD_MESSAGE = msg`Waiting to upload`;

export type ReportableFileStatus = Exclude<FileStatus, { kind: 'busy' }>;

export function isReportableFileStatus(state: FileStatus) {
  return state.kind !== 'busy';
}

interface FileStatusCopy {
  readonly title: MessageDescriptor;
  readonly sentence?: string;
}

export function fileStatusCopy(
  state: ReportableFileStatus,
  limits: UploadLimits | undefined,
): FileStatusCopy {
  switch (state.kind) {
    case 'uploading':
      return { title: msg`Uploading` };
    case 'retrying':
      return { title: msg`Uploading`, sentence: t`It's trying again on its own.` };
    case 'waiting-for-connection':
      return {
        title: WAITING_TO_UPLOAD_MESSAGE,
        sentence: t`It uploads once the cloud can be reached.`,
      };
    case 'pending-rename':
      return {
        title: msg`Rename waiting`,
        sentence: t`The new name reaches the brain once the cloud can be reached.`,
      };
    case 'pending-delete':
      return {
        title: msg`Delete waiting`,
        sentence: t`It's deleted from the brain once the cloud can be reached.`,
      };
    case 'storage-full':
      return {
        title: WAITING_TO_UPLOAD_MESSAGE,
        sentence: t`The cloud is out of storage. It uploads once there's room.`,
      };
    case 'storage-quota':
      return {
        title: WAITING_TO_UPLOAD_MESSAGE,
        sentence: t`A storage limit has been reached. It uploads once there's room.`,
      };
    case 'cloud-outdated':
      return { title: WAITING_TO_UPLOAD_MESSAGE, sentence: t`The cloud needs an update first.` };
    case 'unverified':
      return {
        title: WAITING_TO_UPLOAD_MESSAGE,
        sentence: desktopUpdateGuidance(t`Update OpenKnowledge to keep uploading to this brain.`),
      };
    case 'failed':
      return {
        title: msg({ message: "Couldn't sync {name}" }),
        sentence:
          state.cloudCopyKept === true
            ? undefined
            : assetHoldReasonCopy(state.reason, state.root, limits),
      };
    case 'unfinished':
      return {
        title: msg({ message: "Couldn't finish uploading {name}" }),
        sentence: t`Upload it again to keep it in the brain.`,
      };
    case 'not-saved':
      return {
        title: msg`Not saved on this device`,
        sentence: t`It opens once the cloud can be reached.`,
      };
  }
}

export function fileStatusIconKind(kind: ReportableFileStatus['kind']) {
  switch (kind) {
    case 'not-saved':
      return 'offline';
    case 'failed':
    case 'unfinished':
      return 'error';
    case 'uploading':
    case 'retrying':
      return 'progress';
    default:
      return 'waiting';
  }
}
