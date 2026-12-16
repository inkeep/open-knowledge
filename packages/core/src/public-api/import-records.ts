import * as z from 'zod';
import { COMMENT_THREAD_STATUSES, COMMENT_VISIBILITIES } from '../comments/v1-contract.ts';
import { ARCHIVE_MAX_TEXT_BYTES, documentSourceBytes } from '../constants/cloud.ts';
import { CLOUD_UPLOAD_IDLE_EXPIRY_MS } from '../constants/upload.ts';
import { DocumentEpochSchema, type ResourceIdKind, ResourceIdSchemas } from '../resource-ids.ts';
import { SYMLINK_TARGET_KINDS } from '../schemas/api/document-read.ts';
import { MAX_DOCUMENT_AUTHORIZATION_OBJECT_CODE_POINTS } from './authz-permissions.ts';
import { nullableTimestampInputSchema, timestampInputSchema } from './timestamps.ts';

export const MAX_NEW_IMPORTED_DOCUMENT_ID_BYTES = 2048;

export const IMPORT_FORMAT_VERSION = 3;
export const UNSEALED_IMPORT_EXPIRY_MS = CLOUD_UPLOAD_IDLE_EXPIRY_MS;
export const CATALOG_EVENT_OPERATIONS = [
  'create',
  'rename',
  'delete',
  'replace',
  'restore',
] as const;

const text = (description: string) => z.string().meta({ description });
const nonEmpty = (description: string) => z.string().min(1).meta({ description });
const nullableText = (description: string) => z.string().nullable().meta({ description });
const whole = (description: string) => z.number().int().nonnegative().meta({ description });
const fromOne = (description: string) => z.number().int().positive().meta({ description });
const rank = (description: string) => z.number().int().nullable().meta({ description });
const bytes = (description: string) =>
  z.base64().meta({ description: `${description} Base64-encoded.` });
const nullableBytes = (description: string) =>
  z
    .base64()
    .nullable()
    .meta({ description: `${description} Base64-encoded.` });
const id = (kind: ResourceIdKind, description: string) =>
  ResourceIdSchemas[kind].meta({ description });
const nullableId = (kind: ResourceIdKind, description: string) =>
  ResourceIdSchemas[kind].nullable().meta({ description });
const epoch = (description: string) => DocumentEpochSchema.meta({ description });

const parentFolderId = () => nullableId('folder', 'Parent folder ID, or `null` at the brain root.');
const entryName = (what: string) =>
  nonEmpty(`Name of the ${what}. Use one path segment. The names \`.\` and \`..\` are reserved.`);
const nameFold = () => nullableText('Exported `name` in Unicode NFC form, or `null`.');
const sortFields = () => ({
  sortKey: nullableBytes('Exported natural sort key, or `null`.'),
  sortUnicodeKey: nullableBytes('Exported Unicode code point sort key, or `null`.'),
  sortUpperRank: rank('Exported uppercase-first sort rank, or `null`.'),
  sortLowerRank: rank('Exported lowercase-first sort rank, or `null`.'),
});
const principalId = (description: string) => nonEmpty(`Principal ID of ${description}`);
const archiveTextLimit = `At most ${ARCHIVE_MAX_TEXT_BYTES} UTF-8 bytes.`;
const archiveText = z
  .string()
  .max(ARCHIVE_MAX_TEXT_BYTES, { error: archiveTextLimit, abort: true })
  .refine((value) => documentSourceBytes(value) <= ARCHIVE_MAX_TEXT_BYTES, {
    error: archiveTextLimit,
  });
const updateEpoch = () => epoch('Must match `currentEpoch` of the imported document.');
export const IMPORT_WRITER_FIELD_MAX_LENGTH = 1024;
const recorded = (description: string) =>
  z
    .string()
    .max(IMPORT_WRITER_FIELD_MAX_LENGTH)
    .nullable()
    .optional()
    .meta({
      description: `${description} Maximum ${IMPORT_WRITER_FIELD_MAX_LENGTH} characters. Omit or set to \`null\` if unavailable.`,
    });
const writerAttribution = () => ({
  principalId: recorded(
    'Principal ID of the original author. The import maps each principal ID independently.',
  ),
  actorClientId: recorded(
    'OAuth client ID recorded in the export. The import stores this value without verification.',
  ),
  actorConnectionType: recorded(
    'Identifies how the client connected to OpenKnowledge, such as `cli` or `browser`.',
  ),
  actorSessionId: recorded('Session ID provided by the client.'),
  actorSessionName: recorded('Name of the tool that made the change, such as `Claude Code`.'),
});

