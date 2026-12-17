import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  CLOUD_FOLDER_STUCK_REASONS,
  type CloudFolderAssetHoldReason,
  type CloudFolderNotSyncedReason,
  RESIDENT_LIMIT_DETAIL,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  FOLDER_SYNC_LIMITS,
  type FolderSyncOperationRefusalReason,
  type FolderSyncReceipt,
} from '@inkeep/openknowledge-core/public-api';
import { isSafetyRefusal } from './binding-safety/safety-model.ts';
import {
  DocumentOpenFailedError,
  DocumentOpenTooLargeError,
  LiveDocumentTooLargeError,
  LiveResidentLimitError,
  ResidentLimitError,
} from './doc-connection.ts';
import {
  CloudDocumentTooLargeError,
  PageNotUtf8Error,
  PageTooLargeError,
} from './document-size.ts';
import { isErrno } from './errno.ts';
import type { ConflictShape, StuckOwner, StuckReason } from './events.ts';
import {
  ReadEscapeError,
  SymlinkCycleError,
  WRITE_TARGET_REFUSED,
  WriteEscapeError,
} from './folder-escape.ts';
import type { FolderSyncFailure } from './folder-sync/api.ts';
import type { StopCause } from './folder-sync/executor.ts';
import { PublicationFileError } from './publication.ts';
import {
  CollaborationUnavailableError,
  DaemonAuthenticationError,
  HeldRequestReleasedError,
} from './transport.ts';

export const RESIDENT_LIMIT = COLLABORATION_REJECTION.residentLimit;

export const DISK_FULL = 'disk-full';

export const THROTTLE_CEILING_MS = 15 * 60_000;

export type FailureSite =
  | 'batch-op'
  | 'server-change'
  | 'recover-bind'
  | 'recover-missing-doc'
  | 'ensure-binding-missing-doc'
  | 'initial-scan'
  | 'enumerate'
  | 'watcher'
  | 'reconcile-list'
  | 'reconcile-doc'
  | 'materialize'
  | 'merge'
  | 'repair'
  | 'command'
  | 'retry'
  | 'inventory';

export const FAILURE_SITES: readonly FailureSite[] = [
  'batch-op',
  'server-change',
  'recover-bind',
  'recover-missing-doc',
  'ensure-binding-missing-doc',
  'initial-scan',
  'enumerate',
  'watcher',
  'reconcile-list',
  'reconcile-doc',
  'materialize',
  'merge',
  'repair',
  'command',
  'retry',
  'inventory',
];

export const STUCK_REASONS: readonly StuckReason[] = CLOUD_FOLDER_STUCK_REASONS;

export const DEFAULT_OWNER: Readonly<Record<StuckReason, StuckOwner>> = {
  conflict: 'user',
  'cloud-conflict-markers': 'user',
  'cloud-open-too-large': 'user',
  'cloud-open-failed': 'user',
  'page-too-large': 'user',
  'page-not-utf8': 'user',
  'cloud-edit-too-large': 'user',
  'cloud-edit-capacity': 'system',
  'project-storage-full': 'user',
  'page-storage-limit': 'user',
  'path-refused': 'user',
  permission: 'user',
  'too-large': 'user',
  'cloud-rejected': 'system',
  unreachable: 'system',
  internal: 'system',
  'unsupported-file': 'user',
  'name-refused': 'user',
  'reserved-path': 'user',
  'cloud-copy-damaged': 'user',
  'cloud-redirected': 'user',
  'empty-file': 'user',
  'local-copy-damaged': 'user',
  'cloud-removed-by-member': 'user',
  'cloud-folder-deleted': 'user',
  'not-uploader': 'user',
  'lost-access': 'user',
  'changes-too-often': 'user',
  symlink: 'user',
  'special-file': 'user',
  'inbound-floor': 'user',
  'secret-floor': 'user',
  'name-clash': 'user',
  'name-unsupported-here': 'user',
};

