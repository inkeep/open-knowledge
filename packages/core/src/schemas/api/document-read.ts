import * as z from 'zod';
import { INLINE_ASSET_MEDIA_KINDS, type InlineAssetMediaKind } from '../../constants/upload.ts';
import { DocumentCapabilitiesSchema } from '../../public-api/capabilities.ts';
import { StableDocumentIdSchema } from '../../public-api/file-entry.ts';
import { ListTotalCountSchema } from '../../public-api/list-count.ts';
import { idFormsDescription } from '../../public-api/resource-id-descriptions.ts';
import { readSnakeCaseEnumValue, responseEnum } from '../../public-api/response-enum.ts';
import { responseUnion } from '../../public-api/response-union.ts';
import { NextCursorSchema } from '../../public-api/schemas.ts';
import { ResourceIdSchemas } from '../../resource-ids.ts';
import type { BrokenLinkReason } from './agent-write.ts';
import { type Hyphenated, hyphenated } from './earlier-spellings.ts';
import { FolderIdSchema, fileItemFields } from './file-item-fields.ts';
import { UPLOAD_LISTING_STATES } from './upload-state.ts';
import { DOCUMENT_VERSION_RE } from './version-id.ts';

export const LifecycleStatusSchema = z
  .object({
    status: z.string().min(1).meta({
      description:
        'Document status. Local servers return `conflict`, `renamed` or `deleted-upstream`. Other values are possible.',
    }),
    reason: z.string().meta({
      description:
        'Reason for the status, such as `merge-conflict` for `conflict`. Empty if there is no reason.',
    }),
  })
  .loose();
export type LifecycleStatus = z.infer<typeof LifecycleStatusSchema>;

export const DOCUMENT_TITLE_MAX_LENGTH = 4096;

const DocumentTitleSchema = z.string().max(DOCUMENT_TITLE_MAX_LENGTH).meta({
  description:
    'Display title. For a Markdown document, OpenKnowledge uses the frontmatter `title`, then the first heading, then the document name. Changes can take about 20 seconds to appear.',
});

export const DOCUMENT_TYPES = ['markdown', 'text'] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export const DocumentSchema = z
  .object({
    kind: z.literal('document').meta({ description: 'Always `document`.' }),
    ...fileItemFields(StableDocumentIdSchema, {
      noun: 'document',
      updatedAt: 'When the document last changed.',
    }),
    title: DocumentTitleSchema,
    documentType: responseEnum(DOCUMENT_TYPES, {
      description:
        'Markdown documents use `markdown`. Editable text files such as `config.yaml` use `text`. Get the file extension from `path`. Treat unknown types as `text`.',
    }),
    size: z.number().int().nonnegative().meta({
      description:
        'Size of the stored source in bytes. Changes can take about 20 seconds to appear.',
    }),
    version: z.string().regex(DOCUMENT_VERSION_RE).meta({
      description:
        "Current version in the document's history, in `<epoch>.<seq>` format. Compare versions only for equality. Use the document's `etag` for `ifMatch`.",
    }),
    executable: z.boolean().meta({
      description:
        'Whether the document is executable. Only sync with a linked folder can change this flag.',
    }),
    capabilities: DocumentCapabilitiesSchema.optional().meta({
      'x-openknowledge-omitted-when': 'not_supported',
      description:
        'What you can do with this document and why not; a document share alone allows viewing (`document_share_only`). Cloud sends it on document reads, writes and `brains_documentShares_list` entries; local servers, file lists and upload answers omit it.',
    }),
  })
  .meta({
    id: 'Document',
    description: 'Document metadata without the source text.',
  });
export type DocumentItem = z.infer<typeof DocumentSchema>;

export const DocumentEtagSchema = z.string().min(1).max(128).meta({
  description:
    "Quoted tag for the document's source, including frontmatter. The tag changes when the text changes or another document replaces it, even if the text is identical. Compare tags only for equality.",
});

export const DocumentContentSchema = z
  .object({
    document: DocumentSchema,
    content: z.string().meta({
      description: 'Full document source, including frontmatter.',
    }),
    etag: DocumentEtagSchema.meta({
      description:
        "Pass this tag as `ifMatch` to edit the document only if its content hasn't changed since this read.",
    }),
  })
  .meta({
    id: 'DocumentContent',
    description:
      'Current document source and metadata. After an edit, `document.size`, `document.version` and `document.updatedAt` can take about 20 seconds to update. Until then, `document.size` may differ from the byte length of `content`.',
  });
