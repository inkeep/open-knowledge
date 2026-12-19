import { resolveUploadPlacement } from '@inkeep/openknowledge-core/asset-naming';
import {
  ASSET_CLASS_PROBE_BYTES,
  cloudUploadContentType,
} from '@inkeep/openknowledge-core/asset-type';
import { cloudAssetClassFor } from '@inkeep/openknowledge-core/asset-type-eager';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import {
  type DocumentBytesShortfall,
  documentBytesShortfall,
  fileRouteOfName,
  isDocumentName,
} from '@inkeep/openknowledge-core/route-admit';
import {
  knownStoredFileReason,
  type StoredFileReason,
} from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import {
  abortableUploadSleep,
  brainUploadsUrl,
  CLOUD_UPLOAD_OPEN_CAP_RETRY_AFTER_SECONDS,
  CLOUD_UPLOAD_SINGLE_PART_MAX_BYTES,
  isCapacityWaitExhausted,
  landedFileName,
  planUpload,
  type RunUploadOutcome,
  retryUploadCall,
  runUpload,
  sha256Hex,
  type UploadChannel,
  type UploadClient,
  type UploadCreateRequest,
  type UploadIntake,
  type UploadLimits,
  type UploadNaming,
  type UploadPartSource,
  type UploadPlacement,
  type UploadRetryPolicy,
  type UploadTarget,
  uploadRefusal,
} from '@inkeep/openknowledge-core/uploads';
import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import { t } from '@lingui/core/macro';
import { useSyncExternalStore } from 'react';
import { assetFileName } from '@/lib/asset-file-name';
import { brainCapabilities, getCloudBrain } from '@/lib/brain-capabilities';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { formatLocalizedFileSize } from '@/lib/byte-size';
import { type UploadDestination, uploadClientTo } from '@/lib/cloud-brain-uploads';
import { latestDocumentListRequest } from '@/lib/document-list-requests';
import { createKeyStillRemembered } from '@/lib/new-page-create';
import { shownBrainPublicApiEndpoint } from '@/lib/public-api-client';
import { clientOutdatedGuidance, unconfirmedFileChangeGuidance } from '@/lib/public-api-guidance';
import { recordCreateStorageWarning } from '@/lib/storage-usage-store';
import { toast, toastId } from '@/lib/toast';
import { getUploadLimits } from '@/lib/upload-limits-store';
import {
  browserCancelledImportJournal,
  type CancelledImportEntry,
  type CancelledImportJournal,
} from './cancelled-import-journal.ts';
import {
  brainMarkdownImporter,
  type CloudMarkdownImporter,
  ImportUnconfirmedError,
  importsAsPage,
  markdownImportFailure,
  type SentMarkdownImport,
} from './cloud-markdown-import.ts';
import {
  type CloudUploadEvent,
  type CloudUploadFailure,
  type CloudUploadJob,
  type CloudUploadJobs,
  type CloudUploadLink,
  type CloudUploadOutcome,
  cloudUploadOwnedPaths,
  cloudUploadRetryingPaths,
  cloudUploadWaitingPaths,
  createdUploadOf,
  isActiveUploadPhase,
  isPendingUploadPhase,
  joinFolder,
  landedPathOf,
  reduceCloudUploads,
} from './cloud-upload-queue-state.ts';
import {
  uploadCredentialMessage,
  uploadFailureMessage,
  uploadFolderCollisionMessage,
  uploadPermissionCopy,
  uploadProblemCopy,
} from './upload-failure.ts';
import {
  fileMessageCopy,
  messageCopy,
  outOfStorageCopy,
  type UploadFailureCopy,
  uploadRefusalCopy,
} from './upload-refusal-copy.ts';

const CLOUD_UPLOAD_ACTIVE_LIMIT = 5;

const CLOUD_UPLOAD_WAIT_PROBE_MS = 15_000;

const RESUME_RETRY_POLICY: Partial<UploadRetryPolicy> = {
  maxAttempts: 2,
  baseDelayMs: 500,
};

const RATE_LIMITED = 'urn:openknowledge:error:rate-limited';

const UPLOAD_GONE = 'urn:openknowledge:error:upload-not-found';

export type PastedUploadIntake = Extract<UploadIntake, 'clipboard_paste'>;

type NewFileTarget = Extract<UploadTarget, { readonly kind: 'new' }>;

export interface CloudUploadTarget {
  readonly parentPath: string;
  readonly placement?: UploadPlacement;
  readonly folder?: string;
  readonly intake?: PastedUploadIntake;
  readonly name?: string;
  readonly channel?: UploadChannel;
  readonly requestId?: string;
  readonly end?: 'abandon' | 'discard';
}

export type CloudUploadResult =
  | ({ readonly kind: 'done' } & CloudUploadLink)
  | {
      readonly kind: 'failed';
      readonly failure: CloudUploadFailure;
      readonly copy: UploadFailureCopy;
    }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'ended' };

