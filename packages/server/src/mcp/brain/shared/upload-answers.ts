import { STORAGE_LIMIT_REACHED_MESSAGES } from '@inkeep/openknowledge-core/cloud-constants';
import {
  problemTypeName,
  type ReceivedWarning,
  replyWarnings,
  type WarningCode,
  type Warnings,
} from '@inkeep/openknowledge-core/public-api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import {
  CLOUD_UPLOAD_AGENT_HOLD_MS,
  type InternalNameReason,
  isRetryableUploadProblem,
  type PublishedNameReason,
  type StorageQuotaFigures,
  storageQuotaFigures,
  type UploadCapScope,
  type UploadConcurrencyReason,
  type UploadLifecycleProblemType,
  type UploadPathRefusalReason,
  type UploadRefusal,
  uploadRefusalOfProblem,
  withPublishedNameReason,
} from '@inkeep/openknowledge-core/uploads';
import { formatDecimalByteSize, formatFileSize } from '@inkeep/openknowledge-core/utils/file-size';
import type { BrainOpenRefusal } from '../../../brain-open-refusal.ts';
import { caseClashTitle } from '../../../case-clash-refusal.ts';
import { secretPathRefusalTitle } from '../../../secret-path-refusal.ts';
import { CUT_SHORT, STORAGE_QUOTA_WARNING_CODE } from '../generated/extras/upload.ts';
import type { ToolError } from './schemas.ts';

export type BrainUploadProblemType = UploadLifecycleProblemType;

interface UploadRefusalFields<Type extends BrainUploadProblemType> {
  readonly kind: 'refused';
  readonly type: Type;
  readonly retryAfterSeconds?: number;
  readonly concurrencyReason?: UploadConcurrencyReason;
  readonly missingParts?: readonly number[];
  readonly nameReason?: InternalNameReason;
  readonly clashesWith?: string;
  readonly message?: string;
  readonly field?: string;
  readonly capScope?: UploadCapScope;
  readonly agentHolds?: number;
  readonly limitBytes?: number;
  readonly usedBytes?: number;
  readonly requestedBytes?: number;
}

export type BrainUploadRefusal<Type extends BrainUploadProblemType = BrainUploadProblemType> =
  UploadRefusalFields<Type> &
    (
      | { readonly code?: never; readonly retryable?: boolean }
      | { readonly code: 'brain-open-failed'; readonly retryable: false }
    );

type PublishedUploadRefusal = Omit<BrainUploadRefusal, 'nameReason'> & {
  readonly nameReason?: PublishedNameReason;
};

export function brainOpenUploadRefusal(refusal: BrainOpenRefusal): BrainUploadRefusal {
  const answer = {
    kind: 'refused',
    type: 'urn:openknowledge:error:brain-busy',
    message: `${refusal.data.detail ?? refusal.message} Nothing was saved.`,
  } as const;
  return refusal.opening
    ? { ...answer, retryable: true }
    : { ...answer, code: 'brain-open-failed', retryable: false };
}

export interface BrainUploadProfile {
  readonly largeFileDoor: string;
  readonly unsupportedType: string;
}

const DELETES_FREE_NOTHING =
  'Deleted files keep counting while they are in the trash, so deleting files makes no room at once.';

const QUOTA_SUBJECTS = {
  file: {
    subject: 'The file',
    adds: 'this file is',
    outcome: `, so it was not saved. ${DELETES_FREE_NOTHING}`,
  },
  command: {
    subject: 'The files this command writes',
    adds: 'they add',
    outcome: `. ${DELETES_FREE_NOTHING} Ask the user to free space by deleting files they no longer need and emptying the trash in the app, or run the command again without writing those files.`,
  },
} as const;

export function storageQuotaExceededMessage(
  figures: StorageQuotaFigures | undefined,
  writer: keyof typeof QUOTA_SUBJECTS,
): string {
  const { subject, adds, outcome } = QUOTA_SUBJECTS[writer];
  return figures === undefined
    ? `${subject} would take this brain past its storage limit${outcome}`
    : `${subject} would take this brain past its ${formatDecimalByteSize(figures.limitBytes)} storage limit (${formatDecimalByteSize(figures.usedBytes)} in use, ${adds} ${formatDecimalByteSize(figures.requestedBytes)})${outcome}`;
}

