import * as z from 'zod';
import {
  UPLOAD_DISCARD_CAUSES,
  UPLOAD_NAME_REASON_DESCRIPTION,
  UPLOAD_NAME_REASONS,
  UploadEndReasonSchema,
  UploadStateSchema,
} from '../../../schemas/api/upload-state.ts';
import { responseEnum } from '../../response-enum.ts';
import { defineCause } from './define.ts';
import { STRANDED_ASSET_FIELDS } from './write-progress.ts';

const retryAfterSeconds = z.number().int().nonnegative().optional().meta({
  description: 'Seconds to wait before checking again. Also sent as `Retry-After`.',
});

export const TRANSFER_CAUSES = {
  PRINCIPAL_MISMATCH: defineCause('PRINCIPAL_MISMATCH', {
    status: 409,
    retryable: false,
    summary:
      'The request expected a different account than the one its credential signs in. Sign in again as the expected account, or drop the expected-account header.',
    legacyReason: 'principal_mismatch',
  }),
  AGENT_HEADER_INVALID: defineCause('AGENT_HEADER_INVALID', {
    status: 400,
    retryable: false,
    summary:
      'An agent identity header is invalid. Correct the header named in `field`; the message says how.',
    data: {
      field: z.string().meta({ description: 'Name of the invalid request header.' }),
    },
    legacyReason: 'invalid_request',
  }),
  WRITE_OUTCOME_UNKNOWN: defineCause('WRITE_OUTCOME_UNKNOWN', {
    status: 504,
    retryable: false,
    summary:
      'The change did not finish in time and may or may not have taken effect. Check the current state to see whether it took effect.',
    legacyReason: 'write_outcome_unknown',
  }),
  BRAIN_BUSY: defineCause('BRAIN_BUSY', {
    status: 429,
    retryable: 'varies',
    summary:
      'The brain is busy with other requests. Without `strandedDocs`, nothing was done; with it, an asset move already changed those documents.',
    data: STRANDED_ASSET_FIELDS,
    legacyReason: null,
  }),
  BRAIN_IMPORTING: defineCause('BRAIN_IMPORTING', {
    status: 503,
    retryable: true,
    summary: 'The move from the desktop app to the cloud is incomplete.',
    data: {
      committed: z.boolean().optional().meta({
        description:
          'Present as `false` when a device skill move relayed this answer: nothing was written, so retrying is safe.',
      }),
    },
    legacyReason: null,
  }),
  BRAIN_MISMATCH: defineCause('BRAIN_MISMATCH', {
    status: 421,
    retryable: false,
    summary:
      'The request named a different brain than this server serves, so the server skipped it. Send it to the server for that brain.',
    legacyReason: null,
  }),
  LOOPBACK_REQUIRED: defineCause('LOOPBACK_REQUIRED', {
    status: 403,
    retryable: false,
    summary: 'This local server only answers requests from this computer.',
    legacyReason: null,
  }),
  HOST_NOT_ALLOWED: defineCause('HOST_NOT_ALLOWED', {
    status: 403,
    retryable: false,
    summary: 'The request named a host this local server does not answer for.',
    legacyReason: null,
  }),
  INVALID_ORIGIN: defineCause('INVALID_ORIGIN', {
    status: 403,
    retryable: false,
    summary: 'The request came from a web origin this local server does not allow.',
    legacyReason: null,
  }),
  UPLOAD_PAGE_LINK_UNAVAILABLE: defineCause('UPLOAD_PAGE_LINK_UNAVAILABLE', {
    status: 503,
    retryable: true,
    summary:
      'The upload request’s page link could not be created. An earlier reservation may still be active.',
    legacyReason: null,
  }),
  ASSET_LINK_UNAVAILABLE: defineCause('ASSET_LINK_UNAVAILABLE', {
    status: 503,
    retryable: true,
    summary: 'A temporary download link could not be created.',
    legacyReason: null,
  }),
  PART_SIZE_MISMATCH: defineCause('PART_SIZE_MISMATCH', {
    status: 400,
    retryable: false,
    summary:
      'Every part but the last must be the advertised part size, and the last one the remainder.',
    legacyReason: null,
  }),
  UPLOAD_NOT_FOUND: defineCause('UPLOAD_NOT_FOUND', {
    status: 404,
    retryable: 'varies',
    summary:
      'The upload does not exist or has ended. With `retryAfterSeconds` it may still finish; otherwise check for the file before uploading again.',
    data: {
      uploadEnd: UploadEndReasonSchema.optional().meta({
        description:
          'How the upload ended. `failed`, `expired` and `abandoned` match the upload’s `reason`. `discarded` means the server removed it; check `discardCause`. Missing when the upload ID is unknown.',
      }),
      discardCause: responseEnum(UPLOAD_DISCARD_CAUSES).optional().meta({
        description:
          'Why the server discarded the upload. Without it, a discarded upload may still finish. Treat unknown values as absent.',
      }),
      retryAfterSeconds,
    },
    legacyReason: null,
  }),
  UPLOAD_STATE_CONFLICT: defineCause('UPLOAD_STATE_CONFLICT', {
    status: 409,
    retryable: false,
    summary:
      'The upload is not in a state that allows this request. Send the parts in `missingParts` before completing, or read the upload’s status.',
    data: {
      state: UploadStateSchema.optional().meta({
        description:
          'Upload state that blocked the request: `uploading` (still open; see `missingParts`), `incomplete` (ended early), `complete` (already finished) or `discarded` (deleted).',
      }),
      missingParts: z.array(z.number().int().positive()).optional().meta({
        description: 'Part numbers still missing. Send them, then complete again.',
      }),
    },
    legacyReason: null,
  }),
  ASSET_NAME_REFUSED: defineCause('ASSET_NAME_REFUSED', {
    status: 409,
    retryable: false,
    summary: 'The file name cannot be used in the destination folder. Choose another name.',
    data: {
      nameReason: responseEnum(UPLOAD_NAME_REASONS)
        .optional()
        .meta({ description: UPLOAD_NAME_REASON_DESCRIPTION }),
      clashesWith: z.string().min(1).optional().meta({
        description: 'Path of the existing item that caused `case_clash`.',
      }),
    },
    legacyReason: null,
  }),
  PRECONDITION_REQUIRED: defineCause('PRECONDITION_REQUIRED', {
    status: 428,
    retryable: false,
    summary: 'Replacing a file needs `ifMatch` naming the version it replaces.',
    legacyReason: null,
  }),
  FILE_TOO_LARGE: defineCause('FILE_TOO_LARGE', {
    status: 400,
    retryable: false,
    summary: 'The file is larger than the maximum upload size in `limitBytes`.',
    data: {
      limitBytes: z
        .number()
        .int()
        .nonnegative()
        .meta({ description: 'Maximum file size, in bytes.' }),
    },
    legacyReason: null,
  }),
  UNSUPPORTED_ASSET_TYPE: defineCause('UNSUPPORTED_ASSET_TYPE', {
    status: 415,
    retryable: false,
    summary:
      'A Markdown, code, config, text or diagram file that fits a document is imported, not uploaded as a file.',
    legacyReason: null,
  }),
  SYNC_NOT_ACTIVE: defineCause('SYNC_NOT_ACTIVE', {
    status: 409,
    retryable: false,
    summary: 'Folder sync is paused. Resume it before you send this change.',
    legacyReason: null,
  }),
  REQUEST_TIMEOUT: defineCause('REQUEST_TIMEOUT', {
    status: 408,
    retryable: true,
    summary: 'The request body did not arrive within its deadline.',
    legacyReason: null,
  }),
  ACCOUNT_DEACTIVATED: defineCause('ACCOUNT_DEACTIVATED', {
    status: 403,
    retryable: false,
    summary:
      'This account was deleted. Reactivate it or sign out. The `openknowledge-auth-error` header is `account_deactivated`.',
    legacyReason: 'account_deactivated',
  }),
} as const;