export type DocumentContent = z.infer<typeof DocumentContentSchema>;

const ASSET_SCAN_VERDICTS = ['not_scanned', 'flagged'] as const;
export type AssetScanVerdict = (typeof ASSET_SCAN_VERDICTS)[number];

export type StoredAssetScanVerdict = Hyphenated<AssetScanVerdict>;

export function publishedScanVerdict(stored: string): AssetScanVerdict {
  return readSnakeCaseEnumValue(ASSET_SCAN_VERDICTS, stored) ?? 'flagged';
}

export const STORED_FILE_REASONS = [
  'over_edit_limit',
  'not_utf8',
  'svg',
  'protected_location',
  'conversion_failed',
  'retained_as_asset',
] as const;

export const StoredFileReasonSchema = z.enum(STORED_FILE_REASONS).meta({
  description: 'Why OpenKnowledge stores this file as a read-only asset.',
});
export type StoredFileReason = z.infer<typeof StoredFileReasonSchema>;

export const StoredFileReasonInputSchema = z.preprocess<
  unknown,
  typeof StoredFileReasonSchema,
  | StoredFileReason
  | Hyphenated<StoredFileReason>
  | 'retained-as-file'
  | 'retained_as_file'
  | 'page-collision'
  | 'page_collision'
>((value) => publishedStoredFileReason(value) ?? value, StoredFileReasonSchema);

export function storedFileReasonSpelling(reason: StoredFileReason) {
  return reason === 'retained_as_asset' ? 'retained-as-file' : hyphenated(reason);
}

export function publishedStoredFileReason(stored: unknown): StoredFileReason | undefined {
  if (
    stored === 'retained-as-file' ||
    stored === 'retained_as_file' ||
    stored === 'page-collision' ||
    stored === 'page_collision'
  ) {
    return 'retained_as_asset';
  }
  return readSnakeCaseEnumValue(STORED_FILE_REASONS, stored);
}

export function knownStoredFileReason(reason: string | undefined): StoredFileReason | undefined {
  return STORED_FILE_REASONS.find((known) => known === reason);
}

const DOCUMENT_REFERENCE_KINDS = ['document', 'asset', 'folder', 'file', 'symlink'] as const;
export type DocumentReferenceKind = (typeof DOCUMENT_REFERENCE_KINDS)[number];

function knownDocumentReferenceKind(kind: string): DocumentReferenceKind | undefined {
  return DOCUMENT_REFERENCE_KINDS.find((known) => known === kind);
}

export function listedDocumentReferenceKind(kind: string): DocumentReferenceKind {
  return knownDocumentReferenceKind(kind) ?? 'file';
}

export const SYMLINK_TARGET_KINDS = ['folder', 'document', 'asset', 'unknown'] as const;

export function knownAssetMediaKind(
  mediaKind: string | null | undefined,
): InlineAssetMediaKind | null {
  return INLINE_ASSET_MEDIA_KINDS.find((known) => known === mediaKind) ?? null;
}