export interface FailureContext {
  readonly docName: string | null;
  readonly relPath: string | null;
}

export type FailureInjector = (site: FailureSite, context: FailureContext) => Error | null;

export class DocConflictError extends Error {
  readonly shape: ConflictShape;

  constructor(message: string, shape: ConflictShape = 'both-modified') {
    super(message);
    this.name = 'DocConflictError';
    this.shape = shape;
  }
}

export class CloudConflictMarkersError extends Error {
  constructor(message = 'The cloud copy still contains conflict markers.') {
    super(message);
    this.name = 'CloudConflictMarkersError';
  }
}

export class FolderSyncSnapshotBusyError extends Error {
  constructor(path: string) {
    super(
      `'${path}' could not be read settled in the cloud, because it is still settling or because two pages or folders on its path have names there that differ only in Unicode form; folder sync tries again shortly, but the second case clears only once one of the two is renamed or deleted in the cloud`,
    );
    this.name = 'FolderSyncSnapshotBusyError';
  }
}

export class TextSiblingSettlingError extends Error {
  readonly textPath: string;
  readonly cloudDigest: string;

  constructor(pagePath: string, textPath: string, cloudDigest: string) {
    super(`'${pagePath}' waits for '${textPath}' to finish syncing before it is created`);
    this.textPath = textPath;
    this.cloudDigest = cloudDigest;
    this.name = 'TextSiblingSettlingError';
  }
}

export class FolderSyncNotReadyError extends Error {
  readonly reason: string;
  readonly beforeSend: boolean;

  constructor(reason: string, options: { readonly beforeSend?: boolean } = {}) {
    super(`folder sync cannot change cloud content yet (${reason}); it retries on its own`);
    this.name = 'FolderSyncNotReadyError';
    this.reason = reason;
    this.beforeSend = options.beforeSend ?? false;
  }
}

export class FolderSyncOutcomeUnknownError extends Error {
  readonly beforeSend: boolean;
  readonly stop: StopCause | undefined;

  constructor(options: { readonly beforeSend?: boolean; readonly stop?: StopCause } = {}) {
    super(
      'the cloud did not answer whether a change was applied; folder sync is checking before it continues',
    );
    this.name = 'FolderSyncOutcomeUnknownError';
    this.beforeSend = options.beforeSend ?? false;
    this.stop = options.stop;
  }
}

export class FolderSyncOperationFailedError extends Error {
  readonly stop: StopCause | FolderSyncFailure;
  readonly beforeSend: boolean;

  constructor(
    message: string,
    stop: StopCause | FolderSyncFailure,
    options: { readonly beforeSend?: boolean } = {},
  ) {
    super(message);
    this.name = 'FolderSyncOperationFailedError';
    this.stop = stop;
    this.beforeSend = options.beforeSend ?? false;
  }
}

export class FolderSyncUnknownRefusalError extends FolderSyncOperationFailedError {
  readonly operationId: string;
  readonly reason: string;
  readonly receipts: readonly FolderSyncReceipt[];

  constructor(operationId: string, reason: string, receipts: readonly FolderSyncReceipt[]) {
    super(
      `the cloud refused a folder sync operation for a reason this version does not know (${reason}); folder sync stays paused until an update`,
      { kind: 'client-outdated', operationId },
    );
    this.name = 'FolderSyncUnknownRefusalError';
    this.operationId = operationId;
    this.reason = reason;
    this.receipts = receipts;
  }
}

export class FolderSyncCreateRefusedError extends Error {
  readonly reason: FolderSyncOperationRefusalReason;

  constructor(path: string, reason: FolderSyncOperationRefusalReason) {
    super(`the cloud refused to create '${path}' (${reason})`);
    this.name = 'FolderSyncCreateRefusedError';
    this.reason = reason;
  }
}

