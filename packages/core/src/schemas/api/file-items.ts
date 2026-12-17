import * as z from 'zod';
import { INLINE_ASSET_MEDIA_KINDS } from '../../constants/upload.ts';
import { StableDocumentIdSchema } from '../../public-api/file-entry.ts';
import { ListTotalCountSchema } from '../../public-api/list-count.ts';
import { responseEnum } from '../../public-api/response-enum.ts';
import {
  responseUnion,
  UNKNOWN_KIND,
  type UnknownVariant,
} from '../../public-api/response-union.ts';
import { DocumentSchema, STORED_FILE_REASONS } from './document-read.ts';
import {
  AssetIdSchema,
  FolderIdSchema,
  fileItemFields,
  SymlinkIdSchema,
} from './file-item-fields.ts';

export const ASSET_STATUSES = ['uploading', 'incomplete', 'complete'] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];

const DownloadLinkSchema = z.url().nullable().meta({
  description:
    'Temporary download URL. Anyone with the link can download the current file until `expiresAt`. Only included for `includeDownloadLink=true`. Returns `null` on local servers or when `status` is `uploading` or `incomplete`.',
});

const DownloadLinkExpirySchema = z.iso.datetime().nullable().meta({
  description:
    'When the link expires, up to 15 minutes after the request. Included with `link` and `null` when the link is `null`.',
});

export const AssetSchema = z
  .object({
    kind: z.literal('asset').meta({ description: 'Always `asset`.' }),
    ...fileItemFields(AssetIdSchema, {
      noun: 'asset',
      updatedAt:
        'When the contents last changed or the active upload last made progress. For active uploads, `brains_files_list` on Cloud can show an earlier time until the listing’s `ETag` changes.',
    }),
    size: z.number().int().nonnegative().meta({
      description:
        'File size in bytes. For active uploads, this is the declared size of the full file.',
    }),
    contentType: z.string().min(1).nullable().meta({
      description: 'Media type, such as `image/png`, or `null` until the upload completes.',
    }),
    assetClass: z.string().min(1).meta({
      description:
        'File type detected from the contents. Known types use their extension. Other values include `text` for UTF-8, `generic` for other files and `skillfile` for skill companions. Before completion, the request supplies a provisional type. New values may appear.',
    }),
    mediaKind: responseEnum(INLINE_ASSET_MEDIA_KINDS).nullable().meta({
      description:
        'Preview format in the editor, such as `image`, `video`, `audio`, `pdf`, `text`, `mermaid` or `excalidraw`. Code uses `text`. Treat unknown values like `null`, with no preview.',
    }),
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable()
      .meta({
        description: 'SHA-256 of the file in lowercase hexadecimal, or `null` if unavailable.',
      }),
    etag: z.string().min(1).nullable().meta({
      description:
        '`ETag` of the current file. Changes when the content changes. Returns `null` until the upload completes.',
    }),
    executable: z.boolean().meta({
      description:
        'Whether the file is executable. Only folder sync with a current binding can change this. Defaults to `false` until the upload completes.',
    }),
    status: responseEnum(ASSET_STATUSES, {
      description:
        'Matches the upload’s `status`. `uploading` means the upload is in progress. `complete` means the asset is stored. `incomplete` means the upload stopped early. Treat unknown values as `uploading`.',
    }),
    assetReason: responseEnum(STORED_FILE_REASONS).nullable().meta({
      description:
        'Why this text file is read-only, or `null` if inapplicable: `over_edit_limit` (too large), `not_utf8`, `svg`, `page_collision` (name conflict), `protected_location` (reserved path), `conversion_failed` or `retained_as_asset`. Treat unknown reasons as read-only.',
    }),
    link: DownloadLinkSchema.optional().meta({ 'x-openknowledge-omitted-when': 'not_supported' }),
    expiresAt: DownloadLinkExpirySchema.optional().meta({
      'x-openknowledge-omitted-when': 'not_supported',
    }),
  })
  .meta({
    id: 'Asset',
    description: 'File stored in a brain, including uploads in progress.',
  });
export type AssetItem = z.infer<typeof AssetSchema>;
export type KnownAssetItem = z.input<typeof AssetSchema>;

export const FolderSchema = z
  .object({
    kind: z.literal('folder').meta({ description: 'Always `folder`.' }),
    ...fileItemFields(FolderIdSchema, {
      noun: 'folder',
      updatedAt:
        'When the folder was last moved or renamed, or an entry was added, removed or moved in or out.',
    }),
    hasChildren: z.boolean().meta({
      description: 'Whether the folder contains any entries, regardless of listing filters.',
    }),
  })
  .meta({
    id: 'Folder',
    description: 'Folder in a brain. The root has no ID and never appears as a folder item.',
  });
export type FolderItem = z.infer<typeof FolderSchema>;

const DocumentFileReferenceSchema = z
  .object({
    kind: z.literal('document').meta({ description: 'A document.' }),
    documentId: StableDocumentIdSchema,
  })
  .meta({
    id: 'DocumentFileReference',
    description: 'Document ID for `brains_documents_get`.',
  });

const AssetFileReferenceSchema = z
  .object({
    kind: z.literal('asset').meta({ description: 'An asset.' }),
    assetId: AssetIdSchema,
  })
  .meta({
    id: 'AssetFileReference',
    description: 'Asset ID for `brains_assets_get`.',
  });

