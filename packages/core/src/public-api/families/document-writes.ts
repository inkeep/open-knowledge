import * as z from 'zod';
import { agentContentField } from '../../schemas/api/_shared.ts';
import { DocumentEtagSchema, DocumentSchema } from '../../schemas/api/document-read.ts';
import { DOCUMENT_IMPORT_MAX_BYTES, ImportedFileSchema } from '../../schemas/api/pages.ts';
import { UploadChannelSchema } from '../../schemas/api/upload-state.ts';
import { UploadRequestIdSchema } from '../../schemas/api/uploads.ts';
import { URL_PATH_SAFE_VERSION_RE } from '../../schemas/api/version-id.ts';
import { AGENT_IDENTITY_HEADERS } from '../agent-headers.ts';
import { nullFilledIn } from '../answer.ts';
import { createDocuments, uploadFiles } from '../brain/actions.ts';
import { VersionNotFoundSchema } from '../brain-content-schemas.ts';
import { procedure } from '../define.ts';
import { FOLDER_SYNC_ADMISSION_CAUSES } from '../errors/causes/folder-sync-admission.ts';
import { causes } from '../errors/causes/index.ts';
import { FOLDER_SYNC_OPERATION_ROUTE_HEADERS } from '../folder-sync-refusals.ts';
import { brainActionsLimitedByWrite } from '../permission.ts';
import { REFERENCE_WITHHELD } from '../reference-withheld.ts';
import { DOCUMENT_IF_MATCH_HEADER } from '../request-headers.ts';
import { warningsField } from '../warnings.ts';
import {
  DocumentCreatedSchema,
  DocumentCurrentEtagSchema,
  publicHeldSaveDetail,
  publicWriteOutcomeShape,
  WriteSummarySchema,
  writeSummaryFilledIn,
} from './document-edits.ts';
import {
  BrainPathSchema,
  brainBase,
  brainEditAction,
  brainRef,
  changeSummary,
  DocumentTooLargeSchema,
  DocumentVersionParamSchema,
  documentBase,
  documentIdBase,
  documentIdRef,
  fileChangeIdempotencyKey,
  keyedChangeErrors,
  notFoundError,
  operationTooLarge,
} from './shared.ts';

const MissingVersionSchema = z
  .object({
    resource: VersionNotFoundSchema.shape.resource.optional().meta({
      description:
        'Identifies the missing version, document or brain. If the document is in the trash, restore it before restoring a version.',
    }),
  })
  .meta({ id: 'MissingVersion', description: 'Which resource was not found.' });

export const createDocument = procedure(
  {
    method: 'POST',
    path: documentBase,
    operationId: 'brains_documents_create',
    summary: 'Create a document',
    description: `Creates a Markdown document for \`.md\` or \`.mdx\` paths, or an editable text document for other text files, from \`content\`. A taken path returns \`409\` (\`DOCUMENT_ALREADY_EXISTS\` or \`NAME_COLLISION\`): choose another, or edit an existing document with \`brains_documents_content_write\`. A key used by another request returns \`409\` \`IDEMPOTENCY_KEY_REUSED\`. Unsupported or oversized files (\`400\`, \`413\`) belong in an upload.`,
    successStatus: 201,
  },
  {
    credentials: 'api-client',
    permission: brainActionsLimitedByWrite(
      [createDocuments],
      'OpenKnowledge credits the change to you. Local requests need no credentials.',
    ),
    stability: 'stable',
    effect: 'create',
    earlierAnswer: writeSummaryFilledIn,
    headers: [...AGENT_IDENTITY_HEADERS, ...FOLDER_SYNC_OPERATION_ROUTE_HEADERS],
  },
)
  .errors({
    NOT_FOUND: notFoundError,
    ...FOLDER_SYNC_ADMISSION_CAUSES,
    ...keyedChangeErrors,
    ...causes(
      'DOCUMENT_TYPE_UNSUPPORTED',
      'RESERVED_DOCUMENT_NAME',
      'PATH_ESCAPE',
      'DOCUMENT_ALREADY_EXISTS',
      'NAME_COLLISION',
      'NOT_A_FOLDER',
      'DOCUMENT_REMOVED',
      'STORAGE_ERROR',
      'STORAGE_FULL',
      'OUTSIDE_BRAIN',
      'BRAIN_BUSY',
    ),
    PAYLOAD_TOO_LARGE: { data: DocumentTooLargeSchema },
  })
  .input(
    z.strictObject({
      ...brainRef,
      path: BrainPathSchema.meta({ description: 'Brain-relative path of the new document.' }),
      content: agentContentField.meta({
        description: 'Initial source. Send `""` to create an empty document.',
      }),
      summary: changeSummary,
      idempotencyKey: fileChangeIdempotencyKey,
    }),
  )
  .output(DocumentCreatedSchema);

