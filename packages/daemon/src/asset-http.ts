import {
  ASSET_DELIVERY_BYTES,
  ASSET_DELIVERY_HEADER,
  assetHrefAt,
  CLOUD_UPLOAD_MAX_ASSET_BYTES,
  type ProblemType,
  RemoveAssetLinksSuccessSchema,
  RewriteAssetLinksSuccessSchema,
  retryAfterMs,
} from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import type { FetchLike } from '@inkeep/openknowledge-core/cloud-auth';
import {
  CLOUD_AUTH_ERROR,
  CLOUD_REQUEST_HEADER,
  CLOUD_RESPONSE_HEADER,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  AssetLinkRemovalProgressSchema,
  AssetLinkRewriteProgressSchema,
  classifyPublicApiError,
  FILE_LIST_MAX_LIMIT,
  publicApiBrainAddress,
} from '@inkeep/openknowledge-core/public-api';
import {
  type ServedDigest,
  servedDigester,
  servedDigestMatches,
} from '@inkeep/openknowledge-core/server';
import {
  brainServerUploadLimits,
  brainUploadsUrl,
  cloudUploadHoldSeconds,
  createUploadClient,
  listedUploadState,
  normalizeUploadLimits,
  parseUploadEtag,
  type UploadCallFailure,
  type UploadCallResult,
  type UploadCreateRequest,
  type UploadDigest,
  type UploadDiscardCause,
  UploadDiscardCauseSchema,
  type UploadEndReason,
  UploadEndReasonSchema,
  type UploadLimits,
  type UploadNaming,
  type UploadProblem,
  type UploadProblemType,
} from '@inkeep/openknowledge-core/uploads';
import { REQUEST_ID_HEADER } from '@inkeep/openknowledge-server/public-api-boundary';
import { z } from 'zod';
import {
  type AssetId,
  type AssetRecord,
  type CloudEtag,
  type DaemonUploadChannel,
  type ListedUpload,
  parseAssetId,
  parseCloudEtag,
  parseSha256Hex,
  type RelPath,
  type Sha256Hex,
  type UploadEndMode,
  type UploadServerPlan,
  wholeFileEtag,
} from './asset-model.ts';
import { failureErrnoCode, isUnreachableFailure } from './failure-classes.ts';
import { AdmissionCheck } from './folder-sync/admission-check.ts';
import { httpTimeoutSignal } from './http-timeout.ts';
import type { DaemonLogger } from './logger.ts';
import { type DaemonPublicApi, daemonPublicApi } from './public-api.ts';
import { traceHeaders } from './telemetry.ts';
import { withRequestAdmission } from './transport.ts';

const TRANSFER_GRACE_SECONDS = 12;
const THROTTLE_DEFAULT_MS = 30_000;
const THROTTLE_FLOOR_MS = 1_000;
const THROTTLE_CEILING_MS = 15 * 60_000;

const RESERVED_PATH_PROBLEM = 'urn:openknowledge:error:reserved-doc-name' satisfies ProblemType;
const ASSET_NOT_FOUND_PROBLEM = 'urn:openknowledge:error:asset-not-found' satisfies ProblemType;

type Transient = {
  readonly kind: 'transient';
  readonly unreachable?: true;
  readonly retryAfterMs?: number;
};

type Throttled = { readonly kind: 'throttled'; readonly retryAfterMs: number };

type Unserved = { readonly kind: 'unserved' };

export type AssetBodyReceiver = (body: AsyncIterable<Uint8Array>) => Promise<void>;

type NotUploader = { readonly kind: 'not-uploader' };

type PrincipalMismatch = { readonly kind: 'principal-mismatch' };

type UploadAccessRefusal = NotUploader | PrincipalMismatch | { readonly kind: 'lost-access' };

export interface UploadCallOptions {
  readonly assertAdmitted?: () => void;
  readonly signal?: AbortSignal;
  readonly expectedPrincipal?: string;
}

export type AssetFetchOutcome =
  | {
      readonly kind: 'received';
      readonly sha256: Sha256Hex;
      readonly byteLength: number;
      readonly etag: CloudEtag;
    }
  | { readonly kind: 'newer'; readonly etag: CloudEtag }
  | { readonly kind: 'damaged'; readonly sha256: Sha256Hex }
  | { readonly kind: 'gone' }
  | { readonly kind: 'redirect-refused' }
  | Throttled
  | Transient;

export type UploadEnding = 'unknown' | UploadEndReason;

export type UploadEnded =
  | {
      readonly kind: 'ended';
      readonly reason: Exclude<UploadEnding, 'discarded'>;
      readonly discardCause?: never;
    }
  | {
      readonly kind: 'ended';
      readonly reason: 'discarded';
      readonly discardCause?: UploadDiscardCause;
    };

type UploadTarget =
  | { readonly kind: 'mint'; readonly folder: string }
  | { readonly kind: 'replace'; readonly assetId: AssetId; readonly ifMatch: CloudEtag };

export interface UploadCreateInput {
  readonly name: string;
  readonly size: number;
  readonly contentType: string;
  readonly executable?: boolean | undefined;
  readonly naming?: UploadNaming;
  readonly sha256: Sha256Hex;
  readonly idempotencyKey: string;
  readonly target: UploadTarget;
  readonly localPath?: string;
}

export type UploadCreateOutcome =
  | {
      readonly kind: 'created';
      readonly plan: UploadServerPlan;
      readonly path: RelPath;
      readonly maxConcurrentParts: number;
    }
  | {
      readonly kind: 'deduped';
      readonly assetId: AssetId;
      readonly path: RelPath;
      readonly etag: CloudEtag;
    }
  | {
      readonly kind: 'published';
      readonly uploadId: string;
      readonly assetId: AssetId;
      readonly path: RelPath;
      readonly etag: CloudEtag;
    }
  | { readonly kind: 'name-refused' }
  | { readonly kind: 'reserved-path' }
  | { readonly kind: 'name-taken' }
  | { readonly kind: 'name-clash'; readonly clashesWith: RelPath }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'storage-full' }
  | { readonly kind: 'over-quota'; readonly limitBytes: number | null }
  | { readonly kind: 'storage-limit' }
  | { readonly kind: 'stale'; readonly currentEtag: CloudEtag }
  | { readonly kind: 'record-gone' }
  | { readonly kind: 'key-reused' }
  | UploadAccessRefusal
  | Throttled
  | Transient
  | Unserved;

