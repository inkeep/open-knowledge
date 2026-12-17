import * as z from 'zod';
import { ImportReceiptSchema } from '../../import-receipt.ts';
import { responseEnum } from '../../response-enum.ts';
import { defineCause } from './define.ts';

const expectedBatchNumber = z.number().int().positive().meta({
  description: 'The batch number the import expects next.',
});

const batches = z.number().int().nonnegative().meta({
  description: 'How many batches the import’s manifest declares.',
});

export const IMPORT_VERSION_INCOMPATIBILITIES = [
  'format_version',
  'source_schema_newer',
  'source_schema_older',
] as const;

export const IMPORT_PATH_REFUSAL_REASONS = [
  'reserved_path',
  'secret_path',
  'ignored_path',
  'invalid_name',
  'invalid_path',
] as const;

export const IMPORT_CAUSES = {
  NOT_AN_IMPORT: defineCause('NOT_AN_IMPORT', {
    status: 404,
    retryable: false,
    summary:
      'This brain was not created to receive an import. Create a brain with `contentSource` set to `local_import` and import into it.',
    legacyReason: null,
  }),
  IMPORT_ALREADY_SEALED: defineCause('IMPORT_ALREADY_SEALED', {
    status: 409,
    retryable: false,
    summary:
      'The import is already sealed. Treat it as complete and stop sending batches, assets or cancellations.',
    legacyReason: null,
  }),
  IMPORT_ATTEMPT_ACTIVE: defineCause('IMPORT_ATTEMPT_ACTIVE', {
    status: 409,
    retryable: false,
    summary:
      'Another import attempt is running on this brain. Resume or cancel that attempt, or wait for it to expire, before registering a new one.',
    legacyReason: null,
  }),
  IMPORT_ATTEMPT_MISMATCH: defineCause('IMPORT_ATTEMPT_MISMATCH', {
    status: 409,
    retryable: false,
    summary:
      'This `importId` was registered with a different manifest. Send the original manifest to resume, or cancel and register a new `importId`.',
    legacyReason: null,
  }),
  IMPORT_CLEANUP_PENDING: defineCause('IMPORT_CLEANUP_PENDING', {
    status: 409,
    retryable: true,
    retryInstruction:
      'Repeat `DELETE` with the previous `importId` to finish the removal, or register again after the delay in `Retry-After`.',
    summary: 'Data from the previous canceled or expired import is still being removed.',
    legacyReason: null,
  }),
  IMPORT_DESTINATION_NOT_EMPTY: defineCause('IMPORT_DESTINATION_NOT_EMPTY', {
    status: 409,
    retryable: false,
    summary:
      'The destination brain already has content. Create an empty brain with `contentSource` set to `local_import` and import into it.',
    legacyReason: null,
  }),
  IMPORT_NOT_ACTIVE: defineCause('IMPORT_NOT_ACTIVE', {
    status: 409,
    retryable: false,
    summary:
      'This import attempt was cancelled or expired. A cancellation is done; to import again, register the `importId` and send every batch and asset again.',
    legacyReason: null,
  }),
  IMPORT_BATCH_CONFLICT: defineCause('IMPORT_BATCH_CONFLICT', {
    status: 409,
    retryable: false,
    summary:
      'A different batch was already applied at this batch number. If this request was stale, continue from `expectedBatchNumber`; otherwise cancel and start a new import.',
    data: { expectedBatchNumber },
    legacyReason: null,
  }),
  IMPORT_BATCH_OUT_OF_ORDER: defineCause('IMPORT_BATCH_OUT_OF_ORDER', {
    status: 409,
    retryable: false,
    summary:
      'The batch number is not the one the import expects. Send `expectedBatchNumber` next while it is at most `batches`; once it is greater, send the assets and seal.',
    data: { expectedBatchNumber, batches },
    legacyReason: null,
  }),
  IMPORT_BATCHES_INCOMPLETE: defineCause('IMPORT_BATCHES_INCOMPLETE', {
    status: 409,
    retryable: false,
    summary:
      'Some batches have not arrived. Send the batches from `expectedBatchNumber` through `batches` before sending assets or sealing.',
    data: { expectedBatchNumber, batches },
    legacyReason: null,
  }),
  IMPORT_RECEIPT_MISMATCH: defineCause('IMPORT_RECEIPT_MISMATCH', {
    status: 409,
    retryable: false,
    summary:
      'The imported data does not match `expectedDigest`. Compare `receipt` with the source, then cancel and start a new import. The import stays open.',
    data: {
      receipt: ImportReceiptSchema,
    },
    legacyReason: null,
  }),
  IMPORT_VERSION_INCOMPATIBLE: defineCause('IMPORT_VERSION_INCOMPATIBLE', {
    status: 422,
    retryable: false,
    summary:
      'The export’s format or storage version does not match Cloud. Update OpenKnowledge and export again; for `source_schema_newer`, wait for Cloud to update.',
    data: {
      incompatibility: responseEnum(IMPORT_VERSION_INCOMPATIBILITIES).meta({
        description:
          'Which version differs: `format_version` (the manifest’s `formatVersion`), `source_schema_newer` (the export is newer than Cloud) or `source_schema_older` (the export is too old for Cloud).',
      }),
    },
    legacyReason: null,
  }),
  IMPORT_PATH_REFUSED: defineCause('IMPORT_PATH_REFUSED', {
    status: 422,
    retryable: false,
    summary:
      'A file or folder path in the import cannot be used in a brain. Rename or exclude it in the source, then import again.',
    data: {
      pathReason: responseEnum(IMPORT_PATH_REFUSAL_REASONS).meta({
        description:
          'Why: `reserved_path` (reserved for OpenKnowledge), `secret_path` (credentials such as `.env`), `ignored_path` (temporary or AppleDouble), `invalid_name` or `invalid_path` (invalid path or multi-segment name). For other values, rename or omit the item.',
      }),
      path: z.string().min(1).optional().meta({ description: 'The refused path.' }),
      recordIndex: z.number().int().nonnegative().optional().meta({
        description: 'Zero-based index in `records` of the refused entry.',
      }),
      field: z.string().min(1).optional().meta({
        description: 'Record field that holds the refused path, such as `name`.',
      }),
    },
    legacyReason: null,
  }),
  IMPORT_DOCUMENT_TOO_LARGE: defineCause('IMPORT_DOCUMENT_TOO_LARGE', {
    status: 422,
    retryable: false,
    summary:
      'The document at `path` is over Cloud’s limit for page text or history. Import it as a file, or start its history fresh, before importing again.',
    data: {
      path: z.string().min(1).meta({
        description: 'Path of the document, including its extension.',
      }),
    },
    legacyReason: null,
  }),
} as const;