const UPLOAD_TOOL_MESSAGES: Readonly<Record<BrainUploadProblemType, string>> = {
  'urn:openknowledge:error:membership-unavailable':
    'Brain access changed; reconnect before uploading.',
  'urn:openknowledge:error:invalid-request':
    'The upload was refused as malformed. Check `name`, `folder` and `parentDocumentPath`.',
  'urn:openknowledge:error:content-mismatch': `The stored bytes did not match \`size\` or \`sha256\`. ${CUT_SHORT}`,
  'urn:openknowledge:error:part-size-mismatch':
    'The file was split into parts the server did not expect. Nothing was saved; retry the call.',
  'urn:openknowledge:error:forbidden': 'Only the member who started this upload can change it.',
  'urn:openknowledge:error:upload-not-found':
    'The upload ended before it completed. Nothing was saved; retry the call.',
  'urn:openknowledge:error:upload-state-conflict':
    'The upload could not complete in its current state. Nothing was saved; retry the call.',
  'urn:openknowledge:error:idempotency-key-reused':
    'This upload repeated an earlier request with different contents.',
  'urn:openknowledge:error:concurrent-operation': 'The same upload is already running.',
  'urn:openknowledge:error:asset-uploading':
    'A file at that name is still uploading. Use another `name`, or retry after it finishes.',
  'urn:openknowledge:error:asset-not-ready':
    'A file at that name is still uploading or did not finish.',
  'urn:openknowledge:error:asset-not-found': 'The file this upload replaces no longer exists.',
  'urn:openknowledge:error:document-not-found':
    'No document exists at the `parentDocName` path. Name the parent document by its full path. Nothing was saved.',
  'urn:openknowledge:error:asset-name-refused':
    'That file name cannot be used in the destination folder.',
  'urn:openknowledge:error:not-a-folder':
    'A file or pending upload occupies a parent folder path. Choose another folder.',
  'urn:openknowledge:error:reserved-document-name':
    'The document name is reserved. Choose another name.',
  'urn:openknowledge:error:document-already-exists':
    'A document already exists at that path. Choose another name.',
  'urn:openknowledge:error:name-collision':
    'A file or unfinished upload already has the name of a folder this upload would create. Use another `folder`.',
  'urn:openknowledge:error:asset-precondition-failed':
    'The file changed since the version this upload replaces. Upload it again without `replaceAssetId`, or replace it with its current `etag`.',
  'urn:openknowledge:error:precondition-required':
    'Replacing a file needs `ifMatch`, the `storedEtag` the upload that wrote it returned.',
  'urn:openknowledge:error:file-too-large':
    'The file is larger than this brain accepts, whichever way it is sent.',
  'urn:openknowledge:error:unsupported-asset-type':
    'A Markdown, code, config, text or diagram file that fits a document becomes a document, not a stored file, so nothing was saved. Upload it again with `content`, which makes the document.',
  'urn:openknowledge:error:rate-limited': 'Too many uploads are open in this brain.',
  'urn:openknowledge:error:brain-busy':
    'This brain is busy with other requests, so nothing was done.',
  'urn:openknowledge:error:sync-not-active':
    'Folder sync is paused, so nothing was saved. Tell the user what the detail says.',
  'urn:openknowledge:error:request-timeout': 'The file did not arrive in time.',
  'urn:openknowledge:error:api-timeout': 'The server did not answer in time.',
  'urn:openknowledge:error:payload-too-large': 'The request was larger than the server accepts.',
  'urn:openknowledge:error:brain-importing':
    'The move from the desktop app to the cloud is incomplete, so nothing was saved.',
  'urn:openknowledge:error:principal-mismatch':
    'The upload expected a different account than the one signed in, so nothing was saved.',
  'urn:openknowledge:error:upgrade-required':
    'This app is too old to keep syncing this folder. Update it; nothing was saved.',
  'urn:openknowledge:error:folder-sync-binding-not-current':
    'The synced folder is no longer bound to this brain, so nothing was saved.',
  'urn:openknowledge:error:folder-sync-operation-required':
    'This folder sync upload needs its registered operation, so nothing was saved.',
  'urn:openknowledge:error:unknown-brain': 'The brain does not exist or you cannot reach it.',
  'urn:openknowledge:error:api-unavailable':
    'The server is unavailable right now, so nothing was saved.',
  'urn:openknowledge:error:storage-full': 'The brain storage is full.',
  'urn:openknowledge:error:storage-quota-exceeded': storageQuotaExceededMessage(undefined, 'file'),
  'urn:openknowledge:error:storage-limit-reached': STORAGE_LIMIT_REACHED_MESSAGES.assetStorage,
  'urn:openknowledge:error:storage-error': 'The file could not be stored.',
  'urn:openknowledge:error:upload-page-link-unavailable':
    'The page link for this upload request could not be created.',
  'urn:openknowledge:error:internal': 'The upload failed unexpectedly.',
  'urn:openknowledge:error:brain-open-failed':
    'The brain did not finish opening, so nothing was saved.',
};