export type UploadPartOutcome =
  | { readonly kind: 'received' }
  | UploadEnded
  | { readonly kind: 'complete' }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'rejected' }
  | UploadAccessRefusal
  | Throttled
  | Transient
  | Unserved;

export type UploadStatusOutcome =
  | { readonly kind: 'open'; readonly received: readonly number[] }
  | { readonly kind: 'complete' }
  | UploadEnded
  | UploadAccessRefusal
  | Throttled
  | Transient
  | Unserved;

export type UploadCompleteOutcome =
  | {
      readonly kind: 'completed';
      readonly assetId: AssetId;
      readonly path: RelPath;
      readonly etag: CloudEtag;
      readonly digest: UploadDigest;
    }
  | { readonly kind: 'missing'; readonly parts: readonly number[] }
  | UploadEnded
  | { readonly kind: 'stale'; readonly currentEtag: CloudEtag }
  | { readonly kind: 'content-mismatch' }
  | UploadAccessRefusal
  | Throttled
  | Transient
  | Unserved;

export type UploadEndOutcome =
  | { readonly kind: 'ended' }
  | { readonly kind: 'complete' }
  | UploadAccessRefusal
  | Throttled
  | Transient
  | Unserved;

type PathRefusalReason = 'invalid-path' | 'reserved-path';

export type AssetRenameOutcome =
  | { readonly kind: 'renamed' }
  | { readonly kind: 'source-gone' }
  | { readonly kind: 'name-taken' }
  | { readonly kind: 'case-only'; readonly cloudPath: RelPath }
  | { readonly kind: 'stale' }
  | { readonly kind: 'name-clash'; readonly clashesWith: RelPath }
  | { readonly kind: 'refused'; readonly reason: PathRefusalReason | 'too-many-references' }
  | Transient;

type AssetLinkRefusal = { readonly kind: 'refused' };

type LinkEditSkipped = { readonly docName: string; readonly reason: string };
const AdvertisedLimitsSchema = z.object({
  uploadLimits: z
    .object({
      maxSize: z.number(),
      singlePartMaxSize: z.number(),
      basePartSize: z.number(),
      maxConcurrentParts: z.number(),
    })
    .nullable(),
});

const DocumentPageSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      kind: z.string(),
      path: z.string(),
      documentType: z.string().optional(),
    }),
  ),
  nextCursor: z.string().nullable(),
});

export type PageNamesOutcome =
  | {
      readonly kind: 'listed';
      readonly names: ReadonlyMap<string, string>;
      readonly complete: boolean;
    }
  | Transient;

export type AssetLinkRewriteOutcome =
  | {
      readonly kind: 'answered';
      readonly rewritten: readonly string[];
      readonly skipped: readonly LinkEditSkipped[];
    }
  | {
      readonly kind: 'interrupted';
      readonly rewritten: readonly string[];
      readonly refusedDocs?: readonly string[];
      readonly retryAfterMs?: number;
    }
  | AssetLinkRefusal
  | Transient;

export type AssetLinkRemoveOutcome =
  | {
      readonly kind: 'answered';
      readonly removed: readonly string[];
      readonly skipped: readonly LinkEditSkipped[];
    }
  | {
      readonly kind: 'interrupted';
      readonly removed: readonly string[];
      readonly refusedDocs?: readonly string[];
      readonly retryAfterMs?: number;
    }
  | AssetLinkRefusal
  | Transient;

export type AssetDeleteOutcome =
  | { readonly kind: 'deleted' }
  | { readonly kind: 'already-gone' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'refused'; readonly reason: PathRefusalReason }
  | Transient;

export type AdvertisedUploadLimits =
  | { readonly kind: 'advertised'; readonly limits: UploadLimits }
  | { readonly kind: 'none' }
  | { readonly kind: 'unavailable' };

export interface AssetHttp {
  fetchRecord(
    record: AssetRecord,
    receive: AssetBodyReceiver,
    signal?: AbortSignal,
  ): Promise<AssetFetchOutcome>;
  createUpload(input: UploadCreateInput, options?: UploadCallOptions): Promise<UploadCreateOutcome>;
  sendPart(
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array<ArrayBuffer>,
    sha256: Sha256Hex,
    options?: UploadCallOptions,
  ): Promise<UploadPartOutcome>;
  uploadStatus(uploadId: string, options?: UploadCallOptions): Promise<UploadStatusOutcome>;
  completeUpload(uploadId: string, options?: UploadCallOptions): Promise<UploadCompleteOutcome>;
  endUpload(
    uploadId: string,
    mode: UploadEndMode,
    options?: UploadCallOptions,
  ): Promise<UploadEndOutcome>;
  renamePath(
    fromPath: RelPath,
    toPath: RelPath,
    signal?: AbortSignal,
    expected?: AssetRecord,
    assertAdmitted?: () => void,
  ): Promise<AssetRenameOutcome>;
  deletePath(
    path: RelPath,
    signal?: AbortSignal,
    expected?: AssetRecord,
    assertAdmitted?: () => void,
  ): Promise<AssetDeleteOutcome>;
  rewriteAssetLinks(
    fromPath: RelPath,
    toPath: RelPath,
    docNames: readonly string[],
    signal?: AbortSignal,
  ): Promise<AssetLinkRewriteOutcome>;
  removeAssetLinks(
    paths: readonly RelPath[],
    docNames: readonly string[],
    signal?: AbortSignal,
  ): Promise<AssetLinkRemoveOutcome>;
  pageNames(pageIds: ReadonlySet<string>, signal?: AbortSignal): Promise<PageNamesOutcome>;
  uploadLimits(signal?: AbortSignal): Promise<AdvertisedUploadLimits>;
}

export type UploadGroupMemberOutcome = UploadCreateOutcome | { readonly kind: 'not-attempted' };

export interface UploadGroupMember {
  readonly input: UploadCreateInput;
  readonly options: UploadCallOptions;
  resolve(outcome: UploadGroupMemberOutcome | PromiseLike<UploadGroupMemberOutcome>): void;
  reject(error: unknown): void;
}

export type PublishUploadGroup = (members: readonly UploadGroupMember[]) => Promise<void>;

export interface AssetHttpOptions {
  readonly channel: DaemonUploadChannel;
  readonly transferTimeoutMs?: (byteLength: number) => number;
}

type AssetHttpOp =
  | 'fetch'
  | 'create'
  | 'part'
  | 'status'
  | 'complete'
  | 'end'
  | 'rename'
  | 'delete'
  | 'rewrite'
  | 'remove-links'
  | 'page-names'
  | 'server';

