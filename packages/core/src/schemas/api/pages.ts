import * as z from 'zod';
import { isTextDocumentName } from '../../constants/upload.ts';
import { fileRouteOfName } from '../../file-route.ts';
import { responseEnum } from '../../public-api/response-enum.ts';
import { closedResponseUnion } from '../../public-api/response-union.ts';
import { warningsField } from '../../public-api/warnings.ts';
import { ProblemDetailsSchema, ProblemTypeSchema } from './_envelope.ts';
import { agentIdentityFields, summaryField } from './_shared.ts';
import { AdvisoryWarningsSchema, SummaryResponseFieldSchema } from './agent-write.ts';
import { agentWriteOutcomeWireFields } from './agent-write-outcome.ts';
import { RenameRewrittenDocSchema } from './asset-links.ts';
import { DocumentSchema } from './document-read.ts';
import { AssetSchema, FolderSchema } from './file-items.ts';
import { VersionIdSchema } from './version-id.ts';

export * from './asset-links.ts';

export const RenamedDocMappingSchema = z
  .object({
    fromDocName: z.string().min(1).meta({ description: 'Document name before the rename.' }),
    toDocName: z.string().min(1).meta({ description: 'Document name after the rename.' }),
  })
  .loose();
export type RenamedDocMapping = z.infer<typeof RenamedDocMappingSchema>;

export const RenamedAssetMappingSchema = z
  .object({
    fromPath: z.string().min(1),
    toPath: z.string().min(1),
  })
  .loose();
export type RenamedAssetMapping = z.infer<typeof RenamedAssetMappingSchema>;

export const EmptyRequestSchema = z.object({}).loose();
export type EmptyRequest = z.infer<typeof EmptyRequestSchema>;

