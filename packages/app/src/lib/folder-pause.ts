import type { CloudFolderPauseReason } from '@inkeep/openknowledge-core/desktop-bridge';
import { t } from '@lingui/core/macro';
import { folderStatusLabel } from './folder-link';

const PAUSE_REASON_COPY: Record<CloudFolderPauseReason, () => string> = {
  'signed-out': () => t`Sign in to continue`,
  auth: () => t`Sign in to continue`,
  locked: () => t`Another OpenKnowledge process is using this folder`,
  'folder-missing': () => folderStatusLabel({ kind: 'not-found', cause: 'missing' }),
  cap: () => t`This brain has too many documents for a local folder`,
  'disk-full': () => t`Free up disk space to continue`,
  crashed: () => t`Folder sync stopped unexpectedly`,
  'host-too-old': () => t`Update OpenKnowledge to keep syncing this folder`,
  'sync-state-outdated': () => t`This folder needs a fresh copy from the cloud`,
  'sync-state-damaged': () => t`This folder's sync records are damaged`,
};

export function isPauseReason(reason: string | null): reason is CloudFolderPauseReason {
  return reason !== null && Object.hasOwn(PAUSE_REASON_COPY, reason);
}

export function pauseReasonLabel(reason: CloudFolderPauseReason): string {
  return PAUSE_REASON_COPY[reason]();
}