export function cloudUploadFailureCopy(
  failure: CloudUploadFailure,
  fileName: string,
  advertisedMaxSize?: number,
  folder?: string,
): UploadFailureCopy {
  const destination = folder === undefined ? undefined : joinFolder(folder, fileName);
  switch (failure.kind) {
    case 'too-large':
      return uploadRefusalCopy(
        uploadRefusal({ cause: 'too-large', fileName, limitBytes: failure.maxSize }),
      );
    case 'unreadable':
      return fileMessageCopy(uploadFailureMessage('file-unreadable', fileName));
    case 'not-a-folder':
      return messageCopy(uploadFolderCollisionMessage());
    case 'refusal':
      return uploadRefusalCopy(failure.refusal, destination);
    case 'denied':
      return failure.access === 'permission'
        ? uploadPermissionCopy(fileName)
        : messageCopy(uploadCredentialMessage());
    case 'digest-mismatch':
      return fileMessageCopy(damagedUploadMessage(fileName));
    case 'out-of-storage':
      return outOfStorageCopy(failure.limit);
    case 'stayed-busy':
      return uploadRefusalCopy(uploadRefusal({ cause: 'rate', fileName }));
    case 'import-saved':
      return messageCopy(t`The file was saved. Check the brain before uploading again.`);
    case 'import-unconfirmed':
      return messageCopy(unconfirmedFileChangeGuidance());
    case 'internal':
      return messageCopy(t`Upload failed`);
    case 'refused': {
      const refusal = failure.failure;
      switch (refusal.kind) {
        case 'problem':
          return uploadProblemCopy(refusal.problem, fileName, advertisedMaxSize, destination);
        case 'network':
          return fileMessageCopy(uploadFailureMessage('network', fileName));
        case 'unserved':
          return fileMessageCopy(olderCloudMessage(fileName));
        case 'unexpected':
          if (refusal.clientOutdated !== undefined) return messageCopy(clientOutdatedGuidance());
          return messageCopy(t`Upload failed`);
        default: {
          const exhaustive: never = refusal;
          return exhaustive;
        }
      }
    }
    default: {
      const exhaustive: never = failure;
      return exhaustive;
    }
  }
}

function damagedUploadMessage(storedName: string): string {
  const fileName = escapeNameForDisplay(storedName);
  return t`${fileName} arrived damaged. Try adding it again.`;
}

function cancelledPageKeptMessage(storedPath: string): string {
  const path = escapeNameForDisplay(storedPath);
  return t`The upload of ${path} was cancelled, but its page is still in the brain you added it to. Delete it there if you don't want it.`;
}

export function cancelledPageMayRemainMessage(storedPath: string): string {
  const path = escapeNameForDisplay(storedPath);
  return t`The upload of ${path} was cancelled, but it may still have made a page in the brain you added it to, under that name or a numbered version of it. A page that already had that name is not from this upload.`;
}

function leavesImportUnknown(outcome: CloudUploadOutcome): boolean {
  return (
    outcome.kind === 'unreachable' ||
    (outcome.kind === 'failed' &&
      (outcome.failure.kind === 'internal' ||
        outcome.failure.kind === 'import-saved' ||
        outcome.failure.kind === 'import-unconfirmed'))
  );
}

function olderCloudMessage(storedName: string): string {
  const fileName = escapeNameForDisplay(storedName);
  return t`The cloud runs an older version than this app, so ${fileName} wasn't uploaded. Try again once the cloud is updated.`;
}

function storedAsFileMessage(
  storedPath: string,
  size: number,
  shortfall: DocumentBytesShortfall,
): string {
  const fileName = escapeNameForDisplay(assetFileName(storedPath));
  const limit = formatLocalizedFileSize(DOCUMENT_OPEN_BYTE_LIMIT);
  const page = fileRouteOfName(storedPath) === 'page';
  if (shortfall === 'too-large') {
    const fileSize = formatLocalizedFileSize(size);
    return page
      ? t`${fileName} is ${fileSize}, over the ${limit} limit for a page, so it was stored as a read-only file. To edit it as a page, make it smaller, delete this file, then add it again.`
      : t`${fileName} is ${fileSize}, over the ${limit} limit for editing, so it was stored as a read-only file. To edit it here, make it smaller, delete this file, then add it again.`;
  }
  return page
    ? t`${fileName} uses a text encoding other than UTF-8, so it was stored as a read-only file. To edit it as a page, save it as UTF-8, delete this file, then add it again.`
    : t`${fileName} uses a text encoding other than UTF-8, so it was stored as a read-only file. To edit it here, save it as UTF-8, delete this file, then add it again.`;
}

function noteStoredAsFile(
  link: CloudUploadLink,
  size: number,
  shortfall: DocumentBytesShortfall | undefined,
): void {
  if (link.documentPath !== undefined || shortfall === undefined || !isDocumentName(link.path))
    return;
  toast.show({
    title: storedAsFileMessage(link.path, size, shortfall),
    tone: 'info',
    id: toastId(`document-stored-as-file:${link.path}`),
  });
}

function sizeShortfall(size: number): DocumentBytesShortfall | undefined {
  return size > DOCUMENT_OPEN_BYTE_LIMIT ? 'too-large' : undefined;
}

function reasonShortfall(reason: StoredFileReason): DocumentBytesShortfall | undefined {
  switch (reason) {
    case 'over_edit_limit':
      return 'too-large';
    case 'not_utf8':
      return 'not-utf8';
    case 'svg':
    case 'protected_location':
    case 'conversion_failed':
    case 'retained_as_asset':
      return undefined;
  }
}

function rendererUploadChannel(): UploadChannel {
  return getCloudBrain() === null ? 'web' : 'desktop_renderer';
}

function rendererUploadDestination(): UploadDestination {
  const endpoint = shownBrainPublicApiEndpoint();
  if (endpoint === undefined) throw new Error('No brain is open in this window.');
  return { uploadsUrl: brainUploadsUrl(endpoint.base, endpoint.brainId), fetch: endpoint.fetch };
}

