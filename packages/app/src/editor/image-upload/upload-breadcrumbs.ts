import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { DaemonWrite, DaemonWriteRefusal } from '@/lib/daemon-upload-path';
import { emitDiagnosticBreadcrumb } from '@/lib/diagnostic-breadcrumb';
import type { CloudUploadResult } from './cloud-upload-queue.ts';
import type { CloudUploadFailure } from './cloud-upload-queue-state.ts';

export const UPLOAD_ATTEMPT_BREADCRUMB = 'ok-upload-attempt';
export const UPLOAD_STORED_BREADCRUMB = 'ok-upload-stored';
export const UPLOAD_FAILED_BREADCRUMB = 'ok-upload-failed';
export const UPLOAD_TRANSFER_BREADCRUMB = 'ok-upload-transfer';

export type UploadEntry =
  | 'drop'
  | 'paste'
  | 'slash'
  | 'property'
  | 'cover'
  | 'file-tree'
  | 'upload-page';

export type EditorUploadEntry = Extract<UploadEntry, 'drop' | 'paste' | 'slash'>;

export type PickerUploadEntry = Extract<UploadEntry, 'property' | 'cover'>;

export type UploadRoute = 'daemon' | 'cloud';

export type UploadFailureReason =
  | 'unreadable'
  | 'refused'
  | 'cancelled'
  | 'ended'
  | 'error'
  | CloudUploadFailure['kind'];

export type UploadTarget =
  | { readonly documentPath: string; readonly targetFolder?: never }
  | { readonly targetFolder: string; readonly documentPath?: never };

export interface UploadAttempt {
  readonly id: string;
  readonly startedAt: number;
}

export function noteUploadAttempt(
  file: File,
  entry: UploadEntry | undefined,
  target: UploadTarget,
): UploadAttempt {
  const id = randomUUID();
  emitDiagnosticBreadcrumb(UPLOAD_ATTEMPT_BREADCRUMB, {
    uploadId: id,
    entry,
    documentPath: target.documentPath,
    targetFolder: target.targetFolder,
    assetName: file.name,
    size: file.size,
    type: file.type,
    lastModified: file.lastModified,
  });
  return { id, startedAt: performance.now() };
}

function elapsedMs(attempt: UploadAttempt): number {
  return Math.round(performance.now() - attempt.startedAt);
}

export function noteUploadStored(
  attempt: UploadAttempt,
  stored: { readonly route: UploadRoute; readonly path: string; readonly deduped: boolean },
): void {
  emitDiagnosticBreadcrumb(UPLOAD_STORED_BREADCRUMB, {
    uploadId: attempt.id,
    route: stored.route,
    assetPath: stored.path,
    deduped: stored.deduped,
    durationMs: elapsedMs(attempt),
  });
}

export function noteUploadFailed(
  attempt: UploadAttempt,
  failed: {
    readonly route: UploadRoute;
    readonly reason: UploadFailureReason;
    readonly status?: number;
  },
): void {
  emitDiagnosticBreadcrumb(UPLOAD_FAILED_BREADCRUMB, {
    uploadId: attempt.id,
    route: failed.route,
    reason: failed.reason,
    status: failed.status,
    durationMs: elapsedMs(attempt),
  });
}

function daemonRefusalReason(refusal: DaemonWriteRefusal): UploadFailureReason {
  switch (refusal.reason) {
    case 'unreadable':
    case 'too-large':
      return refusal.reason;
    case 'failed':
      return 'error';
    default:
      return 'refused';
  }
}

export function noteDaemonUploadSettled(
  attempt: UploadAttempt,
  written: Exclude<DaemonWrite, { readonly kind: 'not-active' }>,
): void {
  if (written.kind === 'written') {
    noteUploadStored(attempt, { route: 'daemon', path: written.path, deduped: written.deduped });
    return;
  }
  noteUploadFailed(attempt, { route: 'daemon', reason: daemonRefusalReason(written.refusal) });
}

export function noteCloudUploadSettled(attempt: UploadAttempt, result: CloudUploadResult): void {
  switch (result.kind) {
    case 'done':
      noteUploadStored(attempt, { route: 'cloud', path: result.path, deduped: result.deduped });
      return;
    case 'failed':
      noteUploadFailed(attempt, { route: 'cloud', reason: result.failure.kind });
      return;
    case 'cancelled':
    case 'ended':
      noteUploadFailed(attempt, { route: 'cloud', reason: result.kind });
      return;
    default:
      result satisfies never;
  }
}

export function noteFileTransfer(
  entry: Extract<UploadEntry, 'drop' | 'paste'>,
  transfer: DataTransfer | null,
): void {
  if (!transfer || !Array.from(transfer.types).includes('Files')) return;
  const items = Array.from(transfer.items);
  const fileItems = items.filter((item) => item.kind === 'file');
  emitDiagnosticBreadcrumb(UPLOAD_TRANSFER_BREADCRUMB, {
    entry,
    types: Array.from(transfer.types).join(','),
    itemKinds: items.map((item) => item.kind).join(','),
    fileCount: transfer.files.length,
    unreadableItems: fileItems.filter((item) => item.getAsFile() === null).length,
  });
}

export function uploadTransferBreadcrumbs(): Plugin {
  return new Plugin({
    key: new PluginKey('uploadTransferBreadcrumbs'),
    props: {
      handleDOMEvents: {
        drop(_view, event) {
          noteFileTransfer('drop', event.dataTransfer);
          return false;
        },
        paste(_view, event) {
          noteFileTransfer('paste', event.clipboardData);
          return false;
        },
      },
    },
  });
}
