import type { CloudAssetStatusEntry } from '@inkeep/openknowledge-core/desktop-bridge';
import type { UploadListingState } from '@inkeep/openknowledge-core/uploads';
import { pendingAssetOperation } from '@/components/file-tree-pending-uploads';
import {
  listedOrDaemonUploadView,
  type NotReadyAssetUploadView,
  RETRYING,
  WAITING_FOR_CONNECTION,
} from '@/editor/components/asset-upload-view';
import type { SyncTone } from './sync-status';

type FileUploadStatus =
  | NotReadyAssetUploadView
  | NonNullable<ReturnType<typeof pendingAssetOperation>>;
export type FileStatus =
  | FileUploadStatus
  | { readonly kind: 'busy' }
  | { readonly kind: 'not-saved' };

const rank = {
  failed: 0,
  unfinished: 0,
  busy: 1,
  uploading: 1,
  retrying: 1,
  'pending-rename': 2,
  'pending-delete': 2,
  'waiting-for-connection': 2,
  'storage-full': 2,
  'storage-quota': 2,
  'cloud-outdated': 2,
  unverified: 2,
  'not-saved': 3,
} as const satisfies Record<FileStatus['kind'], number>;

function fileStatusTone(kind: FileStatus['kind']) {
  return (rank[kind] === 0 ? 'red' : 'gray') satisfies SyncTone;
}

export function fileStatusMark(kind: FileStatus['kind']) {
  switch (kind) {
    case 'busy':
    case 'uploading':
    case 'retrying':
      return 'spinner';
    case 'not-saved':
      return 'offline';
    default:
      return fileStatusTone(kind);
  }
}

interface FileStatusInput {
  readonly listing?: UploadListingState;
  readonly daemon?: CloudAssetStatusEntry;
  readonly retrying?: boolean;
  readonly waiting?: boolean;
  readonly busy?: boolean;
  readonly notSaved?: boolean;
}

function uploadStatus(input: FileStatusInput) {
  const operation = pendingAssetOperation(input.daemon);
  if (operation) return operation;
  if (input.retrying) return RETRYING;
  if (input.waiting) return WAITING_FOR_CONNECTION;
  return listedOrDaemonUploadView(input.listing, input.daemon);
}

export function fileStatus(input: FileStatusInput): readonly FileStatus[] {
  const states: FileStatus[] = [];
  if (input.busy) states.push({ kind: 'busy' });
  const upload = uploadStatus(input);
  if (upload.kind !== 'ready') states.push(upload);
  else if (input.notSaved) states.push({ kind: 'not-saved' });
  return states.sort((a, b) => rank[a.kind] - rank[b.kind]);
}