function fileUploadSource(file: Blob): UploadPartSource {
  return {
    size: file.size,
    readPart: async ({ start, end }) => new Uint8Array(await file.slice(start, end).arrayBuffer()),
  };
}

export async function buildCloudCreateRequest(
  file: File,
  target: CloudUploadTarget,
  limits: UploadLimits | undefined,
): Promise<UploadCreateRequest> {
  const head = new Uint8Array(await file.slice(0, ASSET_CLASS_PROBE_BYTES).arrayBuffer());
  const assetClass = await cloudAssetClassFor(target.name ?? file.name, head);
  const singlePartMaxSize = limits?.singlePartMaxSize ?? CLOUD_UPLOAD_SINGLE_PART_MAX_BYTES;
  const sha256 =
    file.size <= singlePartMaxSize
      ? await sha256Hex(new Uint8Array(await file.arrayBuffer()))
      : undefined;
  return {
    target: newFileTarget(target, target.name ?? file.name),
    size: file.size,
    contentType: cloudUploadContentType(assetClass),
    ...(sha256 === undefined ? {} : { sha256 }),
  };
}

function newFileTarget(target: CloudUploadTarget, name: string): NewFileTarget {
  return {
    kind: 'new',
    name,
    ...(target.folder === undefined ? { parentDocumentPath: target.parentPath } : {}),
    ...destinationOf(target),
    ...(target.intake === undefined ? {} : { naming: NAMING_OF_INTAKE[target.intake] }),
  };
}

const NAMING_OF_INTAKE = {
  clipboard_paste: 'paste',
} as const satisfies Record<PastedUploadIntake, UploadNaming>;

function destinationOf(
  target: CloudUploadTarget,
): Pick<NewFileTarget, 'folder'> | Pick<NewFileTarget, 'placement'> {
  if (target.folder !== undefined) return { folder: target.folder };
  return target.placement === undefined ? {} : { placement: target.placement };
}

function refusedBeforeCreate(
  size: number,
  limits: UploadLimits | undefined,
): CloudUploadFailure | undefined {
  if (limits === undefined) return undefined;
  const plan = planUpload(size, limits);
  if (plan.ok) return undefined;
  return plan.reason === 'too-large'
    ? { kind: 'too-large', maxSize: limits.maxSize }
    : { kind: 'internal' };
}

interface CloudUploadHooks {
  readonly onLinkReady?: (link: CloudUploadLink) => void;
  readonly onLinkMoved?: (from: CloudUploadLink, to: CloudUploadLink) => void;
  readonly onWaiting?: (waiting: boolean) => void;
  readonly onCancel?: (link: CloudUploadLink | undefined) => void;
}

export interface CloudUploadHandle {
  readonly id: string;
  readonly settled: Promise<CloudUploadResult>;
  cancel(): void;
}

export interface CloudUploadConnectivity {
  isOnline(): boolean;
  onOnline(listener: () => void): () => void;
}

export interface CloudUploadQueueOptions {
  readonly client: UploadClient;
  readonly limits?: () => UploadLimits | undefined;
  readonly maxActive?: number;
  readonly now?: () => number;
  readonly latestListingRequest?: () => number;
  readonly cancelledImports?: CancelledImportJournal;
  readonly newId?: () => string;
  readonly newIdempotencyKey?: () => string;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly connectivity?: CloudUploadConnectivity;
  readonly probeIntervalMs?: number;
  readonly markdown?: CloudMarkdownImporter;
  readonly importsMarkdown?: () => boolean;
}

type UploadAttempt = 'first' | 'resumed' | 'recreated';

interface Runtime {
  readonly file: File;
  readonly target: CloudUploadTarget;
  readonly hooks: CloudUploadHooks;
  readonly controller: AbortController;
  readonly importsPage: boolean;
  readonly resolve: (result: CloudUploadResult) => void;
  idempotencyKey: string;
  attempt: UploadAttempt;
  link?: CloudUploadLink;
  shortfall?: DocumentBytesShortfall;
  sentImport?: SentMarkdownImport & { readonly firstSentAt: number };
  createdDocumentId?: string;
  cancelledImport?: CancelledImportEntry;
}

export interface CloudUploadQueue {
  enqueue(file: File, target: CloudUploadTarget, hooks?: CloudUploadHooks): CloudUploadHandle;
  cancel(id: string): void;
  pageHidden(): void;
  stopAll(): number;
  hasPending(): boolean;
  jobs(): CloudUploadJobs;
  jobForPath(path: string): CloudUploadJob | undefined;
  listingApplied(request: number): void;
  subscribe(listener: () => void): () => void;
}

const SAVED_WITHOUT_LINK: CloudUploadOutcome = {
  kind: 'failed',
  failure: { kind: 'import-saved' },
};
const LANDED_RESOURCE_GONE: CloudUploadOutcome = { kind: 'failed', failure: { kind: 'internal' } };

function fileLink(path: string, deduped: boolean): CloudUploadLink {
  return { path, src: landedFileName(path), deduped };
}

function documentLink(path: string, deduped: boolean): CloudUploadLink {
  return { path, src: path, deduped, documentPath: path };
}

