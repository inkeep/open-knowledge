import * as z from 'zod';
import { responseEnum } from '../../public-api/response-enum.ts';
import { closedResponseUnion } from '../../public-api/response-union.ts';
import { PublicTrashEntrySchema } from '../../public-api/trash-entries.ts';
import { DocumentSchema } from './document-read.ts';
import { filePathSchema } from './file-item-fields.ts';
import { AssetSchema, FileEntrySchema, FileReferenceSchema, FolderSchema } from './file-items.ts';
import { LINKS_NOT_REWRITTEN_REASONS, SKIPPED_LINK_PAGE_REASONS } from './pages.ts';

const RewrittenLinkPageSchema = z
  .object({
    document: DocumentSchema,
    rewrites: z.number().int().nonnegative().meta({
      description: 'How many links, embeds and cover images changed in this document.',
    }),
  })
  .meta({
    id: 'RewrittenLinkPage',
    description: 'A document whose links to the moved item were rewritten.',
  });

const SkippedLinkPageSchema = z
  .object({
    document: DocumentSchema,
    reason: responseEnum(SKIPPED_LINK_PAGE_REASONS, {
      description:
        'Why: `unreadable` when its text could not be read, `changing` when it kept changing during the move, `too_large` when the rewrite would pass the page size limit, `rewrite_failed` when the update failed. Other values can appear.',
    }),
  })
  .meta({
    id: 'SkippedLinkPage',
    description:
      'A document that links the moved item whose links were left unchanged. The move landed; fix these links by hand.',
  });

const IncompleteLinkRewriteSchema = z
  .object({
    reason: responseEnum(LINKS_NOT_REWRITTEN_REASONS, {
      description:
        'Why: `too_many_linking_documents` or `too_much_linking_text` when the linking documents exceed what one move rewrites, `storage_full` when the brain is full, `storage_refused` when storage refused writes, `access_refused` when access could not be confirmed, else `failed`. Other values can appear.',
    }),
  })
  .meta({
    id: 'IncompleteLinkRewrite',
    description:
      'Why the link rewrite of a move did not run, or stopped before every linking document was rewritten. The move itself landed.',
  });

export const LinkReportSchema = z
  .object({
    rewritten: z.array(RewrittenLinkPageSchema).meta({
      description:
        'Documents whose links to the moved item were rewritten, read by ID at response time (renamed documents show their new path; deleted ones are omitted).',
    }),
    skipped: z.array(SkippedLinkPageSchema).meta({
      description:
        'Documents linking the moved item whose links could not be rewritten, read by ID like `rewritten`.',
    }),
    incomplete: IncompleteLinkRewriteSchema.nullable().meta({
      description:
        'Why link rewriting did not run or stopped early, or `null` if it completed or no link needed updating.',
    }),
  })
  .meta({
    id: 'LinkReport',
    description: 'How the links that point at a moved item were rewritten.',
  });
export type LinkReport = z.infer<typeof LinkReportSchema>;
export type KnownLinkReport = z.input<typeof LinkReportSchema>;

export const MovedFileSchema = z
  .object({
    fromPath: filePathSchema('Brain-relative path of the item before the move.'),
    file: closedResponseUnion(
      z.discriminatedUnion('kind', [DocumentSchema, AssetSchema, FolderSchema]),
      {
        description:
          'The item after the move, in the same shape as `brains_documents_get`, `brains_assets_get`, or `brains_folders_get`.',
      },
    ),
  })
  .meta({
    id: 'MovedFile',
    description: 'A document, asset or folder a folder move took along, with its path before.',
  });
export type MovedFile = z.infer<typeof MovedFileSchema>;

function keyedBy<const Key extends string, const Schema extends z.ZodType>(
  key: Key,
  schema: Schema,
): { readonly [K in Key]: Schema } {
  return Object.fromEntries([[key, schema]]) as { readonly [K in Key]: Schema };
}

type AnswerMeta = {
  readonly id: string;
  readonly description: string;
};

function fileMovedSchema<
  const Key extends 'document' | 'asset' | 'folder',
  const Item extends z.ZodType,
  const Extra extends z.ZodRawShape = Record<never, never>,