export class PageNameNotComposedError extends Error {
  constructor(relPath: string, decomposed: string) {
    super(
      `'${relPath}' stays on this computer because '${decomposed}' has decomposed accents (a letter followed by a separate accent mark), which the cloud won't accept in a new name. Rename '${decomposed}' with composed accents to sync it`,
    );
    this.name = 'PageNameNotComposedError';
  }
}

export class PagePathRefusedError extends Error {
  constructor(relPath: string) {
    super(
      `'${relPath}' stays on this computer because the cloud won't accept its path for a page: a page path holds no backslash and at most ${FOLDER_SYNC_LIMITS.pathLength} characters. Rename it or a folder it's in to sync it`,
    );
    this.name = 'PagePathRefusedError';
  }
}

export class PageInReservedPathError extends Error {
  constructor(relPath: string) {
    super(
      `'${relPath}' stays on this computer because the cloud reserves its path for the app. Move it to another folder or rename it to sync it`,
    );
    this.name = 'PageInReservedPathError';
  }
}

export class DocumentAdmissionRefused extends Error {
  constructor() {
    super('Document path is excluded from folder sync');
    this.name = 'DocumentAdmissionRefused';
  }
}

export class AssetHoldError extends Error {
  readonly reason: CloudFolderAssetHoldReason;

  constructor(reason: CloudFolderAssetHoldReason, message: string) {
    super(message);
    this.name = 'AssetHoldError';
    this.reason = reason;
  }
}

export class CloudNameClashError extends Error {
  readonly clashesWith: string;

  constructor(relPath: string, clashesWith: string) {
    super(`'${relPath}' differs from the cloud's '${clashesWith}' only by letter case or accents`);
    this.name = 'CloudNameClashError';
    this.clashesWith = clashesWith;
  }
}

const NAME_CLASH_DETAIL = /differs from the cloud's '(.+)' only by letter case or accents/;

export function clashTargetOf(detail: string | null): string | null {
  return detail === null ? null : (NAME_CLASH_DETAIL.exec(detail)?.[1] ?? null);
}

class NotSyncedError extends Error {
  readonly reason: CloudFolderNotSyncedReason;

  constructor(reason: CloudFolderNotSyncedReason, message: string) {
    super(message);
    this.name = 'NotSyncedError';
    this.reason = reason;
  }
}

export class AssetAdmissionRefused extends Error {
  constructor() {
    super('The attachment is excluded from folder sync. Its local bytes are kept.');
    this.name = 'AssetAdmissionRefused';
  }
}

export interface FailureClassification {
  readonly reason: StuckReason;
  readonly owner: StuckOwner;
  readonly detail: string;
  readonly retryAfterMs?: number;
  readonly clashesWith?: string;
  readonly limitBytes?: number;
}

export interface FolderWideFailure {
  readonly message: string;
  readonly keepsDocName: boolean;
}

const MISSING_CLOUD_DOC_SITES: ReadonlySet<FailureSite> = new Set<FailureSite>([
  'recover-missing-doc',
  'ensure-binding-missing-doc',
]);

const CLIENT_REJECTION = /failed:\s*4\d{2}\b/;

const SERVER_REJECTION = /(?:failed|response):\s*5\d{2}\b/;

const SYNC_TIMEOUT = /^Timed out after \d+ms syncing/;

const UNREACHABLE_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const UNSENT_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
]);

const CAUSE_DEPTH = 5;