function outcomeFromRun(outcome: RunUploadOutcome, probeIntervalMs: number): CloudUploadOutcome {
  switch (outcome.kind) {
    case 'unknown':
      return SAVED_WITHOUT_LINK;
    case 'completed': {
      const { result } = outcome.completed;
      if (result.kind === 'unknown') return SAVED_WITHOUT_LINK;
      if (result.kind === 'asset')
        return result.asset === null
          ? LANDED_RESOURCE_GONE
          : { kind: 'done', ...fileLink(result.asset.path, result.deduped) };
      return result.document === null
        ? LANDED_RESOURCE_GONE
        : { kind: 'done', ...documentLink(result.document.path, result.deduped) };
    }
    case 'deduped':
      return { kind: 'done', ...fileLink(outcome.deduped.asset.path, true) };
    case 'existing-document':
      return { kind: 'done', ...documentLink(outcome.existing.document.path, true) };
    case 'aborted':
      return { kind: 'aborted' };
    case 'digest-mismatch':
      return { kind: 'failed', failure: { kind: 'digest-mismatch' } };
    case 'refused': {
      const failure = outcome.failure;
      if (
        outcome.phase === 'create' &&
        failure.kind === 'problem' &&
        failure.problem.type === RATE_LIMITED
      )
        return {
          kind: 'rate-limited',
          retryAfterMs: failure.retryAfterMs ?? CLOUD_UPLOAD_OPEN_CAP_RETRY_AFTER_SECONDS * 1000,
        };
      if (failure.kind === 'network') return { kind: 'unreachable', retryAfterMs: probeIntervalMs };
      if (isCapacityWaitExhausted(outcome))
        return { kind: 'failed', failure: { kind: 'stayed-busy', failure } };
      return { kind: 'failed', failure: { kind: 'refused', failure } };
    }
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
}

function uploadWentAway(outcome: RunUploadOutcome): boolean {
  return (
    outcome.kind === 'refused' &&
    outcome.phase !== 'create' &&
    outcome.failure.kind === 'problem' &&
    outcome.failure.problem.type === UPLOAD_GONE
  );
}

function browserConnectivity(): CloudUploadConnectivity {
  return {
    isOnline: () => globalThis.navigator?.onLine !== false,
    onOnline: (listener) => {
      if (typeof window === 'undefined') return () => undefined;
      window.addEventListener('online', listener);
      return () => window.removeEventListener('online', listener);
    },
  };
}

function folderOf(target: CloudUploadTarget): string | undefined {
  return target.placement === 'parent_dir' ? target.folder : undefined;
}

function isUnreadableFileError(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === 'NotReadableError' || error.name === 'NotFoundError')
  );
}