const TRANSIENT: Transient = { kind: 'transient' };
const UNREACHABLE: Transient = { kind: 'transient', unreachable: true };
const NOT_UPLOADER: NotUploader = { kind: 'not-uploader' };
const PRINCIPAL_MISMATCH: PrincipalMismatch = { kind: 'principal-mismatch' };

export function transferTimeoutMs(byteLength: number): number {
  return (cloudUploadHoldSeconds(byteLength) + TRANSFER_GRACE_SECONDS) * 1000;
}

export function parseRetryAfter(header: string | null, nowMs: number): number {
  const delayMs = retryAfterMs(header, nowMs);
  return clampRetryAfter(delayMs);
}

function clampRetryAfter(delayMs: number | null | undefined): number {
  return Math.min(THROTTLE_CEILING_MS, Math.max(THROTTLE_FLOOR_MS, delayMs ?? THROTTLE_DEFAULT_MS));
}

function parseRelPath(raw: unknown): RelPath | null {
  if (typeof raw !== 'string' || raw.includes('\0')) return null;
  const segments = raw.split('/');
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..')
    ? (raw as RelPath)
    : null;
}

export function parseAssetListingRow(row: unknown): AssetRecord | null {
  if (typeof row !== 'object' || row === null) return null;
  const { kind, path, id, sha256, size, status, etag, executable, assetClass } = row as Record<
    string,
    unknown
  >;
  if (kind !== 'asset' || typeof id !== 'string' || status !== 'complete') return null;
  const relPath = parseRelPath(path);
  const assetId = parseAssetId(id);
  if (relPath === null || assetId === null) return null;
  let digest: Sha256Hex | null = null;
  if (sha256 !== null) {
    digest = typeof sha256 === 'string' ? parseSha256Hex(sha256) : null;
    if (digest === null) return null;
  }
  const listedEtag = typeof etag === 'string' ? parseCloudEtag(etag) : null;
  return {
    assetId,
    path: relPath,
    sha256: digest,
    ...(Number.isSafeInteger(size) && (size as number) >= 0 ? { byteLength: size as number } : {}),
    ...(listedEtag === null ? {} : { etag: listedEtag }),
    ...(typeof executable === 'boolean' ? { executable } : {}),
    ...(typeof assetClass === 'string' ? { assetClass } : {}),
  };
}

export function parseListedUpload(row: unknown): ListedUpload | null {
  if (typeof row !== 'object' || row === null) return null;
  const { kind, path, status } = row as Record<string, unknown>;
  if (kind !== 'asset' || typeof status !== 'string' || status === '' || status === 'complete')
    return null;
  const relPath = parseRelPath(path);
  return relPath === null ? null : { path: relPath, state: listedUploadState(status) };
}

const MARKDOWN_SUFFIX = /\.mdx?$/i;

export function listedDocumentName(path: unknown, documentType: unknown): string | null {
  if (typeof path !== 'string' || path === '') return null;
  if (documentType !== 'markdown') return path;
  if (!MARKDOWN_SUFFIX.test(path)) return null;
  return path.replace(MARKDOWN_SUFFIX, '');
}

async function classifyServedDigest(
  digest: ServedDigest,
  record: AssetRecord,
  served: CloudEtag | null,
  named: UploadDigest | undefined,
): Promise<AssetFetchOutcome> {
  const sha256 = digest.sha256 as Sha256Hex;
  const { byteLength } = digest;
  if (record.sha256 !== null && sha256 === record.sha256) {
    return { kind: 'received', sha256, byteLength, etag: record.etag ?? wholeFileEtag(sha256) };
  }
  if (served === null || named === undefined || !(await servedDigestMatches(digest, named))) {
    return { kind: 'damaged', sha256 };
  }
  return record.sha256 === null
    ? { kind: 'received', sha256, byteLength, etag: served }
    : { kind: 'newer', etag: served };
}

export type ServedBodyResult =
  | { readonly kind: 'classified'; readonly outcome: AssetFetchOutcome }
  | { readonly kind: 'interrupted'; readonly error: unknown };

export async function receiveServedBody(
  body: AsyncIterable<Uint8Array>,
  record: AssetRecord,
  served: CloudEtag | null,
  receive: AssetBodyReceiver,
): Promise<ServedBodyResult> {
  const named = served === null ? undefined : parseUploadEtag(served);
  const digester = servedDigester(named?.kind === 'sha256_parts' ? named.partSize : null);
  const source: { failed: boolean; error?: unknown } = { failed: false };
  async function* digested(): AsyncGenerator<Uint8Array> {
    try {
      for await (const chunk of body) {
        digester.update(chunk);
        yield chunk;
      }
    } catch (error) {
      source.failed = true;
      source.error = error;
      throw error;
    }
  }
  try {
    await receive(digested());
  } catch (err) {
    if (source.failed) return { kind: 'interrupted', error: source.error };
    throw err;
  }
  return {
    kind: 'classified',
    outcome: await classifyServedDigest(digester.finish(), record, served, named),
  };
}

class AssetReceiverFailure {
  readonly error: unknown;

  constructor(error: unknown) {
    this.error = error;
  }
}

async function* emptyBody(): AsyncGenerator<Uint8Array> {}

function contentLength(response: Response): number | null {
  const raw = response.headers.get('content-length');
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const length = Number(raw);
  return Number.isSafeInteger(length) ? length : null;
}

function transferDeadline(ms: number): {
  readonly signal: AbortSignal;
  restart(ms: number): void;
  clear(): void;
} {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const arm = (delayMs: number) => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(
      () => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')),
      delayMs,
    );
    timer.unref();
  };
  arm(ms);
  return {
    signal: controller.signal,
    restart: arm,
    clear() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}

function createNameRefusal(problem: {
  readonly nameReason?: string;
  readonly clashesWith?: string;
}): UploadCreateOutcome {
  if (problem.nameReason === 'name_taken') return { kind: 'name-taken' };
  if (problem.nameReason === 'reserved_path') return { kind: 'reserved-path' };
  const clashesWith =
    problem.nameReason === 'case_clash' && problem.clashesWith !== undefined
      ? parseRelPath(problem.clashesWith)
      : null;
  return clashesWith === null ? { kind: 'name-refused' } : { kind: 'name-clash', clashesWith };
}

