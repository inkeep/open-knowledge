import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import { t } from '@lingui/core/macro';
import type { Editor } from '@tiptap/core';
import { getEditorForDoc } from '@/editor/active-editor';
import { type EditorTeardownCause, editorTeardownCause } from '@/editor/editor-teardown';
import { getEditorPageId } from '@/editor/extensions/doc-context';
import { currentRoute } from '@/lib/app-route';
import { recordAssetLinkInserted } from '@/lib/asset-link-telemetry';
import { waitForCreated, waitForLinkTarget, waitForSettled } from '@/lib/asset-upload-status';
import { holdDaemonLinkLease } from '@/lib/daemon-link-lease';
import { writeThroughDaemon } from '@/lib/daemon-upload-path';
import { pageNameFromHash } from '@/lib/doc-hash';
import { currentDocumentIndex } from '../page-list-cache';
import { mediaSrcOfAssetPath } from '../utils/media-src';
import { cloudUploadQueue } from './cloud-upload-queue.ts';
import type { CloudUploadFailure } from './cloud-upload-queue-state.ts';
import { daemonWriteRefusalCopy } from './daemon-upload-failure.ts';
import { pageLinkedAssetPaths } from './page-linked-asset-paths.ts';
import { singleFileUploadMessage } from './upload-admission.ts';
import {
  noteCloudUploadSettled,
  noteDaemonUploadSettled,
  noteUploadAttempt,
  type PickerUploadEntry,
  type UploadAttempt,
} from './upload-breadcrumbs.ts';
import {
  UploadFailedError,
  type UploadFailureKind,
  uploadCancelledMessage,
} from './upload-failure.ts';
import { uploadFailureText } from './upload-refusal-copy.ts';

interface UploadFileResult {
  url: string;
}

export interface UploadPathFollow {
  readonly signal: AbortSignal;
  readonly onMoved: (fromUrl: string, toUrl: string) => void;
}

interface UploadFileDeps {
  entry?: PickerUploadEntry;
  documentPath?: string | null;
  follow?: UploadPathFollow;
  singleFile?: boolean;
  onWaiting?: (waiting: boolean) => void;
}

export async function uploadFile(
  file: File,
  // biome-ignore lint/correctness/noUnusedFunctionParameters: kept on the public signature so PropPanel + PropUploadButton compile unchanged after the per-MIME → unified endpoint flip; the picker's <input accept> already filters at the OS dialog
  accept: readonly string[],
  deps: UploadFileDeps = {},
): Promise<UploadFileResult> {
  if (deps.entry === 'cover') return uploadStoredFile(file, deps);
  const follow = deps.follow;
  const { url } = await uploadStoredFile(file, {
    ...deps,
    ...(follow === undefined
      ? {}
      : {
          follow: {
            signal: follow.signal,
            onMoved: (fromUrl: string, toUrl: string) =>
              follow.onMoved(srcOfStoredUrl(fromUrl), srcOfStoredUrl(toUrl)),
          },
        }),
  });
  return { url: srcOfStoredUrl(url) };
}

function srcOfStoredUrl(url: string): string {
  return mediaSrcOfAssetPath(url.slice(1));
}

async function uploadStoredFile(file: File, deps: UploadFileDeps): Promise<UploadFileResult> {
  if (deps.singleFile) throw new UploadFailedError(singleFileUploadMessage(), 'single-file-mode');

  const index = currentDocumentIndex();
  const documentPath =
    deps.documentPath !== undefined ? deps.documentPath : pageNameFromHash(currentRoute(), index);
  if (!documentPath) {
    throw new Error('No document is open');
  }

  const attempt = noteUploadAttempt(file, deps.entry, { documentPath });
  return uploadCloudFile(file, documentPath, deps, attempt);
}

function failureKind(failure: CloudUploadFailure): UploadFailureKind | 'refused' {
  if (failure.kind === 'unreadable') return 'file-unreadable';
  if (failure.kind === 'refused' && failure.failure.kind === 'network') return 'network';
  return 'refused';
}

function assetUrl(path: string): string {
  return path.startsWith('/') ? path : `/${path}`;
}