const DocumentEntrySchema = z
  .object({
    kind: responseEnum(DOCUMENT_REFERENCE_KINDS, {
      description:
        'Type of entry. Treat unknown values as `file`.\n\n- `document` is a Markdown, MDX or editable text file. This is the default.\n- `folder` is a directory.\n- `asset` is a file other than a document.\n- `file` is an unlinked, non-document file in the local `tree` view.\n- `symlink` points to another path in the same brain in the `tree` view.',
    }).default('document'),
    documentPath: z.string().min(1).optional().meta({
      description:
        'Full document path relative to the brain root, including any file extension. Local servers may also return this field for assets and files.',
    }),
    docExt: z.string().default('.md').meta({
      description:
        'Markdown document extension (`.md` or `.mdx`). Defaults to `.md`. Text documents use an empty string because `documentPath` includes the extension. Ignore this field for folders and use `assetExt` for assets and files.',
    }),
    docId: z.string().min(1).optional().meta({
      description:
        'Document ID. It matches `docId` in the document metadata and stays the same after a rename. Servers that store IDs include it in `tree` results, including `files` requests that return a tree.',
    }),
    size: z.number().int().nonnegative().optional().meta({
      description: 'Size in bytes, if known. Folders report `0` or omit this field.',
    }),
    isSymlink: z.boolean().default(false).meta({
      description:
        'Whether the local server followed a symbolic link to this entry. Defaults to `false`.',
    }),
    targetPath: z.string().nullable().default(null).meta({
      description:
        "Resolved path relative to the brain root, or `null` if the server didn't follow a symbolic link.",
    }),
    path: z.string().min(1).meta({
      description:
        'Path relative to the brain root, including the extension. For example, page `guides/setup` has path `guides/setup.md` and text document `tool.py` keeps its extension.',
    }),
    symlinkTarget: z.string().min(1).optional().meta({
      description:
        'Target path as written in the symbolic link, relative to the folder containing the link.',
    }),
    symlinkTargetKind: responseEnum(SYMLINK_TARGET_KINDS, {
      description:
        "Current type of the symbolic link's target. `unknown` means the target is missing or the link can't be followed. Treat unrecognized values as `asset`.",
    }).optional(),
    symlinkBroken: z.boolean().optional().meta({
      description:
        'Whether the symbolic link is broken. The target may be missing, the links may form a loop or the target may have changed type.',
    }),
    assetExt: z.string().optional().meta({
      description:
        "File extension. Always present for assets and empty for files without an extension. Some servers and views include the leading dot. Ignore it when comparing extensions. Use `assetClass` for the type detected from the file's contents.",
    }),
    assetClass: z.string().min(1).optional().meta({
      description:
        'File type detected from the contents. Usually a known extension, `text` for other UTF-8 files or `generic` otherwise. Skill companion files use `skillfile`. Other values are possible. Servers with an asset registry set this field after upload.',
    }),
    assetReason: responseEnum(STORED_FILE_REASONS, {
      description:
        "Why OpenKnowledge stores this file as a read-only asset. Treat the file as read-only even if you don't recognize the reason.",
    }).optional(),
    executable: z.boolean().optional().meta({
      description:
        'Whether the file is executable. Only sync with a linked folder can change this flag. Cloud and other servers with an asset registry include it for all completed assets and for executable documents.',
    }),
    scanVerdict: responseEnum(ASSET_SCAN_VERDICTS, {
      description:
        'Malware scan result. `not_scanned` means no scan has run. `flagged` means the file may be harmful. Treat unknown values as `flagged`. Cloud and other servers with an asset registry include this field after upload.',
    }).optional(),
    mediaKind: responseEnum(INLINE_ASSET_MEDIA_KINDS).nullable().optional().meta({
      description:
        'Editor preview type for an asset. The editor uses `assetClass` and the filename when available, or the extension alone otherwise.\n\n- `image`, `video`, `audio` and `pdf` identify media previews.\n- `text` covers text and code files.\n- `mermaid` and `excalidraw` identify Mermaid diagrams and Excalidraw drawings.\n- `null` means no preview is available, as for HEIC, HEIF and TIFF images. Treat unknown values as `null`.',
    }),
    referencedBy: z.array(z.string().min(1)).optional().meta({
      description: "Always `[]` for assets. Listings don't include references from documents.",
    }),
    hasChildren: z.boolean().optional().meta({
      description:
        'Whether the folder contains any items. Included for folders in non-recursive listings and optional otherwise.',
    }),
    assetId: z.string().min(1).optional().meta({
      description:
        'ID of the stored asset on Cloud or another server with an asset registry. Omitted while `state` is present.',
    }),
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional()
      .meta({
        description:
          'SHA-256 digest of the stored file in lowercase hexadecimal, if available. Omitted while `state` is present.',
      }),
    etag: z.string().min(1).optional().meta({
      description:
        "Cloud ETag for the asset. It changes when the content changes, even if the size stays the same. Don't parse it.",
    }),
    changeKey: z.string().min(1).optional().meta({
      description:
        "Local version key based on file metadata. It changes when the file changes. Don't parse it.",
    }),
    state: responseEnum(UPLOAD_LISTING_STATES, {
      description:
        '`uploading` means the upload is in progress. `incomplete` means it stopped before completion. Treat unknown values as `uploading`. Omitted after a successful upload.',
    }).optional(),
    title: z
      .string()
      .max(DOCUMENT_TITLE_MAX_LENGTH)
      .optional()
      .meta({ description: 'Display title of a document.' }),
    icon: z.string().min(1).max(2048).optional().meta({ description: 'Icon of a document.' }),
    revision: z
      .string()
      .min(1)
      .optional()
      .meta({ description: 'Stored document revision, if available.' }),
  })
  .loose()
  .superRefine((entry, context) => {
    const kind = knownDocumentReferenceKind(entry.kind);
    if (kind === undefined) return;
    const check = (holds: boolean, message: string) => {
      if (!holds) context.addIssue({ code: 'custom', input: entry, message });
    };
    check(
      entry.state === undefined ||
        (kind === 'asset' &&
          entry.sha256 === undefined &&
          entry.etag === undefined &&
          entry.assetClass === undefined &&
          entry.assetReason === undefined &&
          entry.executable === undefined &&
          entry.scanVerdict === undefined),
      'an upload state belongs only on an asset entry, which then carries no digest, class, executable bit or scan verdict',
    );
    check(
      kind === 'asset' ||
        (entry.assetClass === undefined &&
          entry.assetReason === undefined &&
          entry.scanVerdict === undefined &&
          (kind === 'document' || entry.executable === undefined)),
      'an asset class or scan verdict belongs only on an asset entry, and an executable bit only on an asset or document entry',
    );
    check(
      kind === 'symlink'
        ? entry.symlinkTarget !== undefined &&
            entry.symlinkTargetKind !== undefined &&
            entry.symlinkBroken !== undefined
        : entry.symlinkTarget === undefined &&
            entry.symlinkTargetKind === undefined &&
            entry.symlinkBroken === undefined,
      'a symlink entry carries its target, target kind and broken flag, and no other kind carries them',
    );
    const carriesFieldsOfKind = () => {
      switch (kind) {
        case 'document':
          return (
            entry.documentPath !== undefined &&
            entry.assetExt === undefined &&
            entry.mediaKind === undefined &&
            entry.referencedBy === undefined &&
            entry.hasChildren === undefined
          );
        case 'folder':
          return (
            entry.documentPath === undefined &&
            entry.assetExt === undefined &&
            entry.mediaKind === undefined &&
            entry.referencedBy === undefined
          );
        case 'file':
          return (
            entry.mediaKind === undefined &&
            entry.referencedBy === undefined &&
            entry.hasChildren === undefined
          );
        case 'symlink':
          return (
            entry.documentPath === undefined &&
            entry.assetExt === undefined &&
            entry.mediaKind === undefined &&
            entry.referencedBy === undefined &&
            entry.hasChildren === undefined
          );
        case 'asset':
          return (
            entry.assetExt !== undefined &&
            entry.referencedBy !== undefined &&
            entry.hasChildren === undefined
          );
      }
    };
    check(
      carriesFieldsOfKind(),
      'document/asset/folder/file/symlink kind must match its required fields (document → documentPath+path; asset → path+assetExt+referencedBy; folder → path only, no documentPath; file → path, no mediaKind/referencedBy/hasChildren; symlink → path only, no documentPath)',
    );
  });

