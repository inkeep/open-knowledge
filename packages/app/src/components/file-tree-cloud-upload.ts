import {
  uploadedPathForSidebarDrop,
  uploadParentPathForFolderDrop,
} from '@/components/file-tree-adapter';
import {
  type CloudUploadQueue,
  type CloudUploadResult,
  cloudUploadQueue,
} from '@/editor/image-upload/cloud-upload-queue';
import { daemonWriteRefusalCopy } from '@/editor/image-upload/daemon-upload-failure';
import {
  noteCloudUploadSettled,
  noteDaemonUploadSettled,
  noteUploadAttempt,
  type UploadAttempt,
} from '@/editor/image-upload/upload-breadcrumbs';
import {
  outOfStorageCopy,
  type UploadFailureCopy,
} from '@/editor/image-upload/upload-refusal-copy';
import { type DroppedUploadRow, holdDroppedUploadRow } from '@/lib/arriving-asset-links';
import { waitForCreated } from '@/lib/asset-upload-status';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { type DaemonWriteTarget, writeThroughDaemon } from '@/lib/daemon-upload-path';
import { uploadActionOf } from '@/lib/storage-limit-capability';
import { storageLimitRefusing } from '@/lib/workspace-storage-refusal';

type SidebarCloudUpload =
  | { readonly kind: 'uploaded' }
  | { readonly kind: 'added' }
  | { readonly kind: 'exists'; readonly path: string }
  | { readonly kind: 'failed'; readonly copy: UploadFailureCopy }
  | { readonly kind: 'stopped' };

interface HandedOverSidebarUpload {
  readonly settled: Promise<SidebarCloudUpload>;
}

function settledNow(outcome: SidebarCloudUpload): HandedOverSidebarUpload {
  return { settled: Promise.resolve(outcome) };
}

function releaseWhenRetired(queue: CloudUploadQueue, id: string, row: DroppedUploadRow): void {
  const unsubscribe = queue.subscribe(() => {
    if (queue.jobs().has(id)) return;
    unsubscribe();
    row.release();
  });
  if (queue.jobs().has(id)) return;
  unsubscribe();
  row.release();
}

async function queuedOutcome(
  settled: Promise<CloudUploadResult>,
  parentDir: string,
  attempt: UploadAttempt,
  row: DroppedUploadRow,
): Promise<SidebarCloudUpload> {
  const result = await settled;
  noteCloudUploadSettled(attempt, result);
  if (result.kind === 'failed') return result;
  if (result.kind !== 'done') return { kind: 'stopped' };
  if (!result.deduped) return { kind: 'uploaded' };
  row.release();
  return {
    kind: 'exists',
    path: uploadedPathForSidebarDrop(parentDir, { src: result.src, path: result.path }),
  };
}

export async function startCloudSidebarUpload(
  file: File,
  parentDir: string,
  signal: AbortSignal,
): Promise<HandedOverSidebarUpload> {
  const refusedLimit = storageLimitRefusing(uploadActionOf(file));
  if (refusedLimit !== null)
    return settledNow({
      kind: 'failed',
      get copy() {
        return outOfStorageCopy(refusedLimit);
      },
    });
  const target: DaemonWriteTarget = {
    parentPath: uploadParentPathForFolderDrop(parentDir, file.name || 'upload'),
    linksPage: false,
    placement: 'parent_dir',
    folder: parentDir,
  };
  const row = holdDroppedUploadRow(target.parentPath);
  const attempt = noteUploadAttempt(file, 'file-tree', { targetFolder: parentDir });
  const written = await writeThroughDaemon(file, target);
  if (written.kind === 'not-active') {
    if (signal.aborted) {
      noteCloudUploadSettled(attempt, { kind: 'ended' });
      row.release();
      return settledNow({ kind: 'stopped' });
    }
    const queue = cloudUploadQueue();
    const queued = queue.enqueue(file, target);
    releaseWhenRetired(queue, queued.id, row);
    return { settled: queuedOutcome(queued.settled, parentDir, attempt, row) };
  }
  noteDaemonUploadSettled(attempt, written);
  if (written.kind === 'written' && !written.deduped && !written.page) {
    row.moveTo(written.path);
    void waitForCreated(written.path, Number.POSITIVE_INFINITY, getBrainScopeSignal()).then(() =>
      row.release(),
    );
    return settledNow({ kind: 'added' });
  }
  row.release();
  if (written.kind === 'written')
    return settledNow(written.deduped ? { kind: 'exists', path: written.path } : { kind: 'added' });
  return settledNow({
    kind: 'failed',
    get copy() {
      return daemonWriteRefusalCopy(written.refusal, file.name);
    },
  });
}