>(key: Key, item: Item, meta: AnswerMeta, extra?: Extra) {
  return z
    .object({ ...keyedBy(key, item), links: LinkReportSchema, ...(extra as Extra) })
    .meta(meta);
}

function fileDuplicatedSchema<
  const Key extends 'document' | 'asset' | 'folder',
  const Item extends z.ZodType,
  const Extra extends z.ZodRawShape = Record<never, never>,
>(key: Key, item: Item, meta: AnswerMeta, extra?: Extra) {
  return z.object({ ...keyedBy(key, item), ...(extra as Extra) }).meta(meta);
}

function fileDeletedSchema<
  const Key extends 'document' | 'asset' | 'folder',
  const Item extends z.ZodType,
  const Extra extends z.ZodRawShape = Record<never, never>,
>(key: Key, item: Item, meta: AnswerMeta, extra?: Extra) {
  return z.object({ ...keyedBy(key, item), ...(extra as Extra) }).meta(meta);
}

const trashEntryField = (noun: 'document' | 'asset' | 'folder') => ({
  trashEntry: PublicTrashEntrySchema.nullable().meta({
    description: `Trash entry holding the deleted ${noun} for \`brains_trash_restore\`, or \`null\` after a permanent delete, without trash, or once restored or purged.${noun === 'asset' ? ' Also `null` for an unfinished upload.' : ''}`,
  }),
});

export const DocumentMovedSchema = fileMovedSchema('document', DocumentSchema, {
  id: 'DocumentMoved',
  description: 'The document after the move, and how the links to it were rewritten.',
});
export const AssetMovedSchema = fileMovedSchema('asset', AssetSchema, {
  id: 'AssetMoved',
  description: 'The asset after the move, and how the links to it were rewritten.',
});
export const FolderMovedSchema = fileMovedSchema(
  'folder',
  FolderSchema,
  {
    id: 'FolderMoved',
    description: 'The folder after the move, and how the links into it were rewritten.',
  },
  {
    moved: z.array(MovedFileSchema).optional().meta({
      description:
        'Sent only with `includeMoved=true`: the items the folder held both just before and just after the move, each with its path before, in no particular order. Items moved in or out meanwhile are not listed. Not paged.',
    }),
  },
);

export const FolderDuplicatedSchema = fileDuplicatedSchema(
  'folder',
  FolderSchema,
  { id: 'FolderDuplicated', description: 'The new copy of the folder.' },
  {
    created: z.array(FileEntrySchema).optional().meta({
      description:
        'With `includeCreated=true`, all items in the new folder just after copying, including concurrent additions. Unpaged and unordered.',
    }),
  },
);

export const DocumentDeletedSchema = fileDeletedSchema(
  'document',
  DocumentSchema,
  {
    id: 'DocumentDeleted',
    description: 'The document as it was before the delete, and the trash entry that holds it.',
  },
  trashEntryField('document'),
);
export const AssetDeletedSchema = fileDeletedSchema(
  'asset',
  AssetSchema,
  {
    id: 'AssetDeleted',
    description: 'The asset as it was before the delete, and the trash entry that holds it.',
  },
  trashEntryField('asset'),
);
export const FolderDeletedSchema = fileDeletedSchema(
  'folder',
  FolderSchema,
  {
    id: 'FolderDeleted',
    description: 'The folder as it was before the delete, and the trash entry that holds it.',
  },
  {
    ...trashEntryField('folder'),
    deleted: z.array(FileReferenceSchema).optional().meta({
      description:
        'Sent only with `includeDeleted=true`: the items the folder held just before the delete, by ID, in no particular order. Items moved in or out meanwhile can be missing or listed. Not paged.',
    }),
  },
);

export type DocumentMoved = z.input<typeof DocumentMovedSchema>;
export type AssetMoved = z.input<typeof AssetMovedSchema>;
export type FolderMoved = z.input<typeof FolderMovedSchema>;
export type FolderDuplicated = z.input<typeof FolderDuplicatedSchema>;
export type DocumentDeleted = z.input<typeof DocumentDeletedSchema>;
export type AssetDeleted = z.input<typeof AssetDeletedSchema>;
export type FolderDeleted = z.input<typeof FolderDeletedSchema>;