export const DocumentListEntrySchema = DocumentEntrySchema.safeExtend({
  folderId: FolderIdSchema.min(1).optional(),
  modified: z.string().min(1).optional(),
});
export type DocumentListEntry = z.infer<typeof DocumentListEntrySchema>;
export type KnownDocumentListEntry = z.input<typeof DocumentListEntrySchema> & DocumentListEntry;

function listedTime(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export function documentListEntryOf({
  updatedAt,
  modified,
  ...entry
}: DocumentListEntry & { readonly updatedAt?: unknown }): DocumentListEntry {
  const time = listedTime(updatedAt) ?? listedTime(modified);
  return time === undefined ? entry : { ...entry, modified: time };
}

export const LinkedDocumentPathSchema = z.string().min(1).meta({
  description:
    'Document path relative to the brain root, including the extension, such as `guides/setup.md`. Use `id` to track the document across renames and moves.',
});

export const LinkTargetSchema = z.string().min(1).meta({
  description:
    "For missing documents, wiki links keep their written target. Markdown links keep extensions and resolve from the linking document's folder or, with a leading `/`, the brain root.",
});

const DocumentLinkTargetSchema = z.string().min(1).meta({
  description:
    'Full path of the linked document, such as `guides/setup.md`, `config.yaml` or `Makefile`.',
});

const LinkAnchorSchema = z.string().nullable().meta({
  description: 'Heading anchor without the `#`, or `null` if the link has no anchor.',
});

export const LinkTitleSchema = z.string().meta({ description: 'Display title of the document.' });

export const LinkedFolderPathSchema = z.string().min(1).meta({
  description: 'Folder path relative to the brain root.',
});

export const LinkedDocumentFields = {
  id: StableDocumentIdSchema,
  path: LinkedDocumentPathSchema,
  title: LinkTitleSchema,
} as const;

export const LINK_ROW_KINDS_DESCRIPTION =
  'The `kind` field is `document`, `missing_document`, `folder` or `external`. Future replies may include new kinds.';

export const BacklinkEntrySchema = z
  .object({ ...LinkedDocumentFields, anchor: LinkAnchorSchema })
  .loose();
export type BacklinkEntry = z.infer<typeof BacklinkEntrySchema>;

export const LINK_UNINDEXED_DOCUMENTS_MAX = 20;

export const UnindexedDocumentSchema = z
  .object({ id: StableDocumentIdSchema, path: LinkedDocumentPathSchema })
  .loose();
export type UnindexedDocument = z.infer<typeof UnindexedDocumentSchema>;

export const BacklinksSuccessSchema = z
  .object({
    items: z.array(BacklinkEntrySchema).meta({
      description: 'Documents that link to this document. Each appears once.',
    }),
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
    unindexedDocuments: z.array(UnindexedDocumentSchema).meta({
      description: `Up to ${LINK_UNINDEXED_DOCUMENTS_MAX} documents whose links OpenKnowledge couldn't index after repeated attempts. Check these documents for links before you delete, move or rename this document. An empty list means no indexing failures. It doesn't guarantee that \`items\` includes every backlink.`,
    }),
    unindexedDocumentCount: z.number().int().nonnegative().meta({
      description:
        "Total number of documents whose links OpenKnowledge couldn't index. If this exceeds the length of `unindexedDocuments`, also search the brain's text for links to this document before deleting, moving or renaming it.",
    }),
  })
  .loose();
export type BacklinksSuccess = z.infer<typeof BacklinksSuccessSchema>;

export const BacklinkCountsSuccessSchema = z
  .object({
    counts: z.record(z.string().min(1), z.number().int().nonnegative()).meta({
      description:
        'Number of documents linking to each requested path. Paths without a current document are omitted.',
    }),
  })
  .loose();
export type BacklinkCountsSuccess = z.infer<typeof BacklinkCountsSuccessSchema>;

export const ResolvedDocumentLinkFields = {
  kind: z.literal('document').meta({ description: 'The target document exists in the brain.' }),
  target: DocumentLinkTargetSchema,
  ...LinkedDocumentFields,
} as const;

export const MissingDocumentLinkFields = {
  kind: z.literal('missing_document').meta({
    description: 'The target document is missing from the brain.',
  }),
  target: LinkTargetSchema,
} as const;

export const FolderLinkFields = {
  kind: z.literal('folder').meta({ description: 'The target is a folder in the brain.' }),
  target: z.string().min(1).meta({ description: 'The link target that resolved to the folder.' }),
  path: LinkedFolderPathSchema,
} as const;

export const ForwardLinkResolvedDocumentSchema = z
  .object({
    ...ResolvedDocumentLinkFields,
    anchor: LinkAnchorSchema,
    sourceLinks: z
      .array(
        z.looseObject({
          form: responseEnum(['wiki', 'markdown'], {
            description:
              'Link syntax in the source document. Ignore references with an unknown form.',
          }),
          text: z.string().min(1).meta({
            description:
              'Wiki target without its alias or heading, or the Markdown destination as written.',
          }),
        }),
      )
      .optional()
      .meta({
        description:
          'Distinct links in the source that resolve to this document. Included when `includeSourceLinks` is true.',
      }),
  })
  .loose()
  .meta({
    id: 'DocumentForwardLink',
    description: 'A link to a document in the brain.',
  });
export type ForwardLinkResolvedDocument = z.infer<typeof ForwardLinkResolvedDocumentSchema>;

export const ForwardLinkMissingDocumentSchema = z
  .object({ ...MissingDocumentLinkFields, anchor: LinkAnchorSchema })
  .loose()
  .meta({
    id: 'MissingDocumentForwardLink',
    description: 'A link to a missing document.',
  });
export type ForwardLinkMissingDocument = z.infer<typeof ForwardLinkMissingDocumentSchema>;

export const ForwardLinkFolderSchema = z.object(FolderLinkFields).loose().meta({
  id: 'FolderForwardLink',
  description: 'A link to a folder in the brain.',
});
export type ForwardLinkFolder = z.infer<typeof ForwardLinkFolderSchema>;

export const ForwardLinkExternalSchema = z
  .object({
    kind: z.literal('external').meta({ description: 'The target is a URL outside the brain.' }),
    url: z.string().min(1).meta({ description: 'The URL the link points at.' }),
    title: z.string().meta({ description: 'Link text, or the URL when the link has none.' }),
  })
  .loose()
  .meta({
    id: 'ExternalForwardLink',
    description: 'A link to a URL outside the brain.',
  });
export type ForwardLinkExternal = z.infer<typeof ForwardLinkExternalSchema>;

export const ForwardLinkEntrySchema = responseUnion(
  z.discriminatedUnion('kind', [
    ForwardLinkResolvedDocumentSchema,
    ForwardLinkMissingDocumentSchema,
    ForwardLinkFolderSchema,
    ForwardLinkExternalSchema,
  ]),
  {
    id: 'ForwardLink',
    description:
      'A link from the document to a document, a missing document, a folder or a URL outside the brain. `kind` says which.',
  },
);
export type ForwardLinkEntry = z.infer<typeof ForwardLinkEntrySchema>;
export type KnownForwardLinkEntry = z.input<typeof ForwardLinkEntrySchema>;

export const ASSET_REFERENCE_ROLES = ['image', 'link'] as const;
export type AssetReferenceRole = (typeof ASSET_REFERENCE_ROLES)[number];

export const UNRESOLVED_ASSET_REASONS = [
  'no_such_asset',
  'unresolvable',
  'excluded',
] as const satisfies readonly BrokenLinkReason[];
export type UnresolvedAssetReason = (typeof UNRESOLVED_ASSET_REASONS)[number];

export const ForwardLinkAssetReferenceSchema = z
  .object({
    role: responseEnum(ASSET_REFERENCE_ROLES, {
      description:
        '`image` marks an embed, as in `![](x.png)`. `link` marks a regular link, as in `[x](x.png)`. Treat unknown values as `link`.',
    }),
    line: z.number().int().nonnegative().meta({
      description: 'Line number in the document source, starting at 0.',
    }),
    column: z.number().int().nonnegative().meta({
      description: 'Column number within the line, starting at 0.',
    }),
  })
  .loose()
  .meta({ id: 'AssetReference', description: 'One occurrence of an asset in a document.' });
export type ForwardLinkAssetReference = z.infer<typeof ForwardLinkAssetReferenceSchema>;

const AssetReferencesSchema = z.array(ForwardLinkAssetReferenceSchema).min(1).meta({
  description: 'All references to the asset in document order.',
});

const AssetTargetSchema = z.string().meta({
  description: 'Asset target from the document, resolved relative to its folder when possible.',
});

const AssetPathSchema = z.string().min(1).meta({ description: 'Brain-relative path of the file.' });

const UnresolvedAssetReasonSchema = responseEnum(UNRESOLVED_ASSET_REASONS, {
  description:
    "Why the asset is unavailable: `excluded` (an ignore file excludes it), `no_such_asset` (missing or not servable, such as outside the brain's folder) or `unresolvable` (not a valid path). Treat unknown values as `unresolvable`.",
});

export const ForwardLinkResolvedAssetSchema = z
  .object({
    kind: z.literal('resolved').meta({ description: 'The brain has a record of this file.' }),
    target: AssetTargetSchema,
    id: z.union([ResourceIdSchemas.asset, ResourceIdSchemas.document]).meta({
      description: `ID of the referenced asset or text document. ${idFormsDescription('asset', 'document')}`,
    }),
    path: AssetPathSchema,
    references: AssetReferencesSchema,
  })
  .loose()
  .meta({
    id: 'ResolvedForwardLinkAsset',
    description: 'A file with an ID in the brain.',
  });
export type ForwardLinkResolvedAsset = z.infer<typeof ForwardLinkResolvedAssetSchema>;

export const ForwardLinkUntrackedAssetSchema = z
  .object({
    kind: z.literal('untracked').meta({
      description: 'The file exists but the brain has no record of it.',
    }),
    target: AssetTargetSchema,
    path: AssetPathSchema,
    references: AssetReferencesSchema,
  })
  .loose()
  .meta({
    id: 'UntrackedForwardLinkAsset',
    description: 'An existing file without an ID in the brain.',
  });
export type ForwardLinkUntrackedAsset = z.infer<typeof ForwardLinkUntrackedAssetSchema>;

export const ForwardLinkMissingAssetSchema = z
  .object({
    kind: z.literal('missing').meta({ description: "The brain can't serve this file." }),
    target: AssetTargetSchema,
    reason: UnresolvedAssetReasonSchema,
    references: AssetReferencesSchema,
  })
  .loose()
  .meta({
    id: 'MissingForwardLinkAsset',
    description: 'A reference to an unavailable file.',
  });
export type ForwardLinkMissingAsset = z.infer<typeof ForwardLinkMissingAssetSchema>;

export const ForwardLinkUnresolvableAssetSchema = z
  .object({
    kind: z.literal('unresolvable').meta({
      description: "The target isn't a valid path in the brain.",
    }),
    target: AssetTargetSchema,
    reason: UnresolvedAssetReasonSchema,
    references: AssetReferencesSchema,
  })
  .loose()
  .meta({
    id: 'UnresolvableForwardLinkAsset',
    description: 'A file reference with an invalid target path.',
  });
export type ForwardLinkUnresolvableAsset = z.infer<typeof ForwardLinkUnresolvableAssetSchema>;

export const ForwardLinkAssetSchema = responseUnion(
  z.discriminatedUnion('kind', [
    ForwardLinkResolvedAssetSchema,
    ForwardLinkUntrackedAssetSchema,
    ForwardLinkMissingAssetSchema,
    ForwardLinkUnresolvableAssetSchema,
  ]),
  {
    id: 'ForwardLinkAsset',
    description:
      'A file the document references, which is resolved, untracked, missing or unresolvable. `kind` says which.',
  },
);
export type ForwardLinkAsset = z.infer<typeof ForwardLinkAssetSchema>;

export const ForwardLinksSuccessSchema = z
  .object({
    items: z.array(ForwardLinkEntrySchema).meta({
      description: `Documents and folders sorted by target, followed by external links sorted by URL. Each target or URL appears once. ${LINK_ROW_KINDS_DESCRIPTION}`,
    }),
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
    assets: z.array(ForwardLinkAssetSchema).optional().meta({
      description:
        'Referenced files: `resolved` with `id`, `untracked` with only `path`, `missing` with `reason`, or `unresolvable`. Only on the first page with brain-wide access and a ready file index. Empty until Cloud stores a document copy.',
      'x-openknowledge-omitted-when': 'not_applicable',
    }),
  })
  .loose();
export type ForwardLinksSuccess = z.infer<typeof ForwardLinksSuccessSchema>;
export type KnownForwardLinksSuccess = z.input<typeof ForwardLinksSuccessSchema>;

const GraphNodeKeySchema = z.string().min(1).meta({
  description: "Node key used in the `from` and `to` fields of `links`. Don't parse it.",
});

export const LinkGraphResolvedDocumentNodeSchema = z
  .object({
    key: GraphNodeKeySchema,
    ...ResolvedDocumentLinkFields,
    anchor: LinkAnchorSchema,
    cluster: z.string().nullable().meta({
      description: 'Document frontmatter `cluster` value, or `null` if unset.',
    }),
    category: z.string().nullable().meta({
      description: 'Document frontmatter `category` value, or `null` if unset.',
    }),
    tags: z.array(z.string()).meta({
      description: 'The document’s frontmatter tags, `[]` when it has none.',
    }),
    managed: z.boolean().meta({
      description: 'Whether OpenKnowledge installs and updates this skill file automatically.',
    }),
  })
  .loose()
  .meta({
    id: 'DocumentLinkGraphNode',
    description: 'A graph node for a document in the brain.',
  });
export type LinkGraphResolvedDocumentNode = z.infer<typeof LinkGraphResolvedDocumentNodeSchema>;

export const LinkGraphMissingDocumentNodeSchema = z
  .object({ key: GraphNodeKeySchema, ...MissingDocumentLinkFields })
  .loose()
  .meta({
    id: 'MissingDocumentLinkGraphNode',
    description: 'A graph node for a missing document.',
  });
export type LinkGraphMissingDocumentNode = z.infer<typeof LinkGraphMissingDocumentNodeSchema>;

export const LinkGraphFolderNodeSchema = z
  .object({ key: GraphNodeKeySchema, ...FolderLinkFields })
  .loose()
  .meta({
    id: 'FolderLinkGraphNode',
    description: 'A graph node for a linked folder.',
  });
export type LinkGraphFolderNode = z.infer<typeof LinkGraphFolderNodeSchema>;

export const LinkGraphExternalNodeSchema = z
  .object({
    key: GraphNodeKeySchema,
    kind: z.literal('external').meta({ description: 'The target is a URL outside the brain.' }),
    url: z.string().min(1).meta({ description: 'The URL the links point at.' }),
    title: z.string().meta({ description: 'Link text, or the URL when the link has none.' }),
  })
  .loose()
  .meta({
    id: 'ExternalLinkGraphNode',
    description: 'A graph node for a URL outside the brain.',
  });
export type LinkGraphExternalNode = z.infer<typeof LinkGraphExternalNodeSchema>;

export const LinkGraphNodeSchema = responseUnion(
  z.discriminatedUnion('kind', [
    LinkGraphResolvedDocumentNodeSchema,
    LinkGraphMissingDocumentNodeSchema,
    LinkGraphFolderNodeSchema,
    LinkGraphExternalNodeSchema,
  ]),
  {
    id: 'LinkGraphNode',
    description:
      'A graph node for a document, a missing document, a folder or a URL outside the brain. `kind` says which.',
  },
);
export type LinkGraphNode = z.infer<typeof LinkGraphNodeSchema>;
export type KnownLinkGraphNode = z.input<typeof LinkGraphNodeSchema>;

export const LinkGraphEdgeSchema = z
  .object({
    from: z.string().min(1).meta({ description: 'Key of the linking node.' }),
    to: z.string().min(1).meta({ description: 'Key of the linked node.' }),
  })
  .loose();
export type LinkGraphEdge = z.infer<typeof LinkGraphEdgeSchema>;

export const LINK_GRAPH_MAX_NODES = 10_000;

export const LinkGraphSuccessSchema = z
  .object({
    nodes: z.array(LinkGraphNodeSchema).meta({
      description: `Linked documents, folders and external links in the graph. ${LINK_ROW_KINDS_DESCRIPTION}`,
    }),
    links: z.array(LinkGraphEdgeSchema).meta({
      description: 'Links between nodes, identified by their source and target keys.',
    }),
    truncated: z.boolean().meta({
      description: `True if the response reached the limit of ${LINK_GRAPH_MAX_NODES} nodes and more nodes exist.`,
    }),
  })
  .loose();
export type LinkGraphSuccess = z.infer<typeof LinkGraphSuccessSchema>;
export type KnownLinkGraphSuccess = z.input<typeof LinkGraphSuccessSchema>;

export const DOCUMENT_REFRESH_MAX_DOCS = 64;

export const DocumentRefreshRequestSchema = z
  .object({
    paths: z.array(z.string().min(1).max(4096)).min(1).max(DOCUMENT_REFRESH_MAX_DOCS).meta({
      description:
        'Full paths of the documents to check, such as `notes/plan.md` or `config.yaml`. Paths that name no document are skipped.',
    }),
  })
  .loose();
export type DocumentRefreshRequest = z.infer<typeof DocumentRefreshRequestSchema>;

export const DocumentRefreshSuccessSchema = z
  .object({
    found: z.number().int().nonnegative(),
  })
  .loose();
export type DocumentRefreshSuccess = z.infer<typeof DocumentRefreshSuccessSchema>;