async function renameCollision(response: Response): Promise<AssetRenameOutcome> {
  const body: unknown = await response.json().catch(() => null);
  if (typeof body !== 'object' || body === null) return { kind: 'name-taken' };
  const { reason, clashesWith } = body as Record<string, unknown>;
  const clash =
    reason === 'case-clash' && typeof clashesWith === 'string' ? parseRelPath(clashesWith) : null;
  return clash === null ? { kind: 'name-taken' } : { kind: 'name-clash', clashesWith: clash };
}

interface RefusalAnswer {
  readonly problem: string | null;
  readonly code: string | null;
}

interface UnexpectedAnswer {
  readonly problem?: string | null;
  readonly code?: string | null;
  readonly requestId?: string | null;
}

async function refusalAnswer(response: Response): Promise<RefusalAnswer> {
  const body: unknown = await response.json().catch(() => null);
  if (typeof body !== 'object' || body === null) return { problem: null, code: null };
  const { type, code } = body as Record<string, unknown>;
  return {
    problem: typeof type === 'string' ? type : null,
    code: typeof code === 'string' ? code : null,
  };
}

async function problemType(response: Response): Promise<string | null> {
  return (await refusalAnswer(response)).problem;
}

const LinkEditStopSchema = z.object({
  failedDoc: z.string().optional(),
  retryable: z.boolean().optional(),
});

function permanentlyRefusedDoc(code: string | undefined, data: unknown): string | undefined {
  const stop = LinkEditStopSchema.safeParse(data).data;
  if (stop?.failedDoc === undefined) return undefined;
  const retryable = stop.retryable ?? code === 'SERVICE_UNAVAILABLE';
  return retryable ? undefined : stop.failedDoc;
}

function isRedirectResponse(response: Response): boolean {
  return response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400);
}

function ending(reason: string | undefined): UploadEnding {
  const parsed = UploadEndReasonSchema.safeParse(reason);
  return parsed.success ? parsed.data : 'unknown';
}

function endedBy(problem: {
  readonly reason?: UploadProblem['reason'];
  readonly discardCause?: string;
}): UploadEnded {
  const reason = ending(problem.reason);
  if (reason !== 'discarded') return { kind: 'ended', reason };
  const known = UploadDiscardCauseSchema.safeParse(problem.discardCause);
  return known.success
    ? { kind: 'ended', reason, discardCause: known.data }
    : { kind: 'ended', reason };
}

type ProblemFailure = Extract<UploadCallFailure, { kind: 'problem' }>;

function problemOf(failure: UploadCallFailure): ProblemFailure | null {
  return failure.kind === 'problem' ? failure : null;
}

function throttled(failure: ProblemFailure): Throttled {
  return { kind: 'throttled', retryAfterMs: clampRetryAfter(failure.retryAfterMs) };
}

const UPLOAD_FAILURE_HANDLING = {
  'urn:openknowledge:error:membership-unavailable': 'retry-auth',
  'urn:openknowledge:error:brain-action-credential': 'retry-auth',
  'urn:openknowledge:error:brain-action-permission': 'lost-access',
  'urn:openknowledge:error:brain-action-superseded': 'backoff',
  'urn:openknowledge:error:brain-action-stale': 'backoff',
  'urn:openknowledge:error:invalid-request': 'operation',
  'urn:openknowledge:error:content-mismatch': 'operation',
  'urn:openknowledge:error:part-size-mismatch': 'operation',
  'urn:openknowledge:error:forbidden': 'not-uploader',
  'urn:openknowledge:error:upload-not-found': 'operation',
  'urn:openknowledge:error:upload-state-conflict': 'operation',
  'urn:openknowledge:error:idempotency-key-reused': 'operation',
  'urn:openknowledge:error:concurrent-operation': 'backoff',
  'urn:openknowledge:error:asset-uploading': 'backoff',
  'urn:openknowledge:error:asset-not-ready': 'operation',
  'urn:openknowledge:error:asset-not-found': 'operation',
  'urn:openknowledge:error:asset-name-refused': 'operation',
  'urn:openknowledge:error:name-collision': 'operation',
  'urn:openknowledge:error:asset-precondition-failed': 'operation',
  'urn:openknowledge:error:precondition-required': 'operation',
  'urn:openknowledge:error:file-too-large': 'operation',
  'urn:openknowledge:error:unsupported-asset-type': 'operation',
  'urn:openknowledge:error:rate-limited': 'backoff',
  'urn:openknowledge:error:brain-busy': 'backoff',
  'urn:openknowledge:error:sync-not-active': 'operation',
  'urn:openknowledge:error:api-timeout': 'operation',
  'urn:openknowledge:error:storage-full': 'operation',
  'urn:openknowledge:error:storage-quota-exceeded': 'operation',
  'urn:openknowledge:error:storage-limit-reached': 'operation',
  'urn:openknowledge:error:storage-error': 'operation',
  'urn:openknowledge:error:internal': 'operation',
  'urn:openknowledge:error:brain-open-failed': 'operation',
} satisfies Record<
  UploadProblemType,
  'retry-auth' | 'lost-access' | 'not-uploader' | 'backoff' | 'operation'
>;

function currentEtagOf(failure: ProblemFailure): CloudEtag | null {
  return parseCloudEtag(failure.etag ?? failure.problem.etag ?? null);
}