export const IMPORT_RECORD_SCHEMAS = {
  principal: z
    .strictObject({
      id: principalId('the local user or agent.'),
      displayName: nullableText('Name shown for the identity, or `null`.'),
    })
    .meta({ description: 'A user or agent who made changes or left comments.' }),
  folder: z
    .strictObject({
      id: id('folder', 'ID of the folder.'),
      parentFolderId: parentFolderId(),
      name: entryName('folder'),
      nameFold: nameFold(),
      ...sortFields(),
      contentModifiedAt: timestampInputSchema('When the folder’s contents last changed.'),
      createdAt: timestampInputSchema('When the folder was created.'),
      updatedAt: timestampInputSchema('When the folder last changed.'),
    })
    .meta({ description: 'An active folder. Send parent folders before their subfolders.' }),
  directory_revision: z
    .strictObject({
      folderId: nullableId('folder', 'Folder ID, or `null` for the brain root.'),
      revision: whole('Number of changes to the folder’s listing.'),
      childCount: whole('Number of active entries in the folder.'),
      updatedAt: timestampInputSchema('When the folder’s listing last changed.'),
    })
    .meta({ description: 'Revision of a folder listing, including the root folder.' }),
  document: z
    .strictObject({
      id: id(
        'document',
        `Original document ID: for new imports, one nonempty path segment of at most ${MAX_NEW_IMPORTED_DOCUMENT_ID_BYTES} UTF-8 bytes, without whitespace, control characters, slashes, backslashes, colons or \`#\`, and not \`.\` or \`..\`. \`document:<brain ID>_<document ID>\` must fit in ${MAX_DOCUMENT_AUTHORIZATION_OBJECT_CODE_POINTS} code points.`,
      ),
      parentFolderId: parentFolderId(),
      name: nonEmpty(
        'Filename with extension, one path segment, such as `notes.md` or `config.yaml`. `.md` and `.mdx` files are Markdown documents, whose names must stay valid without the extension; others are text documents. Empty, `.` and `..` are invalid.',
      ),
      nameFold: nameFold(),
      sortExtension: text('File extension used for sorting in the export.'),
      ...sortFields(),
      contentModifiedAt: timestampInputSchema('When the document’s content last changed.'),
      currentEpoch: epoch('GUID identifying the current document history.'),
      pathRevision: whole('Number of times the document’s path changed.'),
      executable: z.boolean().meta({ description: 'Whether the file is executable.' }),
      createdAt: timestampInputSchema('When the document was created.'),
      updatedAt: timestampInputSchema('When the document’s entry last changed.'),
    })
    .meta({ description: 'An active document. Send its content in `document_update` records.' }),
  symlink: z
    .strictObject({
      id: id('symlink', 'ID of the link.'),
      parentFolderId: parentFolderId(),
      name: entryName('link'),
      nameFold: nonEmpty('Lowercase `name` in Unicode NFC form, as exported.'),
      target: nonEmpty('Relative target path.'),
      targetKind: z.enum(SYMLINK_TARGET_KINDS).meta({
        description: 'Target type when the link was last checked.',
      }),
      createdAt: timestampInputSchema('When the link was created.'),
      updatedAt: timestampInputSchema('When the link was last changed.'),
    })
    .meta({ description: 'An active symbolic link.' }),
  catalog_event: z
    .strictObject({
      id: id('catalogEvent', 'ID of the event.'),
      documentId: nullableId('document', 'Affected document ID, or `null`.'),
      folderId: nullableId('folder', 'Affected folder ID, or `null`.'),
      symlinkId: nullableId('symlink', 'Affected link ID, or `null`.'),
      operation: z.enum(CATALOG_EVENT_OPERATIONS).meta({
        description: 'Action recorded by the event.',
      }),
      fromName: nullableText('Name before the event, or `null`.'),
      toName: nullableText('Name after the event, or `null`.'),
      session: nonEmpty('Session that recorded the change.'),
      actedAt: timestampInputSchema('When the change was made.'),
      documentSequence: z.number().int().nonnegative().nullable().meta({
        description: 'Sequence number of the associated document update, or `null`.',
      }),
      summary: nullableText('Author’s change summary, or `null`.'),
      createdAt: timestampInputSchema('When the event was recorded.'),
      ...writerAttribution(),
    })
    .meta({ description: 'A change to a document, folder or symbolic link.' }),
  document_update: z
    .strictObject({
      documentId: id('document', 'ID of the updated document.'),
      epoch: updateEpoch(),
      sequence: fromOne('Update number within this history. Start at 1 and skip no numbers.'),
      bytes: bytes('Yjs update or its first chunk if `chunkCount` exceeds 1.'),
      byteLength: whole('Size of the whole update in bytes.'),
      chunkCount: fromOne(
        'Total chunks, including this record and all following `document_update_chunk` records for the same update.',
      ),
      session: archiveText
        .min(1)
        .meta({ description: `Session that recorded the change. ${archiveTextLimit}` }),
      actedAt: timestampInputSchema('When the change was made.', 0),
      summary: archiveText
        .nullable()
        .meta({ description: `Author’s change summary, or \`null\`. ${archiveTextLimit}` }),
      ...writerAttribution(),
    })
    .meta({
      description:
        'One document update. Send updates in sequence order for the document’s current epoch.',
    }),
  document_update_chunk: z
    .strictObject({
      documentId: id('document', 'ID of the updated document.'),
      epoch: updateEpoch(),
      sequence: fromOne('Sequence number of the update.'),
      chunkIndex: fromOne('Number of this additional chunk, starting at 1.'),
      bytes: bytes('Chunk contents.'),
    })
    .meta({ description: 'Additional chunk of a large document update.' }),
  comment_thread: z
    .strictObject({
      id: id('commentThread', 'ID of the thread.'),
      documentId: id('document', 'ID of the document containing the thread.'),
      target: nonEmpty('Thread location as a JSON string from the export.'),
      visibility: z.enum(COMMENT_VISIBILITIES).meta({ description: 'Who can see the thread.' }),
      createdBy: principalId('the user or agent who started the thread.'),
      status: z
        .enum(COMMENT_THREAD_STATUSES)
        .meta({ description: 'Whether the thread is `open` or `resolved`.' }),
      createdAt: timestampInputSchema('When the thread was started.'),
      updatedAt: nullableTimestampInputSchema('When the thread last changed, or `null`.'),
      ...writerAttribution(),
    })
    .meta({ description: 'An active comment thread.' }),
  comment_message: z
    .strictObject({
      id: id('commentMessage', 'ID of the message.'),
      threadId: id('commentThread', 'ID of the parent thread.'),
      createdBy: principalId('the user or agent who wrote the message.'),
      body: text('Text of the message.'),
      createdAt: timestampInputSchema('When the message was written.'),
      updatedAt: nullableTimestampInputSchema('When the message was last edited, or `null`.'),
      ...writerAttribution(),
    })
    .meta({ description: 'A comment. Send it after its parent thread.' }),
  skill_import: z
    .strictObject({
      name: nonEmpty('Name of the imported skill.'),
      lockEntry: nonEmpty('Skill source as a JSON string from the skills lock file.'),
      updatedAt: timestampInputSchema('When the skill was last imported.'),
    })
    .meta({ description: 'Source of an imported skill.' }),
  skill_baseline: z
    .strictObject({
      id: id('historyCapture', 'ID of the baseline.'),
      subjectKey: text('Key identifying the skill.'),
      path: text('Path of the skill when the baseline was taken.'),
      metadata: nonEmpty('Baseline metadata as a JSON string.'),
      bytes: bytes('Baseline or its first chunk if `chunkCount` exceeds 1.'),
      byteLength: whole('Size of the whole baseline in bytes.'),
      chunkCount: fromOne(
        'Total chunks, including this record and all following `skill_baseline_chunk` records for the same baseline.',
      ),
      createdBy: principalId('the user or agent who captured the baseline.'),
      createdAt: timestampInputSchema('When the baseline was taken.'),
    })
    .meta({ description: 'Original skill content at import time.' }),
  skill_baseline_chunk: z
    .strictObject({
      skillBaselineId: id('historyCapture', 'ID of the corresponding baseline.'),
      chunkIndex: fromOne('Number of this additional chunk, starting at 1.'),
      bytes: bytes('Chunk contents.'),
    })
    .meta({ description: 'Additional chunk of a large skill baseline.' }),
} as const;