async function linkDaemonWrite(
  written: { readonly projectUrl: string; readonly path: string; readonly deduped: boolean },
  documentPath: string,
  follow: UploadPathFollow | undefined,
): Promise<UploadFileResult> {
  if (written.deduped) {
    recordAssetLinkInserted('existing');
    return { url: assetUrl(written.path) };
  }
  const releaseLease =
    follow === undefined
      ? undefined
      : holdDaemonLinkLease(written.projectUrl, written.path, documentPath);
  const reserved = await waitForLinkTarget(written.path, CLOUD_ASSET_LINK_WAIT_MS, follow?.signal);
  recordAssetLinkInserted(reserved === null ? 'local' : 'reserved');
  const linked = reserved?.path ?? written.path;
  if (follow !== undefined && reserved?.deduped !== true) {
    void followDaemonPath(written.path, linked, follow).finally(() => releaseLease?.());
  } else {
    releaseLease?.();
  }
  return { url: assetUrl(linked) };
}

async function followDaemonPath(
  localPath: string,
  linkedPath: string,
  follow: UploadPathFollow,
): Promise<void> {
  let linked = linkedPath;
  const move = (path: string | null): void => {
    if (path === null || path === linked) return;
    follow.onMoved(assetUrl(linked), assetUrl(path));
    linked = path;
  };
  const reserved = await waitForCreated(localPath, Number.POSITIVE_INFINITY, follow.signal);
  move(reserved?.path ?? null);
  if (reserved === null || reserved.deduped) return;
  move(await waitForSettled(localPath, follow.signal));
}

function linkedAssetPathsOf(documentPath: string): readonly string[] {
  const editor = getEditorForDoc(documentPath);
  return editor === null ? [] : pageLinkedAssetPaths(editor);
}

async function uploadThroughQueue(
  file: File,
  documentPath: string,
  page: Editor | null,
  onWaiting: ((waiting: boolean) => void) | undefined,
  attempt: UploadAttempt,
): Promise<UploadFileResult> {
  let teardown: EditorTeardownCause | undefined;
  const handle = cloudUploadQueue().enqueue(
    file,
    { parentPath: documentPath },
    onWaiting === undefined ? {} : { onWaiting },
  );
  let stopWatchingPage = (): void => {};
  if (page !== null) {
    const leave = () => {
      teardown = editorTeardownCause(page);
      handle.cancel();
    };
    if (page.isDestroyed) leave();
    else {
      page.on('destroy', leave);
      stopWatchingPage = () => page.off('destroy', leave);
    }
  }
  const result = await handle.settled;
  stopWatchingPage();
  noteCloudUploadSettled(attempt, result);
  if (result.kind === 'done') return { url: assetUrl(result.path) };
  if (result.kind === 'failed') {
    console.error('[uploadFile] cloud upload failed', {
      uploadId: attempt.id,
      documentPath,
      failure: result.failure,
    });
    throw new UploadFailedError(
      uploadFailureText(result.copy),
      failureKind(result.failure),
      result.copy.outOfStorage,
    );
  }
  if (teardown !== undefined && result.kind === 'cancelled')
    throw new UploadFailedError(uploadCancelledMessage(teardown, file.name), 'left-page');
  throw new UploadFailedError(t`The upload stopped before it finished.`, 'stopped');
}

async function uploadCloudFile(
  file: File,
  documentPath: string,
  deps: UploadFileDeps,
  attempt: UploadAttempt,
): Promise<UploadFileResult> {
  const editor = getEditorForDoc(documentPath);
  const pageId = editor === null ? null : getEditorPageId(editor);
  const written = await writeThroughDaemon(
    file,
    { parentPath: documentPath, linksPage: true, ...(pageId === null ? {} : { pageId }) },
    { linkedAssetPaths: () => linkedAssetPathsOf(documentPath) },
  );
  if (written.kind === 'not-active')
    return uploadThroughQueue(file, documentPath, editor, deps.onWaiting, attempt);
  noteDaemonUploadSettled(attempt, written);
  if (written.kind === 'written') return linkDaemonWrite(written, documentPath, deps.follow);
  throw new UploadFailedError(
    uploadFailureText(daemonWriteRefusalCopy(written.refusal, file.name)),
    written.refusal.reason === 'unreadable' ? 'file-unreadable' : 'refused',
  );
}