const FolderFileReferenceSchema = z
  .object({
    kind: z.literal('folder').meta({ description: 'A folder.' }),
    folderId: FolderIdSchema,
  })
  .meta({
    id: 'FolderFileReference',
    description: 'Folder ID for `brains_folders_get`.',
  });

export const FileReferenceSchema = responseUnion(
  z.discriminatedUnion('kind', [
    DocumentFileReferenceSchema,
    AssetFileReferenceSchema,
    FolderFileReferenceSchema,
  ]),
  {
    id: 'FileReference',
    description: 'Identifies a document, asset or folder by `kind` and ID.',
  },
);
export type KnownFileReference = z.input<typeof FileReferenceSchema>;
export type FileReference = z.infer<typeof FileReferenceSchema>;

export const SymlinkSchema = z
  .object({
    kind: z.literal('symlink').meta({ description: 'Always `symlink`.' }),
    ...fileItemFields(SymlinkIdSchema, {
      noun: 'symlink',
      updatedAt: 'When the symlink was last renamed, moved or redirected.',
    }),
    linkTarget: z.string().min(1).meta({
      description: 'Target path relative to the symlink’s folder, such as `../guides/setup.md`.',
    }),
    resolved: FileReferenceSchema.nullable().meta({
      description:
        'Current document, asset or folder at the end of the symlink chain. Resolved on each read. Returns `null` for missing targets, symlink loops or a change in target type.',
    }),
  })
  .meta({
    id: 'Symlink',
    description: 'Symbolic link to another path in the same brain.',
  });
export type SymlinkItem = z.infer<typeof SymlinkSchema>;

const regularEntries = [DocumentSchema, AssetSchema, FolderSchema] as const;

export const FileEntrySchema = responseUnion(
  z.discriminatedUnion('kind', [...regularEntries, SymlinkSchema]),
  {
    id: 'FileEntry',
    description:
      'Document, asset, folder or symlink. Use `kind` to identify its type. Each entry matches the response from its individual endpoint.',
  },
);
export type FileEntry = z.infer<typeof FileEntrySchema>;
export type ListedFile = Exclude<FileEntry, UnknownVariant>;
export type KnownFileEntry = z.input<typeof FileEntrySchema>;

const historyBytesField = {
  historyBytes: z.number().int().nonnegative().meta({
    description:
      'Bytes the brain keeps beyond the current file: a document’s edit history or an asset’s earlier versions. Only file listings carry it; `0` for an upload in progress.',
  }),
};

const FileListDocumentSchema = DocumentSchema.extend(historyBytesField).meta({
  id: 'FileListDocument',
  description: 'Document as `brains_files_list` lists it: `Document` plus `historyBytes`.',
});

const FileListAssetSchema = AssetSchema.extend(historyBytesField).meta({
  id: 'FileListAsset',
  description: 'Asset as `brains_files_list` lists it: `Asset` plus `historyBytes`.',
});

const fileListEntries = [FileListDocumentSchema, FileListAssetSchema, FolderSchema] as const;

export const FileListEntrySchema = responseUnion(
  z.discriminatedUnion('kind', [...fileListEntries, SymlinkSchema]),
  {
    id: 'FileListEntry',
    description:
      'Document, asset, folder or symlink. Use `kind` to identify its type. Each entry matches the response from its individual endpoint, and documents and assets add `historyBytes`.',
  },
);
export type FileListEntry = z.infer<typeof FileListEntrySchema>;
export type KnownFileListEntry = z.input<typeof FileListEntrySchema>;

export const FilePageSchema = z
  .strictObject({
    items: z
      .array(FileListEntrySchema)
      .meta({ description: 'Entries on this page, in the requested order.' }),
    nextCursor: z.string().nullable().meta({
      description:
        'Pass as `cursor` with the same filters, sorting, `group` and `includeDownloadLink`. The last page returns `null`.',
    }),
    totalCount: ListTotalCountSchema,
    folderRevision: z.string().min(1).nullable().meta({
      description:
        'Revision of this folder only. Compare it for equality with `brains_folders_revisions_get` to detect changes. It cannot serve as an `ETag`. Returns `null` for `recursive=true`.',
    }),
  })
  .meta({
    id: 'FilePage',
    description: 'One page of file and folder entries.',
  });
export type FilePage = z.infer<typeof FilePageSchema>;
export type KnownFilePage = z.input<typeof FilePageSchema>;

const DecodedUnknownVariantSchema = z.strictObject({
  kind: z.literal(UNKNOWN_KIND),
  raw: z.looseObject({ kind: z.string() }),
});

const DecodedSymlinkSchema = SymlinkSchema.extend({
  resolved: SymlinkSchema.shape.resolved.or(DecodedUnknownVariantSchema),
});

export const DecodedFilePageSchema = FilePageSchema.extend({
  items: z.array(
    z.discriminatedUnion('kind', [
      ...regularEntries,
      DecodedSymlinkSchema,
      DecodedUnknownVariantSchema,
    ]),
  ),
});

export const FolderRevisionsSchema = z
  .strictObject({
    items: z
      .array(
        z.strictObject({
          folderId: FolderIdSchema,
          revision: z.string().min(1).nullable().meta({
            description:
              'Current `folderRevision` from the folder listing, or `null` if the folder no longer exists.',
          }),
        }),
      )
      .meta({ description: 'One entry per requested folder, in request order.' }),
  })
  .meta({
    id: 'FolderRevisions',
    description: 'Current revisions of the requested folders.',
  });
export type FolderRevisions = z.infer<typeof FolderRevisionsSchema>;