export type ImportRecordKind = keyof typeof IMPORT_RECORD_SCHEMAS;
export type ImportRecordOf<K extends ImportRecordKind> = z.output<
  (typeof IMPORT_RECORD_SCHEMAS)[K]
>;

export const IMPORT_RECORD_KINDS = Object.keys(IMPORT_RECORD_SCHEMAS) as [
  ImportRecordKind,
  ...ImportRecordKind[],
];

function batchKindName(kind: ImportRecordKind): string {
  return kind
    .split('_')
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join('');
}

function batchOf<K extends ImportRecordKind>(kind: K) {
  return z
    .strictObject({
      kind: z.literal(kind).meta({ description: 'Kind of every record in the batch.' }),
      records: z
        .array(IMPORT_RECORD_SCHEMAS[kind])
        .min(1)
        .meta({ description: 'Records to apply in order. Include at least one.' }),
    })
    .meta({
      id: `FileTransferImport${batchKindName(kind)}Batch`,
      description: `A batch of \`${kind}\` records.`,
    });
}

type ImportBatchVariant = {
  [K in ImportRecordKind]: ReturnType<typeof batchOf<K>>;
}[ImportRecordKind];

export const ImportBatchSchema = z
  .discriminatedUnion(
    'kind',
    IMPORT_RECORD_KINDS.map(batchOf) as unknown as [ImportBatchVariant, ...ImportBatchVariant[]],
  )
  .meta({
    description: 'Import records of a single `kind`. Set `batchNumber` in the URL.',
  });