const AGENT_HOLD_MINUTES = CLOUD_UPLOAD_AGENT_HOLD_MS / 60_000;

function agentHeldCapMessage(agentHolds: number): string {
  return agentHolds === 1
    ? `You have too many uploads open in this brain, and one of them is an agent upload. Discard it with \`op.kind: "delete"\` if you no longer need it, or retry once it has gone ${AGENT_HOLD_MINUTES} minutes with no part arriving, when it is discarded.`
    : `You have too many uploads open in this brain, and ${agentHolds} of them are agent uploads. Discard one you no longer need with \`op.kind: "delete"\`, or retry once one has gone ${AGENT_HOLD_MINUTES} minutes with no part arriving, when it is discarded.`;
}

function concurrencyMessage(reason: UploadConcurrencyReason | undefined): string | undefined {
  switch (reason) {
    case 'create_in_flight':
      return 'An earlier call is still creating this upload, so this one did not start another.';
    case 'part_busy':
      return 'Another request was already sending the same part of this file, so nothing was saved from this one.';
    case 'part_interrupted':
      return 'Another request took over sending the same part of this file before this one finished, so nothing was saved from this one.';
    case 'parts_reset':
      return 'The bytes of this file are a different kind of file than its name says, so the upload started again as that kind.';
    case 'brain_busy':
      return 'This brain was too busy to record part of this file, so that part was not saved.';
    case 'document_import_in_flight':
    case undefined:
      return undefined;
  }
}

const REFUSAL_DETAIL_MESSAGES: Partial<
  Record<BrainUploadProblemType, (refusal: PublishedUploadRefusal) => string | undefined>
> = {
  'urn:openknowledge:error:invalid-request': ({ field }) =>
    field === undefined
      ? undefined
      : `The upload was refused as malformed: \`${field}\` is missing or invalid.`,
  'urn:openknowledge:error:file-too-large': ({ limitBytes }) =>
    limitBytes === undefined
      ? undefined
      : `The file is larger than the ${formatFileSize(limitBytes)} this brain accepts, whichever way it is sent.`,
  'urn:openknowledge:error:rate-limited': ({ capScope }) =>
    capScope === 'member' ? 'You have too many uploads open in this brain.' : undefined,
  'urn:openknowledge:error:concurrent-operation': ({ concurrencyReason }) =>
    concurrencyMessage(concurrencyReason),
};

export function quoted(fileName: string): string {
  return `'${escapeNameForDisplay(fileName)}'`;
}