export const CreatePageRequestSchema = z
  .object({
    path: z.string().min(1),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .loose();
export type CreatePageRequest = z.infer<typeof CreatePageRequestSchema>;

export const CreatePageSuccessSchema = z
  .object({
    docName: z.string().min(1).meta({
      description:
        'Path of the new document relative to the brain root. Markdown document names omit the file extension. Text documents keep it.',
    }),
  })
  .loose();
export type CreatePageSuccess = z.infer<typeof CreatePageSuccessSchema>;

export const DOCUMENT_IMPORT_MAX_BYTES = 4 * 1024 * 1024;
export const DOCUMENT_IMPORT_MAX_BODY_BYTES =
  4 * Math.ceil(DOCUMENT_IMPORT_MAX_BYTES / 3) + 64 * 1024;

export function takesDocumentImport(name: string, size: number): boolean {
  return (
    (fileRouteOfName(name) === 'page' || isTextDocumentName(name)) &&
    size <= DOCUMENT_IMPORT_MAX_BYTES
  );
}

const IMPORTED_DOCUMENT_EXTENSIONS = ['.md', '.mdx', ''] as const;

export const ImportedDocumentExtensionSchema = z.enum(IMPORTED_DOCUMENT_EXTENSIONS);

export function knownImportedDocumentExtension(
  extension: string | undefined,
): (typeof IMPORTED_DOCUMENT_EXTENSIONS)[number] | undefined {
  return IMPORTED_DOCUMENT_EXTENSIONS.find((known) => known === extension);
}

const StoredAssetSchema = AssetSchema.omit({ link: true, expiresAt: true })
  .extend({ warnings: warningsField })
  .meta({
    id: 'StoredAsset',
    description: 'Asset details without a download link.',
  });

const ImportedDocumentSchema = DocumentSchema.extend({ warnings: warningsField }).meta({
  id: 'ImportedDocument',
  description: 'The document created or reused by the import.',
});

export const ImportedFileSchema = closedResponseUnion(
  z.discriminatedUnion('kind', [ImportedDocumentSchema, StoredAssetSchema]),
  {
    id: 'ImportedFile',
    description: 'The document or asset created or reused at the assigned path.',
  },
);
export type ImportedFile = z.infer<typeof ImportedFileSchema>;

export const CreateFolderRequestSchema = z
  .object({
    path: z.string().min(1),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .loose();
export type CreateFolderRequest = z.infer<typeof CreateFolderRequestSchema>;

export const CreateFolderSuccessSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .meta({ description: 'Path of the new folder relative to the brain root.' }),
  })
  .loose();
export type CreateFolderSuccess = z.infer<typeof CreateFolderSuccessSchema>;

export const DuplicatePathRequestSchema = z
  .object({
    kind: z.enum(['file', 'folder', 'asset']),
    path: z.string().min(1),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .loose();
export type DuplicatePathRequest = z.infer<typeof DuplicatePathRequestSchema>;

export const DuplicatePathSuccessSchema = z
  .object({
    kind: z.enum(['file', 'folder', 'asset']).meta({
      description: 'Type of item copied. `file` means a document.',
    }),
    path: z.string().min(1).meta({ description: 'Path of the copy relative to the brain root.' }),
    duplicatedDocNames: z.array(z.string().min(1)).meta({
      description: 'Names of the new documents. Empty when you copy an asset.',
    }),
  })
  .loose();
export type DuplicatePathSuccess = z.infer<typeof DuplicatePathSuccessSchema>;
export const PublicDuplicatePathSuccessSchema = DuplicatePathSuccessSchema.extend({
  folderId: FolderSchema.shape.id.min(1).optional(),
  hasChildren: FolderSchema.shape.hasChildren.optional(),
  kind: responseEnum(['file', 'folder', 'asset'], {
    description: DuplicatePathSuccessSchema.shape.kind.description,
  }),
});

export const RenamePathRequestSchema = z
  .object({
    kind: z.enum(['file', 'folder', 'asset']).optional(),
    fromPath: z.string().min(1),
    toPath: z.string().min(1),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .loose();
export type RenamePathRequest = z.infer<typeof RenamePathRequestSchema>;

export const SKIPPED_LINK_PAGE_REASONS = [
  'unreadable',
  'changing',
  'too_large',
  'rewrite_failed',
] as const;
export type SkippedLinkPageReason = (typeof SKIPPED_LINK_PAGE_REASONS)[number];

export const LINKS_NOT_REWRITTEN_REASONS = [
  'too_many_linking_documents',
  'too_much_linking_text',
  'storage_full',
  'storage_refused',
  'access_refused',
  'failed',
] as const;
export type LinksNotRewrittenReason = (typeof LINKS_NOT_REWRITTEN_REASONS)[number];

const EARLIER_SKIPPED_LINK_PAGE_REASONS: Readonly<Record<string, SkippedLinkPageReason>> = {
  'too-large': 'too_large',
  'rewrite-failed': 'rewrite_failed',
};

const EARLIER_LINKS_NOT_REWRITTEN_REASONS: Readonly<Record<string, LinksNotRewrittenReason>> = {
  'too-many-linking-pages': 'too_many_linking_documents',
  too_many_linking_pages: 'too_many_linking_documents',
  'too-much-linking-text': 'too_much_linking_text',
  'storage-full': 'storage_full',
  'storage-refused': 'storage_refused',
  'access-refused': 'access_refused',
};

function withPublishedReason<Reason extends string>(
  entry: unknown,
  earlier: Readonly<Record<string, Reason>>,
): unknown {
  if (typeof entry !== 'object' || entry === null) return entry;
  const { reason } = entry as { readonly reason?: unknown };
  const published = typeof reason === 'string' ? earlier[reason] : undefined;
  return published === undefined ? entry : { ...entry, reason: published };
}

function normalizeSkippedDocs(skippedDocs: unknown): unknown {
  if (!Array.isArray(skippedDocs)) return skippedDocs;
  const normalized = skippedDocs.map((entry) =>
    withPublishedReason(entry, EARLIER_SKIPPED_LINK_PAGE_REASONS),
  );
  return normalized.every((entry, at) => entry === skippedDocs[at]) ? skippedDocs : normalized;
}

export function normalizeMoveReceipt(receipt: unknown): unknown {
  if (typeof receipt !== 'object' || receipt === null) return receipt;
  const record = receipt as {
    readonly renamed?: unknown;
    readonly rewrittenDocs?: unknown;
    readonly skippedDocs?: unknown;
    readonly linksNotRewritten?: unknown;
  };
  if (!Array.isArray(record.renamed)) return receipt;
  const rewrittenDocs = record.rewrittenDocs === undefined ? [] : record.rewrittenDocs;
  const skippedDocs = normalizeSkippedDocs(
    record.skippedDocs === undefined ? [] : record.skippedDocs,
  );
  const linksNotRewritten = withPublishedReason(
    record.linksNotRewritten ?? null,
    EARLIER_LINKS_NOT_REWRITTEN_REASONS,
  );
  if (
    rewrittenDocs === record.rewrittenDocs &&
    skippedDocs === record.skippedDocs &&
    linksNotRewritten === record.linksNotRewritten
  )
    return receipt;
  return { ...record, rewrittenDocs, skippedDocs, linksNotRewritten };
}

const RewriteSkippedPageSchema = z
  .object({
    docName: z.string().min(1).meta({ description: 'Name of the document left unchanged.' }),
    reason: z.enum(SKIPPED_LINK_PAGE_REASONS).meta({
      description:
        "Why OpenKnowledge skipped this document.\n\n- `unreadable` means OpenKnowledge couldn't read the document.\n- `changing` means the document kept changing during the move.\n- `too_large` means updating the links would exceed the page size limit.\n- `rewrite_failed` means the link update failed.",
    }),
  })
  .loose();

export const SkippedLinkPageSchema = RewriteSkippedPageSchema.extend({
  reason: z.enum(['unreadable', 'changing', 'too_large', 'conflict', 'rewrite_failed']).meta({
    description:
      "Why OpenKnowledge skipped this document.\n\n- `unreadable` means OpenKnowledge couldn't read the document.\n- `changing` means the document kept changing during the move.\n- `too_large` means updating the links would exceed the page size limit.\n- `rewrite_failed` means the link update failed.\n- `conflict` means the page had a conflict. Only older servers return this value.",
  }),
});
export type SkippedLinkPage = z.infer<typeof SkippedLinkPageSchema>;

export const LinksNotRewrittenSchema = z
  .object({
    reason: z.enum(LINKS_NOT_REWRITTEN_REASONS).meta({
      description:
        "Why OpenKnowledge couldn't update all the links.\n\n- `too_many_linking_documents` or `too_much_linking_text` means there were too many documents or too much text to check in one move.\n- `storage_full` means the brain ran out of space.\n- `storage_refused` means the storage service stopped accepting writes to the brain.\n- `access_refused` means OpenKnowledge couldn't verify access to the brain.\n- `failed` covers other errors.",
    }),
    detail: z.string().min(1).meta({ description: 'Explanation of the error.' }),
  })
  .loose();
export type LinksNotRewritten = z.infer<typeof LinksNotRewrittenSchema>;

export const RenamePathSuccessSchema = z
  .object({
    renamed: z.array(RenamedDocMappingSchema).meta({
      description: 'Old and new names of each document that moved.',
    }),
    renamedAssets: z.array(RenamedAssetMappingSchema).meta({
      description: 'Old and new paths of each asset that moved.',
    }),
    rewrittenDocs: z.array(RenameRewrittenDocSchema).meta({
      description:
        'Documents with updated links and the number of links changed in each. Empty if no links changed.',
    }),
    skippedDocs: z.array(RewriteSkippedPageSchema).meta({
      description:
        'Documents that still link to the old path and why OpenKnowledge skipped each one. The move succeeded. Update these links manually. An empty list means no documents were skipped.',
    }),
    linksNotRewritten: LinksNotRewrittenSchema.nullable().meta({
      description:
        "Why OpenKnowledge couldn't start or finish updating links after the move. Check `rewrittenDocs` for updates that succeeded. This field is `null` if the update finished or no links needed to change.",
    }),
    summary: SummaryResponseFieldSchema.optional().meta({
      description:
        'Saved change summary. Includes the original length if shortened. Omitted if no summary was recorded.',
    }),
  })
  .loose();
export type RenamePathSuccess = z.infer<typeof RenamePathSuccessSchema>;
export const DeletePathRequestSchema = z
  .object({
    kind: z.enum(['file', 'folder', 'asset']),
    path: z.string().min(1),
    permanent: z.boolean().optional(),
    ...agentIdentityFields,
  })
  .loose();
export type DeletePathRequest = z.infer<typeof DeletePathRequestSchema>;

export const DeletePathSuccessSchema = z
  .object({
    deletedDocNames: z.array(z.string().min(1)).meta({
      description: 'Names of the deleted documents, sorted. Empty when you delete an asset.',
    }),
    trashEntryId: z.string().min(1).nullable(),
    trashEntryExpiresAt: z.iso.datetime().optional(),
  })
  .loose();
export type DeletePathSuccess = z.infer<typeof DeletePathSuccessSchema>;

const TrashFailedProblemSchema = ProblemDetailsSchema.extend({
  type: ProblemTypeSchema.extract(['urn:openknowledge:error:trash-failed']),
});

export const DeletePathTrashFailureSchema = z.discriminatedUnion('deleteOutcome', [
  TrashFailedProblemSchema.extend({
    deleteOutcome: z.literal('nothing-deleted'),
    deletedDocNames: z.array(z.string().min(1)).max(0),
    trashEntryId: z.never().optional(),
  }),
  TrashFailedProblemSchema.extend({
    deleteOutcome: z.literal('deleted-in-trash'),
    deletedDocNames: z.array(z.string().min(1)),
    trashEntryId: z.string().min(1),
  }),
  TrashFailedProblemSchema.extend({
    deleteOutcome: z.literal('deleted-not-in-trash'),
    deletedDocNames: z.array(z.string().min(1)),
    trashEntryId: z.never().optional(),
  }),
]);
export type DeletePathTrashFailure = z.infer<typeof DeletePathTrashFailureSchema>;
export type TrashDeleteOutcome = DeletePathTrashFailure['deleteOutcome'];

const STANDING_TRASH_DELETE: Record<TrashDeleteOutcome, boolean> = {
  'nothing-deleted': false,
  'deleted-in-trash': true,
  'deleted-not-in-trash': true,
};

export function isStandingTrashDelete(outcome: TrashDeleteOutcome): boolean {
  return STANDING_TRASH_DELETE[outcome];
}

const CommittedDeleteFailureSchema = ProblemDetailsSchema.extend({ committed: z.literal(true) });

export function normalizeDeleteReceipt(receipt: unknown): unknown {
  if (typeof receipt !== 'object' || receipt === null) return receipt;
  const record = receipt as {
    readonly type?: unknown;
    readonly deletedDocNames?: unknown;
    readonly trashEntryId?: unknown;
  };
  if (
    !Array.isArray(record.deletedDocNames) ||
    record.type !== undefined ||
    record.trashEntryId !== undefined
  )
    return receipt;
  return { ...record, trashEntryId: null };
}

export function standingDeleteOf(failureBody: unknown): DeletePathSuccess | undefined {
  const trashFailure = DeletePathTrashFailureSchema.safeParse(failureBody);
  if (trashFailure.success)
    return isStandingTrashDelete(trashFailure.data.deleteOutcome)
      ? { ...trashFailure.data, trashEntryId: trashFailure.data.trashEntryId ?? null }
      : undefined;
  return CommittedDeleteFailureSchema.safeParse(failureBody).success
    ? { deletedDocNames: [], trashEntryId: null }
    : undefined;
}

export const TrashEntrySchema = z
  .object({
    id: z.string().min(1).meta({ description: 'Trash entry ID.' }),
    kind: z
      .enum(['file', 'folder', 'asset'])
      .meta({ description: 'Whether the entry is a document, folder or asset.' }),
    path: z.string().min(1).meta({
      description:
        'Path of the deleted item relative to the brain root. Parent folders use their current names.',
    }),
    deletedAt: z
      .number()
      .int()
      .nonnegative()
      .meta({ description: 'Deletion time in milliseconds since the Unix epoch.' }),
    expiresAt: z.number().int().nonnegative().meta({
      description: 'Scheduled time of permanent deletion in milliseconds since the Unix epoch.',
    }),
    bytes: z.number().int().nonnegative().nullable().meta({
      description:
        "Total size in bytes. An empty entry has size `0`. If any document's size is unknown, the total becomes `null` and stays `null` while the entry is in the trash. Asset sizes are always known.",
    }),
    fileCount: z.number().int().nonnegative().meta({
      description:
        "Number of documents and assets in the entry. A single document or asset counts as one. Folders don't count.",
    }),
  })
  .loose();
export type TrashEntry = z.infer<typeof TrashEntrySchema>;

export const TrashRestoreRequestSchema = z
  .object({
    id: z.string().min(1),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .loose();
export type TrashRestoreRequest = z.infer<typeof TrashRestoreRequestSchema>;

export const TrashEmptyRequestSchema = z
  .object({
    ids: z.array(z.string().min(1)).min(1).optional(),
    ...agentIdentityFields,
  })
  .loose();
export type TrashEmptyRequest = z.infer<typeof TrashEmptyRequestSchema>;

export const TrashEmptySuccessSchema = z
  .object({
    removed: z.number().int().nonnegative(),
  })
  .loose();
export type TrashEmptySuccess = z.infer<typeof TrashEmptySuccessSchema>;

export const TrashEmptyResultSchema = z
  .object({
    removed: z
      .number()
      .int()
      .nonnegative()
      .meta({ description: 'Number of entries permanently deleted.' }),
    failed: z.number().int().nonnegative().meta({
      description: 'Entries that could not be deleted. They stay in the trash.',
    }),
  })
  .loose();
export type TrashEmptyResult = z.infer<typeof TrashEmptyResultSchema>;

export const TrashEmptyIncompleteSchema = ProblemDetailsSchema.extend({
  type: ProblemTypeSchema.extract(['urn:openknowledge:error:trash-empty-incomplete']),
  removed: z.number().int().positive(),
  failed: z.number().int().positive(),
});
export type TrashEmptyIncomplete = z.infer<typeof TrashEmptyIncompleteSchema>;

export const RollbackRequestSchema = z
  .object({
    docName: z.string().min(1),
    version: VersionIdSchema,
    summary: summaryField,
    ...agentIdentityFields,
  })
  .loose();
export type RollbackRequest = z.infer<typeof RollbackRequestSchema>;

export const RollbackSuccessSchema = z
  .object({
    ...agentWriteOutcomeWireFields,
    restoredFrom: z.string().min(1).meta({ description: 'ID of the restored version.' }),
    timestamp: z
      .string()
      .min(1)
      .meta({ description: 'Time of the restore as an ISO 8601 timestamp.' }),
    summary: SummaryResponseFieldSchema.optional().meta({
      description: 'Saved summary of the restore. Includes the original length if shortened.',
    }),
    warnings: AdvisoryWarningsSchema.meta({
      description:
        'Warnings about the completed restore. For example, the document may have changed during the restore. Empty if there were no warnings.',
    }),
  })
  .loose();
export type RollbackSuccess = z.infer<typeof RollbackSuccessSchema>;