export type ImportBatch = z.output<typeof ImportBatchSchema>;
export type ImportBatchOf<K extends ImportRecordKind> = Extract<ImportBatch, { readonly kind: K }>;

export const ImportManifestSchema = z
  .strictObject({
    formatVersion: z
      .literal(IMPORT_FORMAT_VERSION)
      .meta({ description: `Import format version. Always \`${IMPORT_FORMAT_VERSION}\`.` }),
    migrationTag: z.string().min(1).meta({
      description:
        'Identifies the export’s data format. Use the hash supplied by the exporter. It must match the destination’s `migrationTag`.',
    }),
    migrationCount: z.number().int().nonnegative().meta({
      description:
        'Migration count from the export. If the tags differ, the server uses this count to return `source-schema-newer` or `source-schema-older`.',
    }),
    ownerLocalIds: z.array(z.string().min(1)).max(64).meta({
      description:
        'Up to 64 local principal IDs for the brain owner. The import credits their changes to the destination owner.',
    }),
    counts: z
      .partialRecord(
        z.enum(IMPORT_RECORD_KINDS),
        z
          .number()
          .int()
          .nonnegative()
          .meta({ description: 'Number of exported records of this kind.' }),
      )
      .meta({
        id: 'ImportManifestCounts',
        description: 'Record counts by kind. Omit kinds with no records.',
      }),
    batches: z.number().int().nonnegative().meta({ description: 'Total batches in the export.' }),
  })
  .meta({
    description:
      'Describes the export you’re importing. Its `migrationTag` must match the destination.',
  });
export type ImportManifest = z.output<typeof ImportManifestSchema>;

export const IMPORT_PATH_REASONS = [
  'invalid_path',
  'reserved_path',
  'secret_path',
  'ignored_path',
  'case_clash',
  'name_collision',
] as const;

export type ImportPathReason = (typeof IMPORT_PATH_REASONS)[number];

const PUBLISHED_IMPORT_PATH_REASONS = {
  'invalid-path': 'invalid_path',
  'reserved-path': 'reserved_path',
  'secret-path': 'secret_path',
  'ignored-path': 'ignored_path',
  'case-clash': 'case_clash',
  'name-collision': 'name_collision',
  'invalid-name': undefined,
  'too-large': undefined,
  'invalid-created-at': undefined,
} as const satisfies Record<string, ImportPathReason | undefined>;
export type InternalImportPathReason = keyof typeof PUBLISHED_IMPORT_PATH_REASONS;

export function publishedImportPathReason<const Reason extends InternalImportPathReason>(
  reason: Reason,
): (typeof PUBLISHED_IMPORT_PATH_REASONS)[Reason] {
  return PUBLISHED_IMPORT_PATH_REASONS[reason];
}
