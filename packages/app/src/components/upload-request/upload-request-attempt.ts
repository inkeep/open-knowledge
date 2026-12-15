import type {
  UploadCallResult,
  UploadListQuery,
  UploadPage,
  UploadRequestPage,
} from '@inkeep/openknowledge-core/uploads';
import { uploadParentDocNameForFolderDrop } from '@/components/file-tree-adapter';
import type { CloudUploadHandle, CloudUploadQueue } from '@/editor/image-upload/cloud-upload-queue';
import {
  noteCloudUploadSettled,
  noteUploadAttempt,
} from '@/editor/image-upload/upload-breadcrumbs';

export interface UploadRequestAttempt {
  readonly page: UploadRequestPage;
  readonly name: string;
  readonly forRequest: boolean;
}

export function enqueueUploadRequestAttempt(
  queue: CloudUploadQueue,
  file: File,
  attempt: UploadRequestAttempt,
): CloudUploadHandle {
  const folder = attempt.page.folder ?? '';
  const name = attempt.name.trim() || file.name;
  const noted = noteUploadAttempt(file, 'upload-page', { targetFolder: folder });
  const handle = queue.enqueue(file, {
    parentDocName: uploadParentDocNameForFolderDrop(folder, name),
    placement: 'parent_dir',
    folder,
    name,
    channel: 'upload_page',
    end: 'discard',
    ...(attempt.forRequest ? { requestId: attempt.page.requestId } : {}),
  });
  void handle.settled.then((result) => noteCloudUploadSettled(noted, result));
  return handle;
}

export interface UploadRequestLanded {
  readonly path: string;
  readonly name: string;
}

interface UploadListClient {
  list(query: UploadListQuery): Promise<UploadCallResult<UploadPage>>;
}

export async function landedForUploadRequest(
  client: UploadListClient,
  requestId: string,
): Promise<UploadRequestLanded | undefined> {
  let cursor: string | undefined;
  do {
    const listed = await client.list(cursor === undefined ? { requestId } : { requestId, cursor });
    if (!listed.ok) return undefined;
    const answered = listed.value.items.find((item) => item.status === 'complete');
    if (answered !== undefined) return { path: answered.path, name: answered.name };
    cursor = listed.value.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return undefined;
}