function pathRefusalMessage(fileName: string, reason: UploadPathRefusalReason): string {
  switch (reason) {
    case 'secret-path':
      return secretPathRefusalTitle(escapeNameForDisplay(fileName));
    case 'reserved-path':
      return `${quoted(fileName)} would go in a folder the brain keeps for itself, so it was not saved. Choose another \`folder\`.`;
    case 'ignored-path':
      return `${quoted(fileName)} is a temporary or system file that brains do not store. Upload the original file instead.`;
    case 'folder-ignored':
      return `${quoted(fileName)} is in a place the synced folder ignores, so it was not saved. Choose another \`folder\`.`;
  }
}

function contractMessage(refusal: UploadRefusal): string | undefined {
  const file = quoted(refusal.fileName);
  switch (refusal.cause) {
    case 'too-large':
      return `${file} is larger than ${refusal.limitBytes === undefined ? 'the upload limit' : `the ${formatFileSize(refusal.limitBytes)} upload limit`} this brain accepts, so it was not saved. Upload a smaller file.`;
    case 'name':
      return `${file} cannot be used as a file name in the destination folder. Rename the file and upload it again.`;
    case 'path':
      return pathRefusalMessage(refusal.fileName, refusal.pathReason);
    case 'case-clash':
      return caseClashTitle(
        escapeNameForDisplay(refusal.fileName),
        escapeNameForDisplay(refusal.clashesWith),
      );
    case 'quota':
    case 'rate':
      return undefined;
  }
}

function refusalMessage(
  refusal: PublishedUploadRefusal,
  profile: BrainUploadProfile | undefined,
  fileName: string | undefined,
): string {
  if (refusal.message !== undefined) return refusal.message;
  if (profile !== undefined && refusal.type === 'urn:openknowledge:error:file-too-large')
    return `The file is larger than this brain accepts. ${profile.largeFileDoor}`;
  if (profile !== undefined && refusal.type === 'urn:openknowledge:error:unsupported-asset-type')
    return profile.unsupportedType;
  const figures = storageQuotaFigures(refusal);
  if (figures !== undefined) return storageQuotaExceededMessage(figures, 'file');
  const contract = fileName === undefined ? undefined : uploadRefusalOfProblem(fileName, refusal);
  const named = contract && contractMessage(contract);
  if (named !== undefined) return named;
  return REFUSAL_DETAIL_MESSAGES[refusal.type]?.(refusal) ?? UPLOAD_TOOL_MESSAGES[refusal.type];
}

export function uploadToolError(
  received: BrainUploadRefusal,
  profile?: BrainUploadProfile,
  fileName?: string,
): ToolError {
  const refusal = withPublishedNameReason(received);
  const retryable =
    refusal.retryable ??
    (refusal.retryAfterSeconds !== undefined || isRetryableUploadProblem(refusal.type));
  if (
    refusal.type === 'urn:openknowledge:error:rate-limited' &&
    refusal.capScope === 'member' &&
    refusal.agentHolds !== undefined
  )
    return {
      code: problemTypeName(refusal.type),
      message: agentHeldCapMessage(refusal.agentHolds),
      retryable,
    };
  const reason = refusal.nameReason === undefined ? '' : ` Reason: ${refusal.nameReason}.`;
  const wait = !retryable
    ? ''
    : refusal.retryAfterSeconds === undefined
      ? ' Retry shortly.'
      : ` Retry after ${refusal.retryAfterSeconds} s.`;
  return {
    code: refusal.code ?? problemTypeName(refusal.type),
    message: `${refusalMessage(refusal, profile, fileName)}${reason}${wait}`,
    retryable,
  };
}

const RELAYED_UPLOAD_WARNING_CODES = [
  STORAGE_QUOTA_WARNING_CODE,
  'capacity_near_full',
  'capacity_full',
] as const satisfies readonly WarningCode[];

export function storageWarningAnswer(warnings: readonly ReceivedWarning[] | undefined): {
  readonly warnings?: Warnings;
} {
  return replyWarnings(
    (warnings ?? []).flatMap((warning) => {
      const code = RELAYED_UPLOAD_WARNING_CODES.find((relayed) => relayed === warning.code);
      return code === undefined ? [] : [{ code, detail: warning.detail }];
    }),
  );
}