export const importFile = procedure(
  {
    method: 'POST',
    path: `${brainBase}/files/import`,
    outputStructure: 'detailed',
    operationId: 'brains_files_import',
    summary: 'Import a Markdown, text or diagram file',
    description:
      'Imports eligible UTF-8 up to 512 KiB as a document and other supported text up to 4 MiB as a read-only asset. Credential files are blocked. Tries numbered names on collision, returning `200` for identical content found there or `201` for a new file.',
    successStatus: 201,
    successResponses: {
      200: { description: 'The existing document or asset with matching bytes.' },
      201: { description: 'The new document or asset.' },
    },
  },
  {
    credentials: 'api-client',
    permission: brainActionsLimitedByWrite(
      [createDocuments, uploadFiles],
      'Documents require `createDocuments`. Read-only assets require `upload`. Local requests need no credentials.',
      {
        replayAdmittedBecause:
          'it still has the result for the same account, `idempotencyKey` and request, even if the file has changed. A new import can also reuse an identical file at the requested path or a numbered path. The search stops at the first available name.',
      },
    ),
    stability: 'stable',
    effect: 'create',
    idempotent: true,
    headers: [...AGENT_IDENTITY_HEADERS, ...FOLDER_SYNC_OPERATION_ROUTE_HEADERS],
  },
)
  .errors({
    NOT_FOUND: notFoundError,
    ...FOLDER_SYNC_ADMISSION_CAUSES,
    ...keyedChangeErrors,
    ...causes(
      'RESERVED_DOCUMENT_NAME',
      'PATH_ESCAPE',
      'DOCUMENT_ALREADY_EXISTS',
      'NAME_COLLISION',
      'NOT_A_FOLDER',
      'CONCURRENT_OPERATION',
      'NOT_IMPLEMENTED',
      'STORAGE_ERROR',
      'STORAGE_FULL',
      'OUTSIDE_BRAIN',
      'BRAIN_BUSY',
    ),
    PAYLOAD_TOO_LARGE: { data: DocumentTooLargeSchema },
  })
  .input(
    z.strictObject({
      ...brainRef,
      path: BrainPathSchema.meta({
        description:
          'File path relative to the brain, such as `notes.md`, `src/app.ts`, `config.yaml` or `Makefile`.',
      }),
      base64: z.base64().meta({
        description: `File contents as padded base64. The decoded file can be up to ${DOCUMENT_IMPORT_MAX_BYTES / (1024 * 1024)} MiB.`,
      }),
      uploadRequestId: UploadRequestIdSchema.optional().meta({
        description:
          'Upload request this import fulfills; find the saved path under that `requestId` in `brains_uploads_list`. A failed import leaves it open. A `503` with `committed: true` saved the file: check before trying again.',
      }),
      channel: UploadChannelSchema.optional()
        .meta({
          description:
            'Source client. Defaults to `api` if your credentials don’t support the specified channel.',
        })
        .register(REFERENCE_WITHHELD, { withhold: 'field' }),
      summary: changeSummary,
      idempotencyKey: fileChangeIdempotencyKey,
    }),
  )
  .output(
    z.discriminatedUnion('status', [
      z.object({ status: z.literal(200), body: ImportedFileSchema }),
      z.object({ status: z.literal(201), body: ImportedFileSchema }),
    ]),
  );

const UNDO_STEPS_MAX = 1000;

const DocumentUndoneSchema = z
  .object({
    document: DocumentSchema.meta({
      description:
        'Document metadata after undo. The size updates immediately. The title and version can take about 20 seconds to update.',
    }),
    undoneSteps: z.number().int().nonnegative().meta({
      description:
        'Each shell write counts separately. API edits less than half a second apart can share a step. Empty steps are skipped. Highlight-only changes count.',
    }),
    undone: z.boolean().meta({
      description:
        'Whether the document text changed. Removing only edit highlighting returns `false` even if `undoneSteps` is positive.',
    }),
    ...publicWriteOutcomeShape({ carriesDetail: true }),
    detail: publicHeldSaveDetail,
  })
  .meta({ id: 'DocumentUndone', description: "The result of undoing a session's edits." });