export function createAssetHttp(
  brainUrl: string,
  fetchImpl: FetchLike,
  log: DaemonLogger,
  options: AssetHttpOptions,
): AssetHttp {
  const base = brainUrl.endsWith('/') ? brainUrl.slice(0, -1) : brainUrl;
  const timeoutFor = options.transferTimeoutMs ?? transferTimeoutMs;
  const { channel } = options;
  const retryAfterBySignal = new WeakMap<AbortSignal, string | null>();
  const authErrorBySignal = new WeakMap<AbortSignal, string | null>();
  const uploadFetch: FetchLike = async (input, init) => {
    const response = await fetchImpl(input, init);
    const signal = init?.signal;
    if (signal !== undefined && signal !== null) {
      if (response.status === 429)
        retryAfterBySignal.set(signal, response.headers.get('retry-after'));
      if (response.status === 409)
        authErrorBySignal.set(signal, response.headers.get(CLOUD_RESPONSE_HEADER.authError));
    }
    return response;
  };
  const brainId = publicApiBrainAddress(base).projectId;
  const uploadsUrl = brainUploadsUrl(base, brainId);
  const clientFor = (expectedPrincipal: string | undefined, assertAdmitted?: () => void) =>
    createUploadClient({
      connection: { connectionType: 'folder_sync' },
      uploadsUrl: () => uploadsUrl,
      fetch:
        assertAdmitted === undefined
          ? uploadFetch
          : withRequestAdmission(uploadFetch, assertAdmitted),
      headers: () =>
        traceHeaders(
          expectedPrincipal === undefined
            ? {}
            : { [CLOUD_REQUEST_HEADER.expectedPrincipalId]: expectedPrincipal },
        ),
    });

  function uploadAccessRefusal(
    failure: UploadCallFailure,
    signal: AbortSignal,
  ): UploadAccessRefusal | Transient | null {
    if (failure.kind === 'problem') {
      switch (UPLOAD_FAILURE_HANDLING[failure.problem.type]) {
        case 'retry-auth':
          return TRANSIENT;
        case 'lost-access':
          return { kind: 'lost-access' };
        case 'not-uploader':
          return NOT_UPLOADER;
        default:
          return null;
      }
    }
    return failure.kind === 'unexpected' &&
      failure.status === 409 &&
      authErrorBySignal.get(signal) === CLOUD_AUTH_ERROR.principalMismatch
      ? PRINCIPAL_MISMATCH
      : null;
  }

  function bounded(callerSignal: AbortSignal | undefined, timeout: AbortSignal): AbortSignal {
    return callerSignal === undefined ? timeout : AbortSignal.any([callerSignal, timeout]);
  }

  function transientFailure(op: AssetHttpOp, err: unknown): Transient {
    log.warn(
      {
        event: 'asset.http.transient',
        op,
        error: err instanceof Error ? err.name : 'unknown',
        code: failureErrnoCode(err),
      },
      'Asset request failed before the cloud answered',
    );
    return isUnreachableFailure(err) ? UNREACHABLE : TRANSIENT;
  }

  function admittedUpload<T>(
    principal: string | undefined,
    assertAdmitted: (() => void) | undefined,
    send: (client: ReturnType<typeof createUploadClient>) => Promise<T>,
  ): Promise<T> {
    if (assertAdmitted === undefined) return send(clientFor(principal));
    const admission = new AdmissionCheck(assertAdmitted);
    return admission.preserve(() => send(clientFor(principal, admission.assert)));
  }

  function unexpected(op: AssetHttpOp, status: number, answer: UnexpectedAnswer = {}): Transient {
    log.warn(
      { ...answer, event: 'asset.http.unexpected-status', op, status },
      'Asset request refused',
    );
    return TRANSIENT;
  }

  function unserved(op: AssetHttpOp): Unserved {
    log.warn(
      { event: 'asset.http.uploads-unserved', op },
      'The cloud does not serve the /v1 uploads family',
    );
    return { kind: 'unserved' };
  }

  async function call<T, R>(
    op: Exclude<
      AssetHttpOp,
      'fetch' | 'rename' | 'delete' | 'rewrite' | 'remove-links' | 'page-names' | 'server'
    >,
    callerSignal: AbortSignal | undefined,
    timeout: AbortSignal,
    send: (signal: AbortSignal) => Promise<UploadCallResult<T>>,
    onValue: (value: T) => R,
    onFailure: (failure: UploadCallFailure) => R | null,
  ): Promise<R | UploadAccessRefusal | Throttled | Transient | Unserved> {
    const signal = bounded(callerSignal, timeout);
    const result = await send(signal);
    if (callerSignal?.aborted) throw callerSignal.reason;
    if (result.ok) return onValue(result.value);
    if (result.kind === 'network') {
      return transientFailure(op, result.error);
    }
    if (result.kind === 'unserved') return unserved(op);
    const refusal = uploadAccessRefusal(result, signal);
    if (refusal !== null) {
      log.warn(
        {
          event: 'asset.http.access-refused',
          op,
          refusal: refusal.kind,
          status: result.status,
          ...(result.kind === 'problem' ? { type: result.problem.type } : {}),
        },
        'The cloud refused upload access',
      );
      return refusal;
    }
    const mapped = onFailure(result);
    if (mapped !== null) return mapped;
    const problem = problemOf(result);
    if (problem !== null && UPLOAD_FAILURE_HANDLING[problem.problem.type] === 'backoff') {
      log.info(
        { event: 'asset.http.backoff', op, status: problem.status, type: problem.problem.type },
        'The cloud asked to retry later',
      );
      return throttled(problem);
    }
    if (result.status === 429) {
      return {
        kind: 'throttled',
        retryAfterMs: parseRetryAfter(retryAfterBySignal.get(signal) ?? null, Date.now()),
      };
    }
    return unexpected(op, result.status, problem === null ? {} : { problem: problem.problem.type });
  }

  async function editLinks<T>(
    op: 'rewrite' | 'remove-links',
    callerSignal: AbortSignal | undefined,
    send: (api: DaemonPublicApi, signal: AbortSignal) => Promise<unknown>,
    answered: (answer: unknown) => T | Transient,
    interrupted: (data: unknown, refusedDoc: string | undefined) => T | null,
  ): Promise<T | AssetLinkRefusal | Transient> {
    let retryAfter: string | null = null;
    const api = daemonPublicApi(base, {
      fetch: async (input, init) => {
        const response = await fetchImpl(input, init);
        retryAfter = response.headers.get('retry-after');
        return response;
      },
    });
    let answer: unknown;
    try {
      answer = await send(api, bounded(callerSignal, httpTimeoutSignal()));
    } catch (err) {
      if (callerSignal?.aborted) throw callerSignal.reason;
      const failure = classifyPublicApiError(err);
      log.warn(
        {
          event: 'asset.http.link-edit-failed',
          op,
          source: failure.source,
          kind: failure.kind,
          code: failure.code ?? null,
          status: failure.status ?? null,
          requestId: api.requestId,
        },
        'Asset link request failed',
      );
      if (failure.source === 'transport')
        return isUnreachableFailure(err) ? { kind: 'transient', unreachable: true } : TRANSIENT;
      const delay =
        retryAfter === null ? {} : { retryAfterMs: parseRetryAfter(retryAfter, Date.now()) };
      const refusedDoc = failure.defined
        ? permanentlyRefusedDoc(failure.code, failure.data)
        : undefined;
      if (
        failure.source === 'api' &&
        failure.defined &&
        failure.code === 'BAD_REQUEST' &&
        refusedDoc === undefined
      )
        return { kind: 'refused' };
      const edited = failure.defined ? interrupted(failure.data, refusedDoc) : null;
      if (edited !== null) return { ...edited, ...delay };
      return { ...TRANSIENT, ...delay };
    }
    return answered(answer);
  }

  async function listPageNames(
    pageIds: ReadonlySet<string>,
    callerSignal: AbortSignal | undefined,
  ): Promise<PageNamesOutcome> {
    const api = daemonPublicApi(base, { fetch: fetchImpl });
    const names = new Map<string, string>();
    try {
      let cursor: string | null = null;
      do {
        const answer = await api.client.brains.files.list(
          {
            params: { brainId: api.projectId },
            query: {
              recursive: true,
              kind: ['document'],
              limit: FILE_LIST_MAX_LIMIT,
              ...(cursor === null ? {} : { cursor }),
            },
          },
          { signal: bounded(callerSignal, httpTimeoutSignal()) },
        );
        const parsed = DocumentPageSchema.safeParse(answer.status === 200 ? answer.body : null);
        if (!parsed.success)
          return malformed('page-names', 'The cloud answered a file listing with an unknown body');
        for (const item of parsed.data.items) {
          if (item.kind !== 'document' || !pageIds.has(item.id)) continue;
          const docName = listedDocumentName(item.path, item.documentType);
          if (docName === null)
            return malformed('page-names', 'The cloud listed a document with an unknown name');
          names.set(item.id, docName);
        }
        if (names.size === pageIds.size) return { kind: 'listed', names, complete: true };
        cursor = parsed.data.nextCursor;
      } while (cursor !== null);
    } catch (err) {
      if (callerSignal?.aborted) throw callerSignal.reason;
      const failure = classifyPublicApiError(err);
      log.warn(
        {
          event: 'asset.http.page-names-failed',
          source: failure.source,
          kind: failure.kind,
          code: failure.code ?? null,
          status: failure.status ?? null,
          requestId: api.requestId,
        },
        'Listing the project pages failed',
      );
      return failure.source === 'transport' && isUnreachableFailure(err) ? UNREACHABLE : TRANSIENT;
    }
    return { kind: 'listed', names, complete: true };
  }

  async function exchange<T>(
    op: 'fetch' | 'rename' | 'delete',
    request: { readonly url: string; readonly init: RequestInit; readonly timeout: AbortSignal },
    callerSignal: AbortSignal | undefined,
    read: (response: Response) => T | Promise<T>,
    assertAdmitted?: () => void,
  ): Promise<T | Transient> {
    const admission = assertAdmitted === undefined ? null : new AdmissionCheck(assertAdmitted);
    let response: Response | undefined;
    try {
      const send =
        admission === null ? fetchImpl : withRequestAdmission(fetchImpl, admission.assert);
      response = await send(request.url, {
        ...request.init,
        signal: bounded(callerSignal, request.timeout),
      });
      return await read(response);
    } catch (err) {
      admission?.throwIfFailed();
      if (err instanceof AssetReceiverFailure) throw err.error;
      if (callerSignal?.aborted) throw callerSignal.reason;
      return transientFailure(op, err);
    } finally {
      if (response !== undefined && !response.bodyUsed)
        await response.body?.cancel().catch(() => {});
    }
  }

  function postJson(route: 'rename-path' | 'delete-path', body: unknown) {
    return {
      url: `${base}/api/${route}`,
      init: {
        method: 'POST',
        headers: traceHeaders({
          'content-type': 'application/json',
          [CONNECTION_TYPE_HEADER]: 'folder_sync',
        }),
        body: JSON.stringify(body),
      },
      timeout: httpTimeoutSignal(),
    };
  }

  async function pathRefusal(response: Response): Promise<PathRefusalReason> {
    return (await problemType(response)) === RESERVED_PATH_PROBLEM
      ? 'reserved-path'
      : 'invalid-path';
  }

  return {
    async fetchRecord(record, receive, signal) {
      const deadline = transferDeadline(
        timeoutFor(record.byteLength ?? CLOUD_UPLOAD_MAX_ASSET_BYTES),
      );
      try {
        return await exchange(
          'fetch',
          {
            url: assetHrefAt({ base, brainId }, record.path),
            init: {
              headers: traceHeaders({ [ASSET_DELIVERY_HEADER]: ASSET_DELIVERY_BYTES }),
              redirect: 'manual',
            },
            timeout: deadline.signal,
          },
          signal,
          async (response): Promise<AssetFetchOutcome> => {
            if (isRedirectResponse(response)) {
              log.error(
                { event: 'asset.http.redirect-refused', op: 'fetch', status: response.status },
                'The cloud answered an asset fetch with a redirect, which the delivery-header contract forbids',
              );
              return { kind: 'redirect-refused' };
            }
            if (response.status === 404) {
              const answer = await refusalAnswer(response);
              signal?.throwIfAborted();
              return answer.problem === ASSET_NOT_FOUND_PROBLEM
                ? { kind: 'gone' }
                : unexpected('fetch', response.status, {
                    ...answer,
                    requestId: response.headers.get(REQUEST_ID_HEADER),
                  });
            }
            const retryAfter = response.headers.get('retry-after');
            if (response.status === 429 || (response.status === 503 && retryAfter !== null)) {
              const retryAfterMs = parseRetryAfter(retryAfter, Date.now());
              log.info(
                { event: 'asset.http.backoff', op: 'fetch', status: response.status, retryAfterMs },
                'The cloud asked to retry later',
              );
              return { kind: 'throttled', retryAfterMs };
            }
            if (response.status !== 200) return unexpected('fetch', response.status);
            const announced = record.byteLength === undefined ? contentLength(response) : null;
            if (announced !== null) deadline.restart(timeoutFor(announced));
            let served: ServedBodyResult;
            try {
              served = await receiveServedBody(
                response.body ?? emptyBody(),
                record,
                parseCloudEtag(response.headers.get('etag')),
                receive,
              );
            } catch (err) {
              throw new AssetReceiverFailure(err);
            }
            if (served.kind === 'interrupted') throw served.error;
            return served.outcome;
          },
        );
      } finally {
        deadline.clear();
      }
    },

    createUpload(input, options = {}) {
      const { target } = input;
      const described = { size: input.size, contentType: input.contentType };
      const request: UploadCreateRequest =
        target.kind === 'mint'
          ? {
              ...described,
              target: {
                kind: 'new',
                name: input.name,
                folder: target.folder,
                ...(input.naming === undefined ? {} : { naming: input.naming }),
              },
              sha256: input.sha256,
            }
          : {
              ...described,
              target: { kind: 'replace', assetId: target.assetId, ifMatch: target.ifMatch },
            };
      return call(
        'create',
        options.signal,
        httpTimeoutSignal(),
        (bounded) =>
          admittedUpload(options.expectedPrincipal, options.assertAdmitted, (client) =>
            client.create(request, {
              idempotencyKey: input.idempotencyKey,
              channel,
              signal: bounded,
            }),
          ),
        (answer): UploadCreateOutcome => {
          if (answer.kind === 'existing_document')
            return malformed('create', 'The cloud answered a document to an upload of a file');
          if (answer.kind === 'existing_asset') {
            const assetId = parseAssetId(answer.asset.id);
            const path = parseRelPath(answer.asset.path);
            const etag = parseCloudEtag(answer.asset.etag);
            if (assetId === null || path === null || etag === null)
              return malformed('create', 'The cloud deduped an upload without an id, path or etag');
            return { kind: 'deduped', assetId, path, etag };
          }
          const path = parseRelPath(answer.path);
          if (path === null)
            return malformed('create', 'The cloud created an upload without a usable path');
          return {
            kind: 'created',
            plan: {
              uploadId: answer.id,
              mode: answer.mode,
              partSize: answer.partSize,
              partCount: answer.partCount,
            },
            path,
            maxConcurrentParts: answer.maxConcurrentParts,
          };
        },
        (failure): UploadCreateOutcome | null => {
          const problem = problemOf(failure);
          if (problem === null) {
            return failure.kind === 'unexpected' && failure.status === 507
              ? { kind: 'storage-full' }
              : null;
          }
          switch (problem.problem.type) {
            case 'urn:openknowledge:error:asset-name-refused':
              return createNameRefusal(problem.problem);
            case 'urn:openknowledge:error:name-collision':
            case 'urn:openknowledge:error:invalid-request':
              return { kind: 'name-refused' };
            case 'urn:openknowledge:error:file-too-large':
              return { kind: 'too-large' };
            case 'urn:openknowledge:error:unsupported-asset-type':
              return { kind: 'unsupported' };
            case 'urn:openknowledge:error:storage-full':
              return { kind: 'storage-full' };
            case 'urn:openknowledge:error:storage-quota-exceeded':
              return { kind: 'over-quota', limitBytes: problem.problem.limitBytes ?? null };
            case 'urn:openknowledge:error:storage-limit-reached':
              return { kind: 'storage-limit' };
            case 'urn:openknowledge:error:asset-not-found':
              return { kind: 'record-gone' };
            case 'urn:openknowledge:error:idempotency-key-reused':
              return { kind: 'key-reused' };
            case 'urn:openknowledge:error:asset-precondition-failed': {
              const currentEtag = currentEtagOf(problem);
              return currentEtag === null ? null : { kind: 'stale', currentEtag };
            }
            case 'urn:openknowledge:error:precondition-required':
              log.error(
                { event: 'asset.http.precondition-required', op: 'create' },
                'The cloud refused an asset replace for a missing If-Match, which the daemon always sends',
              );
              return TRANSIENT;
            default:
              return null;
          }
        },
      );
    },

    sendPart(uploadId, partNumber, bytes, sha256, options = {}) {
      return call(
        'part',
        options.signal,
        AbortSignal.timeout(timeoutFor(bytes.byteLength)),
        (bounded) =>
          admittedUpload(options.expectedPrincipal, options.assertAdmitted, (client) =>
            client.putPart(uploadId, partNumber, bytes, {
              sha256,
              signal: bounded,
            }),
          ),
        (): UploadPartOutcome => ({ kind: 'received' }),
        (failure): UploadPartOutcome | null => {
          const problem = problemOf(failure);
          if (problem === null) return null;
          switch (problem.problem.type) {
            case 'urn:openknowledge:error:upload-not-found':
              return endedBy(problem.problem);
            case 'urn:openknowledge:error:upload-state-conflict':
              return problem.problem.state === 'complete'
                ? { kind: 'complete' }
                : endedBy(problem.problem);
            case 'urn:openknowledge:error:unsupported-asset-type':
              return { kind: 'unsupported' };
            case 'urn:openknowledge:error:part-size-mismatch':
            case 'urn:openknowledge:error:invalid-request':
              return { kind: 'rejected' };
            case 'urn:openknowledge:error:content-mismatch':
              return TRANSIENT;
            default:
              return null;
          }
        },
      );
    },

    uploadStatus(uploadId, options = {}) {
      return call(
        'status',
        options.signal,
        httpTimeoutSignal(),
        (bounded) => clientFor(options.expectedPrincipal).get(uploadId, { signal: bounded }),
        (upload): UploadStatusOutcome => {
          switch (upload.status) {
            case 'uploading':
              return { kind: 'open', received: upload.partsReceived };
            case 'complete':
              return { kind: 'complete' };
            default:
              return { kind: 'ended', reason: ending(upload.reason ?? undefined) };
          }
        },
        (failure): UploadStatusOutcome | null => {
          const problem = problemOf(failure);
          return problem?.problem.type === 'urn:openknowledge:error:upload-not-found'
            ? endedBy(problem.problem)
            : null;
        },
      );
    },

    completeUpload(uploadId, options = {}) {
      return call(
        'complete',
        options.signal,
        httpTimeoutSignal(),
        (bounded) =>
          admittedUpload(options.expectedPrincipal, options.assertAdmitted, (client) =>
            client.complete(uploadId, {
              signal: bounded,
            }),
          ),
        ({ result }): UploadCompleteOutcome => {
          if (result.kind !== 'asset')
            return malformed('complete', 'The cloud completed a file upload as a document');
          if (result.asset === null) return { kind: 'ended', reason: 'discarded' };
          const assetId = parseAssetId(result.asset.id);
          const path = parseRelPath(result.asset.path);
          const etag = parseCloudEtag(result.storedEtag);
          if (assetId === null || path === null || etag === null)
            return malformed(
              'complete',
              'The cloud completed an upload without an id, path or etag',
            );
          return {
            kind: 'completed',
            assetId,
            path,
            etag,
            digest: result.digest,
          };
        },
        (failure): UploadCompleteOutcome | null => {
          const problem = problemOf(failure);
          if (problem === null) return null;
          switch (problem.problem.type) {
            case 'urn:openknowledge:error:upload-state-conflict': {
              const missing = problem.problem.missingParts;
              return missing !== undefined && missing.length > 0
                ? { kind: 'missing', parts: missing }
                : endedBy(problem.problem);
            }
            case 'urn:openknowledge:error:upload-not-found':
              return endedBy(problem.problem);
            case 'urn:openknowledge:error:content-mismatch':
              return { kind: 'content-mismatch' };
            case 'urn:openknowledge:error:asset-precondition-failed': {
              const currentEtag = currentEtagOf(problem);
              return currentEtag === null ? null : { kind: 'stale', currentEtag };
            }
            default:
              return null;
          }
        },
      );
    },

    endUpload(uploadId, mode, options = {}) {
      return call(
        'end',
        options.signal,
        httpTimeoutSignal(),
        (bounded) =>
          mode === 'discard'
            ? clientFor(options.expectedPrincipal).delete(uploadId, { signal: bounded })
            : clientFor(options.expectedPrincipal).end(uploadId, { signal: bounded }),
        (): UploadEndOutcome => ({ kind: 'ended' }),
        (failure): UploadEndOutcome | null => {
          const problem = problemOf(failure);
          if (problem === null) return null;
          switch (problem.problem.type) {
            case 'urn:openknowledge:error:upload-not-found':
              return { kind: 'ended' };
            case 'urn:openknowledge:error:upload-state-conflict':
              return { kind: 'complete' };
            default:
              return null;
          }
        },
      );
    },

    renamePath(fromPath, toPath, signal, _expected, assertAdmitted) {
      return exchange(
        'rename',
        postJson('rename-path', { kind: 'asset', fromPath, toPath }),
        signal,
        async (response): Promise<AssetRenameOutcome> => {
          switch (response.status) {
            case 200:
              return { kind: 'renamed' };
            case 404:
              return { kind: 'source-gone' };
            case 409:
              return renameCollision(response);
            case 422:
              return { kind: 'refused', reason: 'too-many-references' };
            case 400:
              return { kind: 'refused', reason: await pathRefusal(response) };
            default:
              return unexpected('rename', response.status);
          }
        },
        assertAdmitted,
      );
    },

    rewriteAssetLinks(fromPath, toPath, docNames, signal) {
      return editLinks(
        'rewrite',
        signal,
        ({ client, projectId: brainId }, callSignal) =>
          client.brains.assetLinks.rewrite(
            { brainId, fromPath, toPath, docNames: [...docNames] },
            { signal: callSignal },
          ),
        (answer): AssetLinkRewriteOutcome => {
          const parsed = RewriteAssetLinksSuccessSchema.safeParse(answer);
          if (!parsed.success)
            return malformed('rewrite', 'The cloud answered a link rewrite with an unknown body');
          return {
            kind: 'answered',
            rewritten: parsed.data.rewrittenDocs.map(({ docName }) => docName),
            skipped: parsed.data.skippedDocs,
          };
        },
        (data, refused) => {
          const rewritten =
            AssetLinkRewriteProgressSchema.safeParse(data).data?.rewrittenDocs ?? [];
          return rewritten.length > 0 || refused !== undefined
            ? {
                kind: 'interrupted',
                rewritten: rewritten.map(({ docName }) => docName),
                ...(refused === undefined ? {} : { refusedDocs: [refused] }),
              }
            : null;
        },
      );
    },

    removeAssetLinks(paths, docNames, signal) {
      return editLinks(
        'remove-links',
        signal,
        ({ client, projectId: brainId }, callSignal) =>
          client.brains.assetLinks.remove(
            { brainId, paths: [...paths], docNames: [...docNames] },
            { signal: callSignal },
          ),
        (answer): AssetLinkRemoveOutcome => {
          const parsed = RemoveAssetLinksSuccessSchema.safeParse(answer);
          if (!parsed.success)
            return malformed(
              'remove-links',
              'The cloud answered a link removal with an unknown body',
            );
          return {
            kind: 'answered',
            removed: parsed.data.removedDocs.map(({ docName }) => docName),
            skipped: parsed.data.skippedDocs,
          };
        },
        (data, refused) => {
          const removed = AssetLinkRemovalProgressSchema.safeParse(data).data?.removedDocs ?? [];
          return removed.length > 0 || refused !== undefined
            ? {
                kind: 'interrupted',
                removed: removed.map(({ docName }) => docName),
                ...(refused === undefined ? {} : { refusedDocs: [refused] }),
              }
            : null;
        },
      );
    },

    pageNames(pageIds, signal) {
      return listPageNames(pageIds, signal);
    },

    deletePath(path, signal, _expected, assertAdmitted) {
      return exchange(
        'delete',
        postJson('delete-path', { kind: 'asset', path }),
        signal,
        async (response): Promise<AssetDeleteOutcome> => {
          switch (response.status) {
            case 200:
              return { kind: 'deleted' };
            case 404:
              return { kind: 'already-gone' };
            case 400:
              return { kind: 'refused', reason: await pathRefusal(response) };
            default:
              return unexpected('delete', response.status);
          }
        },
        assertAdmitted,
      );
    },

    async uploadLimits(callerSignal) {
      const api = daemonPublicApi(base, { fetch: fetchImpl });
      let answer: unknown;
      try {
        answer = await api.client.brains.server.get(
          { brainId: api.projectId },
          { signal: bounded(callerSignal, httpTimeoutSignal()) },
        );
      } catch (err) {
        if (callerSignal?.aborted) throw callerSignal.reason;
        const failure = classifyPublicApiError(err);
        log.warn(
          {
            event: 'asset.http.upload-limits-failed',
            source: failure.source,
            kind: failure.kind,
            code: failure.code ?? null,
            status: failure.status ?? null,
            requestId: api.requestId,
          },
          'Reading the upload limits failed',
        );
        return { kind: 'unavailable' };
      }
      const advertised = AdvertisedLimitsSchema.safeParse(answer);
      if (!advertised.success) {
        malformed('server', 'The cloud answered its upload limits with an unknown body');
        return { kind: 'unavailable' };
      }
      const { uploadLimits } = advertised.data;
      if (uploadLimits === null) return { kind: 'none' };
      const limits = normalizeUploadLimits(brainServerUploadLimits(uploadLimits));
      if (limits === null) {
        malformed('server', 'The cloud advertised upload limits the daemon cannot use');
        return { kind: 'unavailable' };
      }
      return { kind: 'advertised', limits };
    },
  };

  function malformed(op: AssetHttpOp, message: string): Transient {
    log.error({ event: 'asset.http.malformed-success', op }, message);
    return TRANSIENT;
  }
}