export function createCloudUploadQueue(options: CloudUploadQueueOptions): CloudUploadQueue {
  const client = options.client;
  const limits = options.limits ?? (() => undefined);
  const maxActive = Math.max(1, options.maxActive ?? CLOUD_UPLOAD_ACTIVE_LIMIT);
  const now = options.now ?? Date.now;
  const latestListingRequest = options.latestListingRequest ?? latestDocumentListRequest;
  const sleepFor = options.sleep ?? abortableUploadSleep;
  const retrySleep =
    (id: string) =>
    async (ms: number, signal?: AbortSignal): Promise<void> => {
      dispatch({ type: 'retry-wait', id });
      try {
        await sleepFor(ms, signal);
      } finally {
        dispatch({ type: 'retry-wait-ended', id });
      }
    };
  const newId = options.newId ?? randomUUID;
  const newIdempotencyKey = options.newIdempotencyKey ?? randomUUID;
  const connectivity = options.connectivity ?? browserConnectivity();
  const probeIntervalMs = Math.max(0, options.probeIntervalMs ?? CLOUD_UPLOAD_WAIT_PROBE_MS);
  const markdown = options.markdown ?? brainMarkdownImporter();
  let state: CloudUploadJobs = new Map();
  const runtimes = new Map<string, Runtime>();
  const listeners = new Set<() => void>();
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let stopWatchingOnline: (() => void) | undefined;

  const dispatch = (event: CloudUploadEvent): void => {
    const previous = state;
    const next = reduceCloudUploads(state, event);
    if (next === previous) return;
    state = next;
    for (const [id, runtime] of runtimes) {
      const was = previous.get(id)?.phase.kind === 'waiting';
      const is = next.get(id)?.phase.kind === 'waiting';
      if (was !== is) runtime.hooks.onWaiting?.(is);
    }
    for (const listener of listeners) listener();
  };

  const finish = (id: string, result: CloudUploadResult): void => {
    const runtime = runtimes.get(id);
    runtimes.delete(id);
    runtime?.resolve(result);
    if (result.kind !== 'done') dispatch({ type: 'retired', id });
  };

  const resultOf = (job: CloudUploadJob): CloudUploadResult | undefined => {
    const phase = job.phase;
    switch (phase.kind) {
      case 'done': {
        const { afterListing: _listing, ...link } = phase;
        return link;
      }
      case 'failed': {
        const maxSize = limits()?.maxSize;
        return {
          kind: 'failed',
          failure: phase.failure,
          get copy() {
            return cloudUploadFailureCopy(phase.failure, job.name, maxSize, job.folder);
          },
        };
      }
      case 'cancelled':
        return { kind: 'cancelled' };
      case 'ended':
        return { kind: 'ended' };
      default:
        return undefined;
    }
  };

  const importsMarkdown = options.importsMarkdown ?? (() => true);

  const channelOf = (runtime: Runtime): UploadChannel =>
    runtime.target.channel ?? rendererUploadChannel();

  const endPerTarget = (
    runtime: Runtime | undefined,
    uploadId: string,
    options: { readonly keepalive?: boolean } = {},
  ): void => {
    void (runtime?.target.end === 'discard'
      ? client.delete(uploadId, options)
      : client.end(uploadId, options));
  };

  const discardAfterCancel = (job: CloudUploadJob): void => {
    if (job.phase.kind !== 'cancelled' || job.phase.uploadId === undefined) return;
    void client.delete(job.phase.uploadId);
  };

  const handOver = (runtime: Runtime, link: CloudUploadLink): void => {
    const previous = runtime.link;
    runtime.link = link;
    if (previous === undefined) runtime.hooks.onLinkReady?.(link);
    else if (previous.path !== link.path) runtime.hooks.onLinkMoved?.(previous, link);
  };

  const replaceOnce = async (
    id: string,
    runtime: Runtime,
    request: UploadCreateRequest,
    mismatch: Extract<RunUploadOutcome, { kind: 'digest-mismatch' }>,
  ): Promise<RunUploadOutcome> => {
    const { asset, storedEtag } = mismatch.completed.result;
    if (asset === null) return mismatch;
    console.warn('[cloud-upload] digest mismatch, sending the file again', {
      uploadId: mismatch.uploadId,
      expected: mismatch.expected,
      received: mismatch.received,
    });
    return runUpload({
      client,
      source: fileUploadSource(runtime.file),
      request: {
        target: { kind: 'replace', assetId: asset.id, ifMatch: storedEtag },
        size: request.size,
        contentType: request.contentType,
      },
      channel: channelOf(runtime),
      signal: runtime.controller.signal,
      sleep: retrySleep(id),
    });
  };

  const send = (
    id: string,
    runtime: Runtime,
    request: UploadCreateRequest,
    noteCreated: (uploadId: string) => void,
  ): Promise<RunUploadOutcome> =>
    runUpload({
      client,
      source: fileUploadSource(runtime.file),
      request,
      idempotencyKey: runtime.idempotencyKey,
      channel: channelOf(runtime),
      ...(runtime.target.requestId === undefined ? {} : { requestId: runtime.target.requestId }),
      signal: runtime.controller.signal,
      ...(runtime.attempt === 'first' ? {} : { retry: RESUME_RETRY_POLICY }),
      sleep: retrySleep(id),
      onCreated: (created) => {
        noteCreated(created.id);
        dispatch({
          type: 'created',
          id,
          uploadId: created.id,
          path: created.path,
          totalBytes: runtime.file.size,
        });
        if (state.get(id)?.phase.kind !== 'uploading') {
          runtime.controller.abort();
          return;
        }
        const storage = recordCreateStorageWarning(created.warnings);
        if (storage.kind === 'warn')
          toast.show({
            title: t`This brain is nearly out of storage.`,
            description: storage.detail,
            tone: 'warning',
          });
        if (importsMarkdown() || !isDocumentName(created.path))
          handOver(runtime, { path: created.path, src: created.name, deduped: false });
      },
      onProgress: (progress) =>
        dispatch({
          type: 'progressed',
          id,
          bytesSent: progress.bytesSent,
          partsSent: progress.partsSent,
          partCount: progress.partCount,
        }),
    });

  const importAsPage = async (id: string, runtime: Runtime): Promise<CloudUploadOutcome> => {
    if (!connectivity.isOnline()) return { kind: 'unreachable', retryAfterMs: probeIntervalMs };
    const { file, target, controller, sentImport } = runtime;
    const signal = controller.signal;
    const name = target.name ?? file.name;
    let path = name;
    try {
      if (sentImport !== undefined) path = sentImport.path;
      else {
        const folder = await resolveUploadPlacement(target, () =>
          markdown.attachmentFolderPath(signal),
        );
        if (folder === undefined) {
          const refusal = uploadRefusal({
            cause: 'path',
            fileName: name,
            pathReason: 'reserved-path',
          });
          return { kind: 'failed', failure: { kind: 'refusal', refusal } };
        }
        path = joinFolder(folder, name);
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const attempt = await retryUploadCall(
        () =>
          markdown.importDocument(path, bytes, signal, {
            idempotencyKey: runtime.idempotencyKey,
            replay: sentImport !== undefined,
            ...(target.requestId === undefined ? {} : { requestId: target.requestId }),
            channel: channelOf(runtime),
            onSent: (sent) => {
              const at = now();
              if (
                runtime.sentImport !== undefined &&
                !createKeyStillRemembered(runtime.sentImport.firstSentAt, at)
              )
                throw new ImportUnconfirmedError('The import key may have expired');
              runtime.sentImport ??= { ...sent, firstSentAt: at };
              runtime.cancelledImport ??= options.cancelledImports?.sent(id, sent.path);
              dispatch({ type: 'import-sent', id });
            },
          }),
        {
          signal,
          ...(runtime.attempt === 'first' ? {} : { retry: RESUME_RETRY_POLICY }),
          sleep: (ms, sleepSignal) => {
            if (state.get(id)?.phase.kind === 'cancelling') controller.abort();
            return retrySleep(id)(ms, sleepSignal);
          },
        },
      );
      if (signal.aborted) return { kind: 'aborted' };
      if (!attempt.ok)
        return { kind: 'failed', failure: { kind: 'stayed-busy', failure: attempt } };
      const imported = attempt.value;
      if (imported.kind === 'unknown') return SAVED_WITHOUT_LINK;
      if (sentImport === undefined && imported.kind === 'document' && attempt.status === 201)
        runtime.createdDocumentId = imported.id;
      const storedFileReason =
        imported.kind === 'asset'
          ? knownStoredFileReason(imported.assetReason ?? undefined)
          : undefined;
      if (imported.kind === 'asset')
        runtime.shortfall =
          storedFileReason === undefined
            ? documentBytesShortfall(bytes)
            : reasonShortfall(storedFileReason);
      const link: CloudUploadLink = {
        path: imported.path,
        src: imported.path,
        deduped: attempt.status === 200,
        ...(imported.kind === 'document' ? { documentPath: imported.path } : {}),
        ...(storedFileReason === undefined ? {} : { storedFileReason }),
      };
      if (state.get(id)?.phase.kind === 'creating') handOver(runtime, link);
      return { kind: 'done', ...link };
    } catch (error) {
      if (signal.aborted) return { kind: 'aborted' };
      if (isUnreadableFileError(error)) return { kind: 'failed', failure: { kind: 'unreadable' } };
      const failure = markdownImportFailure(error, path, name, limits()?.maxSize);
      if (failure.kind === 'unreachable')
        return { kind: 'unreachable', retryAfterMs: probeIntervalMs };
      if (failure.kind === 'internal')
        console.error('[cloud-upload] Markdown import failed', error);
      return { kind: 'failed', failure };
    }
  };

  const settleCancelledImport = (
    runtime: Runtime,
    sent: SentMarkdownImport,
    firstAttemptOutcome?: CloudUploadOutcome,
  ): void => {
    const forget = () => runtime.cancelledImport?.forget();
    if (
      firstAttemptOutcome?.kind === 'done' &&
      firstAttemptOutcome.documentPath !== undefined &&
      runtime.createdDocumentId !== undefined
    ) {
      const { documentPath, path } = firstAttemptOutcome;
      void sent
        .trashPage(path, runtime.createdDocumentId)
        .catch((error: unknown) => {
          if (error instanceof ImportUnconfirmedError) {
            toast.show({ title: cancelledPageMayRemainMessage(path), tone: 'warning' });
            return;
          }
          console.error(
            '[cloud-upload] a cancelled import made a page that was not moved to the Trash',
            { documentPath, error },
          );
          toast.show({ title: cancelledPageKeptMessage(path), tone: 'error' });
        })
        .finally(forget);
      return;
    }
    if (firstAttemptOutcome === undefined || leavesImportUnknown(firstAttemptOutcome))
      toast.show({ title: cancelledPageMayRemainMessage(sent.path), tone: 'warning' });
    forget();
  };

  const run = async (id: string, runtime: Runtime): Promise<void> => {
    const previousImport = runtime.sentImport;
    dispatch({ type: 'started', id });
    const started = state.get(id)?.phase;
    let outcome: CloudUploadOutcome;
    let uploadId = started === undefined ? undefined : createdUploadOf(started)?.uploadId;
    const noteCreated = (created: string) => {
      uploadId = created;
    };
    try {
      const request = runtime.importsPage
        ? undefined
        : await buildCloudCreateRequest(runtime.file, runtime.target, limits());
      if (request === undefined) {
        outcome = await importAsPage(id, runtime);
      } else if (!connectivity.isOnline()) {
        outcome = { kind: 'unreachable', retryAfterMs: probeIntervalMs };
      } else {
        let ran = await send(id, runtime, request, noteCreated);
        if (runtime.attempt === 'resumed' && uploadWentAway(ran)) {
          runtime.attempt = 'recreated';
          runtime.idempotencyKey = newIdempotencyKey();
          ran = await send(id, runtime, request, noteCreated);
        }
        if (ran.kind === 'digest-mismatch') ran = await replaceOnce(id, runtime, request, ran);
        outcome = outcomeFromRun(ran, probeIntervalMs);
        const phase = state.get(id)?.phase;
        if (outcome.kind === 'done' && phase !== undefined && isPendingUploadPhase(phase)) {
          const { kind: _kind, ...link } = outcome;
          handOver(runtime, link);
        }
      }
    } catch (error) {
      if (isUnreadableFileError(error))
        outcome = { kind: 'failed', failure: { kind: 'unreadable' } };
      else {
        console.error('[cloud-upload] upload threw', error);
        outcome = { kind: 'failed', failure: { kind: 'internal' } };
      }
    }
    const before = state.get(id)?.phase;
    dispatch({ type: 'settled', id, outcome, at: now(), listing: latestListingRequest() });
    if (outcome.kind === 'unreachable' && runtime.attempt === 'first') runtime.attempt = 'resumed';
    if (before?.kind === 'cancelling') {
      if (previousImport !== undefined) settleCancelledImport(runtime, previousImport);
      else if (before.importSent === true && runtime.sentImport !== undefined)
        settleCancelledImport(runtime, runtime.sentImport, outcome);
    }
    if (
      uploadId !== undefined &&
      !(outcome.kind === 'failed' && outcome.failure.kind === 'import-saved')
    ) {
      if (before?.kind === 'cancelling') void client.delete(uploadId);
      else if (outcome.kind === 'failed') endPerTarget(runtime, uploadId);
    }
    const job = state.get(id);
    const result = job === undefined ? undefined : resultOf(job);
    if (result !== undefined) finish(id, result);
    if (result?.kind === 'done')
      noteStoredAsFile(
        result,
        runtime.file.size,
        result.storedFileReason === undefined
          ? (runtime.shortfall ?? sizeShortfall(runtime.file.size))
          : runtime.shortfall,
      );
    pump();
  };

  const reconnect = (): void => {
    dispatch({ type: 'reconnected', at: now() });
    pump();
  };

  const watchOnline = (waiting: boolean): void => {
    if (waiting && stopWatchingOnline === undefined) {
      stopWatchingOnline = connectivity.onOnline(reconnect);
    } else if (!waiting && stopWatchingOnline !== undefined) {
      stopWatchingOnline();
      stopWatchingOnline = undefined;
    }
  };

  const pump = (): void => {
    if (wakeTimer !== undefined) {
      clearTimeout(wakeTimer);
      wakeTimer = undefined;
    }
    let active = 0;
    let waiting = false;
    for (const job of state.values()) {
      if (isActiveUploadPhase(job.phase)) active++;
      if (job.phase.kind === 'waiting') waiting = true;
    }
    watchOnline(waiting);
    const online = connectivity.isOnline();
    const at = now();
    let nextWake: number | undefined;
    for (const job of state.values()) {
      const phase = job.phase;
      if (phase.kind !== 'queued' && phase.kind !== 'waiting') continue;
      if (phase.kind === 'waiting' && !online) continue;
      const due = phase.kind === 'queued' ? phase.notBefore : phase.retryAtMs;
      if (due > at) {
        nextWake = Math.min(nextWake ?? Number.POSITIVE_INFINITY, due);
        continue;
      }
      if (active >= maxActive) break;
      const runtime = runtimes.get(job.id);
      if (runtime === undefined) continue;
      active++;
      void run(job.id, runtime);
    }
    if (nextWake !== undefined) wakeTimer = setTimeout(pump, Math.max(0, nextWake - at));
  };

  const cancel = (id: string): void => {
    const before = state.get(id);
    if (before === undefined) return;
    dispatch({ type: 'cancel-requested', id });
    const after = state.get(id);
    if (after === undefined || after === before) return;
    const runtime = runtimes.get(id);
    runtime?.hooks.onCancel?.(runtime.link);
    if (after.phase.kind === 'cancelling') {
      if (after.phase.importSent === true) runtime?.cancelledImport?.keep();
      if (runtime !== undefined && after.phase.importSent !== true && runtime.importsPage)
        runtime.controller.abort();
      return;
    }
    runtime?.controller.abort();
    if (runtime?.sentImport !== undefined) settleCancelledImport(runtime, runtime.sentImport);
    discardAfterCancel(after);
    finish(id, { kind: 'cancelled' });
    pump();
  };

  const pageHidden = (): void => {
    const ending: { uploadId: string; id: string }[] = [];
    for (const job of state.values()) {
      if (!isPendingUploadPhase(job.phase)) continue;
      const upload = createdUploadOf(job.phase);
      if (upload !== undefined) ending.push({ uploadId: upload.uploadId, id: job.id });
    }
    dispatch({ type: 'page-hidden' });
    for (const { uploadId, id } of ending) {
      const runtime = runtimes.get(id);
      runtime?.controller.abort();
      endPerTarget(runtime, uploadId, { keepalive: true });
      finish(id, { kind: 'ended' });
    }
  };

  return {
    enqueue(file, target, hooks = {}) {
      const id = newId();
      const { promise: settled, resolve } = Promise.withResolvers<CloudUploadResult>();
      runtimes.set(id, {
        file,
        target,
        hooks,
        controller: new AbortController(),
        importsPage: importsMarkdown() && importsAsPage(file, target.name),
        idempotencyKey: newIdempotencyKey(),
        attempt: 'first',
        resolve,
      });
      const folder = folderOf(target);
      dispatch({
        type: 'enqueued',
        id,
        name: target.name ?? file.name,
        ...(folder === undefined ? {} : { folder }),
        at: now(),
      });
      const refusal = refusedBeforeCreate(file.size, limits());
      if (refusal !== undefined) {
        dispatch({ type: 'refused-before-create', id, failure: refusal });
        const job = state.get(id);
        if (job !== undefined) finish(id, resultOf(job) ?? { kind: 'cancelled' });
      } else {
        pump();
      }
      return { id, settled, cancel: () => cancel(id) };
    },
    cancel,
    pageHidden,
    stopAll() {
      const pending = [...state.values()]
        .filter((job) => isPendingUploadPhase(job.phase))
        .map((job) => job.id);
      pageHidden();
      for (const id of pending) cancel(id);
      return pending.length;
    },
    hasPending() {
      for (const job of state.values()) if (isPendingUploadPhase(job.phase)) return true;
      return false;
    },
    jobs: () => state,
    jobForPath(path) {
      let found: CloudUploadJob | undefined;
      for (const job of state.values()) {
        if (landedPathOf(job.phase) === path) found = job;
      }
      return found;
    },
    listingApplied(request) {
      dispatch({ type: 'listing-applied', request });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const cloudUploadClient = uploadClientTo(rendererUploadDestination);

interface BrainBoundQueue {
  readonly queue: CloudUploadQueue;
  readonly leave: () => void;
}

function brainBoundQueue(): BrainBoundQueue {
  let bound: UploadDestination | undefined;
  let left = false;
  const destination = (): UploadDestination => {
    if (bound !== undefined) return bound;
    if (left) throw new Error('The brain these uploads belonged to is no longer open.');
    bound = rendererUploadDestination();
    return bound;
  };
  const client = uploadClientTo(destination);
  const browser = browserConnectivity();
  return {
    queue: createCloudUploadQueue({
      client,
      limits: getUploadLimits,
      cancelledImports: browserCancelledImportJournal,
      importsMarkdown: () => brainCapabilities().cloudAssetUploads,
      connectivity: {
        isOnline: () => !brainCapabilities().cloudAssetUploads || browser.isOnline(),
        onOnline: browser.onOnline,
      },
    }),
    leave: () => {
      left = true;
    },
  };
}

let sharedQueue: BrainBoundQueue | undefined;

export function cloudUploadQueue(): CloudUploadQueue {
  sharedQueue ??= brainBoundQueue();
  return sharedQueue.queue;
}

export function __resetCloudUploadQueueForTests(queue?: CloudUploadQueue): void {
  sharedQueue = queue === undefined ? undefined : { queue, leave: () => undefined };
}

export function hasPendingCloudUploads(): boolean {
  return sharedQueue?.queue.hasPending() === true;
}

export function currentCloudUploadOwnedPaths(): ReadonlySet<string> {
  return sharedQueue === undefined
    ? NO_WAITING_PATHS
    : cloudUploadOwnedPaths(sharedQueue.queue.jobs());
}

export function noteDocumentListingApplied(request: number): void {
  sharedQueue?.queue.listingApplied(request);
}

export function stopCloudUploads(): void {
  sharedQueue?.queue.stopAll();
}

let uploadsStoppedOnLeave = false;
const uploadsStoppedListeners = new Set<() => void>();

function setUploadsStoppedOnLeave(next: boolean): void {
  if (uploadsStoppedOnLeave === next) return;
  uploadsStoppedOnLeave = next;
  for (const listener of uploadsStoppedListeners) listener();
}

function subscribeUploadsStopped(listener: () => void): () => void {
  uploadsStoppedListeners.add(listener);
  return () => uploadsStoppedListeners.delete(listener);
}

export function useUploadsStoppedOnLeave(): boolean {
  return useSyncExternalStore(
    subscribeUploadsStopped,
    () => uploadsStoppedOnLeave,
    () => false,
  );
}

export function dismissUploadsStoppedOnLeave(): void {
  setUploadsStoppedOnLeave(false);
}

export function noteUploadsStoppedOnLeave(): void {
  setUploadsStoppedOnLeave(true);
}

registerBrainScopeReset(() => {
  const leaving = sharedQueue;
  sharedQueue = undefined;
  if (leaving === undefined) return;
  const stopped = leaving.queue.stopAll();
  leaving.leave();
  if (stopped > 0) setUploadsStoppedOnLeave(true);
});

export function installCloudUploadUnloadHandlers(
  queue: () => CloudUploadQueue | undefined = () => sharedQueue?.queue,
): () => void {
  const handleBeforeUnload = (event: BeforeUnloadEvent) => {
    if (queue()?.hasPending() !== true) return;
    event.preventDefault();
  };
  const handlePageHide = (event: PageTransitionEvent) => {
    if (event.persisted) return;
    queue()?.pageHidden();
  };
  window.addEventListener('beforeunload', handleBeforeUnload);
  window.addEventListener('pagehide', handlePageHide);
  return () => {
    window.removeEventListener('beforeunload', handleBeforeUnload);
    window.removeEventListener('pagehide', handlePageHide);
  };
}

const NO_WAITING_PATHS: ReadonlySet<string> = new Set();

function memoizedPaths(
  derive: (jobs: CloudUploadJobs) => ReadonlySet<string>,
): (jobs: CloudUploadJobs) => ReadonlySet<string> {
  let memo: { jobs: CloudUploadJobs; paths: ReadonlySet<string> } | undefined;
  return (jobs) => {
    if (memo?.jobs === jobs) return memo.paths;
    const computed = derive(jobs);
    const paths = computed.size === 0 ? NO_WAITING_PATHS : computed;
    memo = { jobs, paths };
    return paths;
  };
}

const waitingPathsSnapshot = memoizedPaths(cloudUploadWaitingPaths);
const retryingPathsSnapshot = memoizedPaths(cloudUploadRetryingPaths);

function useQueuePaths(snapshot: (jobs: CloudUploadJobs) => ReadonlySet<string>) {
  const queue = cloudUploadQueue();
  return useSyncExternalStore(
    queue.subscribe,
    () => snapshot(queue.jobs()),
    () => NO_WAITING_PATHS,
  );
}

export function useCloudUploadWaitingPaths(): ReadonlySet<string> {
  return useQueuePaths(waitingPathsSnapshot);
}

export function useCloudUploadRetryingPaths(): ReadonlySet<string> {
  return useQueuePaths(retryingPathsSnapshot);
}

export function useCloudUploadJobForPath(path: string | null): CloudUploadJob | undefined {
  const queue = cloudUploadQueue();
  return useSyncExternalStore(
    queue.subscribe,
    () => (path === null ? undefined : queue.jobForPath(path)),
    () => undefined,
  );
}

export function useCloudUploadJob(id: string | null): CloudUploadJob | undefined {
  const queue = cloudUploadQueue();
  return useSyncExternalStore(
    queue.subscribe,
    () => (id === null ? undefined : queue.jobs().get(id)),
    () => undefined,
  );
}