export const undoDocumentEdit = procedure(
  {
    method: 'POST',
    path: `${documentIdBase}/undo`,
    operationId: 'brains_documents_undo',
    summary: "Undo a session's edits to a document",
    description:
      'Undoes the latest edits from one session on a document, updating open editors immediately. Returns `undoneSteps: 0` if nothing remains to undo. Pass `idempotencyKey` when retrying; use `brains_documents_versions_restore` for saved versions.',
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'stable',
    effect: 'action',
    headers: AGENT_IDENTITY_HEADERS,
  },
)
  .errors({
    NOT_FOUND: notFoundError,
    ...keyedChangeErrors,
    ...operationTooLarge,
    ...causes('NO_ACTIVE_SESSION', 'STORAGE_ERROR', 'STORAGE_FULL', 'BRAIN_BUSY'),
  })
  .input(
    z.strictObject({
      ...documentIdRef,
      sessionId: z.string().min(1).max(200).meta({
        description: 'Session ID from an edit response for this document.',
      }),
      steps: z
        .union([z.number().int().min(1).max(UNDO_STEPS_MAX), z.literal('all')])
        .default(1)
        .meta({
          description: `Steps to undo, newest first: 1 by default, up to ${UNDO_STEPS_MAX}, or \`"all"\`. A number stops at an unrecorded edit, and after a one-step undo that changed no text it cannot reach earlier edits; \`"all"\` has neither limit.`,
        }),
      idempotencyKey: fileChangeIdempotencyKey,
    }),
  )
  .output(DocumentUndoneSchema);

export const DocumentVersionRestoreSchema = z
  .object({
    document: DocumentSchema.meta({
      description:
        'After restore, `size` updates immediately. `title` and `version` can lag about 20 seconds.',
    }),
    version: z.string().regex(URL_PATH_SAFE_VERSION_RE).nullable().meta({
      description:
        'New version after the restore, or `null` if the source already matched. To reverse the restore, restore the previous version.',
    }),
    etag: DocumentEtagSchema.meta({
      description:
        'ETag for the source after the restore, including frontmatter. Use it as `ifMatch` on the next edit.',
    }),
    summary: WriteSummarySchema.nullable().meta({
      description:
        'Change summary recorded for the restore, or `null` if none was sent or nothing was recorded because the source already matched (`version` is `null`).',
    }),
    warnings: warningsField,
  })
  .meta({
    id: 'DocumentVersionRestored',
    description: 'The document after the restore and its new version.',
  });

export const restoreDocumentVersion = procedure(
  {
    method: 'POST',
    path: `${documentIdBase}/versions/{version}/restore`,
    operationId: 'brains_documents_versions_restore',
    summary: 'Restore a document version',
    description: `Restores \`version\` as a new edit visible in open editors. A stale \`If-Match\` returns \`412\` with the current tag in \`data.etag\` and changes nothing.\n\nFor \`404\`, check \`data.resource\` for a missing brain, document or version. Restore trashed documents first. Unreadable history returns \`410\`. For \`503\` with \`committed: true\`, the restore succeeded. Reread the document. Other \`503\`s change nothing. Follow \`Retry-After\` if present.`,
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'stable',
    effect: 'action',
    earlierAnswer: nullFilledIn('summary', 'summary.hint', 'summary.truncatedFrom'),
    ifMatch: 'handler',
    headers: [...AGENT_IDENTITY_HEADERS, DOCUMENT_IF_MATCH_HEADER],
  },
)
  .errors({
    ...operationTooLarge,
    ...causes(
      'VERSION_UNREADABLE',
      'HISTORY_UNAVAILABLE',
      'STORAGE_ERROR',
      'STORAGE_FULL',
      'BRAIN_BUSY',
      'NOT_IMPLEMENTED',
    ),
    NOT_FOUND: { data: MissingVersionSchema.optional() },
    PRECONDITION_FAILED: { data: DocumentCurrentEtagSchema },
  })
  .input(
    z.strictObject({
      ...documentIdRef,
      version: DocumentVersionParamSchema,
      summary: changeSummary,
    }),
  )
  .output(DocumentVersionRestoreSchema);