function causeChain(err: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < CAUSE_DEPTH; depth++) {
    if (current === null || typeof current !== 'object') break;
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

export function failureErrnoCode(err: unknown): string | null {
  for (const link of causeChain(err)) {
    const code = (link as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

export function requestNeverSent(err: unknown): boolean {
  if (causeChain(err).some((link) => link instanceof HeldRequestReleasedError)) return true;
  const code = failureErrnoCode(err);
  return code !== null && UNSENT_CODES.has(code);
}

const failedBeforeCreate = new WeakSet<object>();

export function beforeCreateSent(err: unknown): unknown {
  if (typeof err === 'object' && err !== null) failedBeforeCreate.add(err);
  return err;
}

export function creationNotCommitted(err: unknown): boolean {
  return (
    (typeof err === 'object' && err !== null && failedBeforeCreate.has(err)) ||
    err instanceof FolderSyncSnapshotBusyError ||
    err instanceof TextSiblingSettlingError ||
    err instanceof FolderSyncCreateRefusedError ||
    err instanceof FolderSyncUnknownRefusalError ||
    err instanceof PageNameNotComposedError ||
    err instanceof PagePathRefusedError ||
    err instanceof PageInReservedPathError ||
    ((err instanceof FolderSyncNotReadyError ||
      err instanceof FolderSyncOutcomeUnknownError ||
      err instanceof FolderSyncOperationFailedError) &&
      err.beforeSend) ||
    err instanceof DaemonAuthenticationError ||
    isSafetyRefusal(err) ||
    requestNeverSent(err)
  );
}

export function failureDetail(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const messages: string[] = [err.message];
  for (const link of causeChain(err).slice(1)) {
    if (link instanceof Error && link.message !== '') messages.push(link.message);
  }
  return messages.join(': ');
}

function hasErrno(err: unknown, code: string): boolean {
  return causeChain(err).some((link) => isErrno(link, code));
}

function isUnreachable(err: unknown, detail: string): boolean {
  if (err instanceof CollaborationUnavailableError) return true;
  const code = failureErrnoCode(err);
  if (code !== null && UNREACHABLE_CODES.has(code)) return true;
  for (const link of causeChain(err)) {
    if (link instanceof HeldRequestReleasedError) return true;
    const name = (link as { name?: unknown }).name;
    if (name === 'AbortError' || name === 'TimeoutError') return true;
  }
  if (detail.includes('fetch failed')) return true;
  if (detail.includes('socket hang up')) return true;
  if (detail.includes('The operation was aborted')) return true;
  if (SYNC_TIMEOUT.test(detail)) return true;
  return SERVER_REJECTION.test(detail);
}

export function isUnreachableFailure(err: unknown): boolean {
  return isUnreachable(err, failureDetail(err));
}

export function isAuthFailure(err: unknown): boolean {
  return err instanceof DaemonAuthenticationError;
}

export function folderWideFailure(err: unknown): FolderWideFailure | null {
  if (hasErrno(err, 'ENOSPC') || hasErrno(err, 'SQLITE_FULL')) {
    return { message: DISK_FULL, keepsDocName: false };
  }
  return null;
}

function isPathRefusal(err: unknown): boolean {
  return (
    err instanceof WriteEscapeError ||
    err instanceof ReadEscapeError ||
    err instanceof SymlinkCycleError ||
    err instanceof DocumentAdmissionRefused ||
    err instanceof AssetAdmissionRefused ||
    (err instanceof PublicationFileError && err.kind === 'not-regular-file')
  );
}

export function classifyFailure(err: unknown, site: FailureSite): FailureClassification {
  const detail = failureDetail(err);
  if (err instanceof DocConflictError) return { reason: 'conflict', owner: 'user', detail };
  if (err instanceof CloudConflictMarkersError) {
    return { reason: 'cloud-conflict-markers', owner: 'user', detail };
  }
  if (err instanceof AssetHoldError) return { reason: err.reason, owner: 'user', detail };
  if (err instanceof NotSyncedError) return { reason: err.reason, owner: 'user', detail };
  if (err instanceof CloudNameClashError) {
    return { reason: 'name-clash', owner: 'user', detail, clashesWith: err.clashesWith };
  }
  if (err instanceof LiveDocumentTooLargeError)
    return { reason: 'cloud-edit-too-large', owner: 'user', detail };
  if (err instanceof LiveResidentLimitError)
    return { reason: 'cloud-edit-capacity', owner: 'system', detail };
  if (err instanceof DocumentOpenTooLargeError) {
    return { reason: 'cloud-open-too-large', owner: 'user', detail };
  }
  if (err instanceof DocumentOpenFailedError) {
    return { reason: 'cloud-open-failed', owner: 'user', detail };
  }
  if (MISSING_CLOUD_DOC_SITES.has(site)) return { reason: 'conflict', owner: 'user', detail };
  if (err instanceof ResidentLimitError) {
    return { reason: 'unreachable', owner: 'system', detail: RESIDENT_LIMIT_DETAIL };
  }
  if (hasErrno(err, 'EACCES') || hasErrno(err, 'EPERM')) {
    return { reason: 'permission', owner: 'user', detail };
  }
  if (err instanceof CloudDocumentTooLargeError) {
    return { reason: 'too-large', owner: 'user', detail, limitBytes: err.maxBytes };
  }
  if (err instanceof PageTooLargeError) {
    return { reason: 'page-too-large', owner: 'user', detail, limitBytes: err.line };
  }
  if (err instanceof PageNotUtf8Error) return { reason: 'page-not-utf8', owner: 'user', detail };
  if (
    err instanceof PageNameNotComposedError ||
    err instanceof PagePathRefusedError ||
    (err instanceof FolderSyncCreateRefusedError && err.reason === 'invalid_name')
  )
    return { reason: 'name-refused', owner: 'user', detail };
  if (err instanceof PageInReservedPathError)
    return { reason: 'reserved-path', owner: 'user', detail };
  if (
    err instanceof FolderSyncOperationFailedError &&
    err.beforeSend &&
    err.stop.kind === 'unavailable'
  )
    return {
      reason: err.stop.cause === null ? 'unreachable' : 'cloud-rejected',
      owner: 'system',
      detail,
      retryAfterMs: Math.min(err.stop.retryAfterMs ?? 0, THROTTLE_CEILING_MS),
    };
  if (err instanceof FolderSyncCreateRefusedError && err.reason === 'batch_sealed')
    return { reason: 'cloud-rejected', owner: 'system', detail };
  if (err instanceof FolderSyncCreateRefusedError && err.reason === 'permission_changed')
    return { reason: 'lost-access', owner: 'user', detail };
  if (err instanceof FolderSyncCreateRefusedError && err.reason === 'storage_full')
    return { reason: 'project-storage-full', owner: 'user', detail };
  if (err instanceof FolderSyncCreateRefusedError && err.reason === 'storage_limit_reached')
    return { reason: 'page-storage-limit', owner: 'user', detail };
  if (err instanceof FolderSyncCreateRefusedError && err.reason === 'document_too_large')
    return {
      reason: 'page-too-large',
      owner: 'user',
      detail,
      limitBytes: DOCUMENT_OPEN_BYTE_LIMIT,
    };
  if (isPathRefusal(err) || detail.includes(WRITE_TARGET_REFUSED)) {
    return { reason: 'path-refused', owner: 'user', detail };
  }
  if (isUnreachable(err, detail)) return { reason: 'unreachable', owner: 'system', detail };
  if (CLIENT_REJECTION.test(detail)) return { reason: 'cloud-rejected', owner: 'system', detail };
  return { reason: 'internal', owner: 'system', detail };
}

export function conflictShapeOf(err: unknown): ConflictShape | null {
  return err instanceof DocConflictError ? err.shape : null;
}

function errnoError(code: string, message: string): Error {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

export const FAILURE_FIXTURES: Readonly<Record<StuckReason, () => Error>> = {
  conflict: () => new DocConflictError('the folder and the cloud both changed this file'),
  'cloud-conflict-markers': () => new CloudConflictMarkersError(),
  'path-refused': () => new WriteEscapeError('outside.md', 'path-traversal'),
  permission: () => errnoError('EACCES', "EACCES: permission denied, open 'locked.md'"),
  'cloud-open-too-large': () => new DocumentOpenTooLargeError('large-page'),
  'cloud-open-failed': () => new DocumentOpenFailedError('unopenable-page'),
  'cloud-edit-too-large': () => new LiveDocumentTooLargeError('large-change'),
  'cloud-edit-capacity': () => new LiveResidentLimitError('capacity-change'),
  'project-storage-full': () => new FolderSyncCreateRefusedError('notes.md', 'storage_full'),
  'page-storage-limit': () => new FolderSyncCreateRefusedError('notes.md', 'storage_limit_reached'),
  'too-large': () => new CloudDocumentTooLargeError(101, 100),
  'page-too-large': () => new PageTooLargeError(101, 100),
  'page-not-utf8': () => new PageNotUtf8Error(),
  'cloud-rejected': () => new Error('rename locked->kept failed: 400 rejected by the project'),
  unreachable: () => new TypeError('fetch failed'),
  internal: () => new Error('an unforeseen daemon failure'),
  'unsupported-file': () =>
    new AssetHoldError('unsupported-file', 'upload tool.exe failed: 415 unsupported kind'),
  'name-refused': () =>
    new AssetHoldError('name-refused', 'upload CON.png failed: 409 name refused'),
  'reserved-path': () =>
    new AssetHoldError('reserved-path', 'upload __file__/x.txt failed: 409 reserved path'),
  'cloud-copy-damaged': () =>
    new AssetHoldError('cloud-copy-damaged', 'fetch photo.png: body digest differs from record'),
  'cloud-redirected': () =>
    new AssetHoldError('cloud-redirected', 'fetch photo.png: the cloud answered with a redirect'),
  'empty-file': () =>
    new AssetHoldError('empty-file', 'report.png was emptied, so its cloud copy is kept'),
  'local-copy-damaged': () =>
    new AssetHoldError(
      'local-copy-damaged',
      'upload photo.png: its bytes differ from the digest recorded when it was added',
    ),
  'cloud-removed-by-member': () =>
    new AssetHoldError(
      'cloud-removed-by-member',
      'upload photo.png ended: a teammate removed its unfinished entry',
    ),
  'cloud-folder-deleted': () =>
    new AssetHoldError(
      'cloud-folder-deleted',
      'upload media/photo.png ended: its folder was deleted in the cloud',
    ),
  'not-uploader': () =>
    new AssetHoldError(
      'not-uploader',
      'upload photo.png: another account started it, so this account cannot continue it',
    ),
  'lost-access': () =>
    new AssetHoldError(
      'lost-access',
      'upload photo.png: the cloud refused to start it because this account can no longer add files to the project',
    ),
  'changes-too-often': () =>
    new AssetHoldError(
      'changes-too-often',
      'app.log changed during each of its last uploads, so it waits until it stops changing',
    ),
  symlink: () => new NotSyncedError('symlink', 'docs/AGENTS.md is a link, so it is not synced'),
  'special-file': () =>
    new NotSyncedError(
      'special-file',
      'app.sock is a socket, not a regular file, so it is not synced',
    ),
  'inbound-floor': () =>
    new NotSyncedError('inbound-floor', 'the cloud file .git/hooks/pre-commit is not written here'),
  'secret-floor': () =>
    new NotSyncedError('secret-floor', '.envrc looks like a credentials file, so it stays here'),
  'name-clash': () =>
    new NotSyncedError('name-clash', 'photo.png differs from Photo.png only by letter case'),
  'name-unsupported-here': () =>
    new NotSyncedError('name-unsupported-here', 'a:b.txt is a name this computer cannot hold'),
};

export const FOLDER_WIDE_FIXTURES: Readonly<Record<string, () => Error>> = {
  [DISK_FULL]: () => errnoError('ENOSPC', "ENOSPC: no space left on device, write 'note.md'"),
};
