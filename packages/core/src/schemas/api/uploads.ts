import * as z from 'zod';
import { STORAGE_LIMIT_REACHED_MESSAGES } from '../../constants/cloud.ts';
import { CLOUD_UPLOAD_MAX_CONCURRENT_PARTS } from '../../constants/upload.ts';
import { isPublicApiAnswerObject } from '../../public-api/answer.ts';
import { BrainAuthorizationRefusalSchema } from '../../public-api/brain-content-schemas.ts';
import { brainRefusalReasons, STORAGE_REFUSAL_REASONS } from '../../public-api/capabilities.ts';
import { FolderSyncUploadAssociationSchema } from '../../public-api/folder-sync-ids.ts';
import { storedAssetDigest } from '../../public-api/folder-sync-spellings.ts';
import { ListTotalCountSchema } from '../../public-api/list-count.ts';
import { REFERENCE_WITHHELD } from '../../public-api/reference-withheld.ts';
import { idFormsDescription } from '../../public-api/resource-id-descriptions.ts';
import { closedResponseEnum, responseEnum } from '../../public-api/response-enum.ts';
import { closedResponseUnion } from '../../public-api/response-union.ts';
import { UserSchema } from '../../public-api/schemas.ts';
import { warningsField } from '../../public-api/warnings.ts';
import { RequestIdSchema, ResourceIdSchemas } from '../../resource-ids.ts';
import { DescribedProblemDetailsSchema, type ProblemType } from './_envelope.ts';
import { DocumentSchema, StoredFileReasonSchema } from './document-read.ts';
import { StrongEtagSchema } from './etag.ts';
import { parentBrainId } from './file-item-fields.ts';
import { AssetSchema } from './file-items.ts';
import {
  BRAIN_BUSY_REASONS,
  UPLOAD_DISCARD_CAUSES,
  UPLOAD_NAME_REASONS,
  type UploadChannel,
  UploadChannelSchema,
  UploadEndReasonSchema,
  type UploadIntake,
  type UploadPlacement,
  UploadPlacementSchema,
  UploadStateSchema,
} from './upload-state.ts';

const SHA256_HEX = /^[0-9a-f]{64}$/;

export const UploadSha256Schema = z.string().regex(SHA256_HEX, 'expected 64 lowercase hex digits');

const PositiveInt = z.number().int().positive();
const NonNegativeInt = z.number().int().nonnegative();

export {
  hashedUploadCreate,
  type InternalNameReason,
  internalNameReason,
  knownUploadChannel,
  listedUploadState,
  type PublishedNameReason,
  publishedNameReason,
  publishedUploadState,
  type StoredUploadListingState,
  StoredUploadListingStateSchema,
  type StoredUploadState,
  StoredUploadStateSchema,
  storedUploadChannel,
  type UploadChannel,
  UploadChannelSchema,
  type UploadDiscardCause,
  UploadDiscardCauseSchema,
  type UploadEndReason,
  UploadEndReasonSchema,
  type UploadIntake,
  UploadIntakeSchema,
  type UploadListingState,
  UploadListingStateSchema,
  type UploadPlacement,
  UploadPlacementSchema,
  type UploadState,
  UploadStateSchema,
  withPublishedNameReason,
} from './upload-state.ts';

export const UploadModeSchema = z.enum(['single', 'parts']);
export type UploadMode = z.infer<typeof UploadModeSchema>;

export const UploadDigestSchema = closedResponseUnion(
  z.discriminatedUnion('kind', [
    z
      .strictObject({
        kind: z.literal('sha256').meta({ description: 'Digest for a single-part upload.' }),
        value: UploadSha256Schema.meta({
          description: 'SHA-256 of the file bytes, as 64 lowercase hexadecimal digits.',
        }),
      })
      .meta({ id: 'UploadSha256Digest', description: 'SHA-256 of a file sent as one part.' }),
    z
      .strictObject({
        kind: z.literal('sha256_parts').meta({
          description: 'Digest calculated from the part hashes for a multipart upload.',
        }),
        value: UploadSha256Schema.meta({
          description:
            'Concatenate the 32-byte SHA-256 hashes in part order. Hash the result with SHA-256 and encode it as 64 lowercase hexadecimal digits.',
        }),
        partSize: PositiveInt.meta({
          description: 'Part size in bytes used to calculate the digest.',
        }),
      })
      .meta({ id: 'UploadSha256PartsDigest', description: 'Digest of a file sent in parts.' }),
  ]),
);

export const StoredUploadDigestSchema = z.preprocess(
  (digest: z.input<typeof UploadDigestSchema>) => storedAssetDigest(digest),
  UploadDigestSchema,
);
export type UploadDigest = z.infer<typeof UploadDigestSchema>;

export const UploadLimitsSchema = z
  .object({
    maxSize: z.number().int().positive(),
    singlePartMaxSize: z.number().int().positive(),
    partSize: z.number().int().positive(),
    maxConcurrentParts: z.number().int().positive(),
  })
  .loose();
export type UploadLimits = z.infer<typeof UploadLimitsSchema>;

export const UploadNamingSchema = z.enum(['keep', 'exact', 'paste']);
export type UploadNaming = z.infer<typeof UploadNamingSchema>;

export const UploadRequestIdSchema = RequestIdSchema;

export const UploadedAssetSchema = AssetSchema.omit({ link: true, expiresAt: true }).meta({
  id: 'UploadedAsset',
  description:
    'An asset as `brains_assets_get` answers it without `includeDownloadLink`: the fields of `Asset`, without `link` and `expiresAt`.',
});
export type KnownUploadedAsset = z.input<typeof UploadedAssetSchema>;

const UploadIdSchema = ResourceIdSchemas.upload.meta({
  description: 'ID of the upload.',
});

const UploadAssetResultSchema = z
  .object({
    kind: z.literal('asset').meta({ description: 'The upload stored an asset.' }),
    asset: UploadedAssetSchema.nullable().meta({
      description:
        'The asset as `brains_assets_get` answers it now, so `path` and `etag` follow later changes; `storedEtag` is the version stored. `null` once the asset is trashed or deleted; cleanup then usually removes the upload, which then answers `404`.',
    }),
    digest: UploadDigestSchema.meta({
      description: 'Compare this digest with your own to verify the uploaded file.',
    }),
    storedEtag: z.string().min(1).meta({
      description:
        'Version tag of the asset this upload stored. It stays the same when someone later replaces the asset, unlike `asset.etag`. Send it as `ifMatch` in a `replace` target to overwrite only the version this upload stored.',
    }),
    deduped: z.boolean().meta({
      description: '`true` if the same file contents already existed at this path.',
    }),
    storedAssetReason: z
      .string()
      .min(1)
      .nullable()
      .meta({
        description: `Why an upload with \`descriptors\` stayed read-only, as recorded at completion: ${StoredFileReasonSchema.options.map((reason) => `\`${reason}\``).join(', ')}, or another value. \`null\` when none was recorded or the upload cannot become a document. Can differ from \`asset.assetReason\`.`,
      }),
  })
  .loose()
  .meta({ id: 'UploadAssetResult', description: 'A completed upload stored as an asset.' });

const UploadDocumentResultSchema = z
  .object({
    kind: z.literal('document').meta({
      description: 'The upload created a Markdown or text document.',
    }),
    document: DocumentSchema.nullable().meta({
      description:
        'The document as `brains_documents_get` answers it when this upload is read, without `capabilities`, so `path` follows later moves. `null` once it is trashed or deleted, or for uploads recorded before uploads kept the document ID.',
    }),
    deduped: z.boolean().meta({
      description: '`true` if the same document contents already existed at this path.',
    }),
  })
  .loose()
  .meta({
    id: 'UploadDocumentResult',
    description: 'A completed upload that became a Markdown or text document.',
  });

export const UploadResultSchema = closedResponseUnion(
  z.discriminatedUnion('kind', [UploadAssetResultSchema, UploadDocumentResultSchema]),
  {
    id: 'UploadResult',
    description: 'Asset or document created by the upload. Check `kind` for the type.',
  },
);
export type UploadResult = z.infer<typeof UploadResultSchema>;
export type UploadAssetResult = Extract<UploadResult, { readonly kind: 'asset' }>;
export type UploadDocumentResult = Extract<UploadResult, { readonly kind: 'document' }>;
export type UploadResultReply = z.input<typeof UploadResultSchema>;
export type UploadAssetResultReply = Extract<UploadResultReply, { readonly kind: 'asset' }>;
export type UploadDocumentResultReply = Extract<UploadResultReply, { readonly kind: 'document' }>;
export type KnownUploadedDocument = NonNullable<UploadDocumentResultReply['document']>;

const KnownUploadStateSchema = UploadStateSchema.exclude(['discarded']);
export type KnownUploadState = z.infer<typeof KnownUploadStateSchema>;

const KnownUploadEndReasonSchema = UploadEndReasonSchema.exclude(['discarded']);
export type KnownUploadEndReason = z.infer<typeof KnownUploadEndReasonSchema>;

const KNOWN_UPLOAD_STATES = [
  'uploading',
  'incomplete',
  'complete',
] as const satisfies readonly KnownUploadState[];

const KNOWN_UPLOAD_END_REASONS = [
  'failed',
  'expired',
  'abandoned',
] as const satisfies readonly KnownUploadEndReason[];

export const UploadSchema = z
  .object({
    id: UploadIdSchema,
    brainId: parentBrainId('upload'),
    status: responseEnum(KNOWN_UPLOAD_STATES, {
      description:
        'Send parts while the status is `uploading`. For `complete`, read `result`. For `incomplete`, check `reason` and start a new upload. Treat unknown values as `incomplete`.',
    }),
    reason: responseEnum(KNOWN_UPLOAD_END_REASONS).nullable().meta({
      description:
        'Why the upload ended early. `failed` indicates an unsupported file type or a size mismatch. `expired` means the upload timed out or reached its lifetime limit. `abandoned` means the uploader stopped it. Treat unknown values as `null`.',
    }),
    path: z.string().min(1).meta({
      description:
        'File path relative to the brain root. Only the filename remains if the folder or file being replaced no longer exists.',
    }),
    name: z.string().min(1).meta({
      description: 'Assigned filename. It may differ from the requested name.',
    }),
    size: NonNegativeInt.meta({ description: 'Declared size of the file in bytes.' }),
    mode: closedResponseEnum(UploadModeSchema, {
      description:
        'In `single` mode, send the whole file as part 1. In `parts` mode, send `partCount` parts of `partSize` bytes each. The last part may be smaller.',
    }),
    partSize: NonNegativeInt.meta({
      description:
        'Part size in bytes. The last part may be smaller. Equals the file size in `single` mode.',
    }),
    partCount: PositiveInt.meta({
      description: 'Number of parts, numbered from 1. Always 1 in `single` mode.',
    }),
    partsReceived: z.array(PositiveInt).meta({
      description:
        'Part numbers received so far. Send only missing parts. This list clears when the upload ends. Check `result` for completed uploads.',
    }),
    maxConcurrentParts: PositiveInt.meta({
      description: 'Maximum number of parts you can send at once.',
    }),
    expiresAt: z.iso.datetime().meta({
      description:
        'Expiration time. Each new part extends the deadline until the upload reaches its maximum lifetime.',
    }),
    requestId: UploadRequestIdSchema.nullable().meta({
      description: 'ID of the associated upload request, or `null` if none was supplied.',
    }),
    createdBy: UserSchema.meta({
      description:
        'Account that started the upload. The `image` field is always `null`. Missing names and email addresses appear as empty strings.',
    }),
    createdAt: z.iso.datetime().meta({ description: 'When the upload was created.' }),
    result: UploadResultSchema.nullable().meta({
      description:
        'Asset or document created by the upload. Returns `null` until `status` is `complete`.',
    }),
  })
  .loose()
  .meta({
    id: 'Upload',
    description: 'File details, upload progress and result.',
  });

export type Upload = z.infer<typeof UploadSchema>;
export type KnownUpload = Upload & {
  readonly status: KnownUploadState;
  readonly reason: KnownUploadEndReason | null;
};
export type KnownUploadReply = z.input<typeof UploadSchema> & {
  readonly status: KnownUploadState;
  readonly reason: KnownUploadEndReason | null;
};

export const UploadPageSchema = z
  .object({
    items: z.array(UploadSchema).meta({ description: 'Uploads you started, newest first.' }),
    nextCursor: z.string().nullable().meta({
      description: 'Pass as `cursor` for the next page. Returns `null` on the last page.',
    }),
    totalCount: ListTotalCountSchema,
  })
  .loose()
  .meta({
    id: 'UploadPage',
    description: 'A page of the uploads you started.',
  });
export type UploadPage = z.infer<typeof UploadPageSchema>;

const UploadNewFileNameSchema = z.string().meta({
  description:
    'Filename with extension, kept as spelled; see `naming` for duplicates and clipboard names. A refused name returns `409` `ASSET_NAME_REFUSED` with `nameReason`, such as `invalid_name` for an empty name, `.`, `..`, `/` or NUL, or over 255 UTF-8 bytes.',
});

export function refusingFolderWithPlacement<
  T extends z.ZodType<{ readonly folder?: string; readonly placement?: UploadPlacement }>,
>(target: T): T {
  return target.refine(
    (value: { readonly folder?: string; readonly placement?: UploadPlacement }) =>
      value.folder === undefined || value.placement === undefined,
    { error: 'folder names the destination, so it takes no placement', path: ['placement'] },
  );
}

export const NewUploadTargetSchema = refusingFolderWithPlacement(
  z.strictObject({
    kind: z.literal('new').meta({ description: 'Store a new file.' }),
    name: UploadNewFileNameSchema,
    folder: z.string().optional().meta({
      description:
        'Destination folder relative to the brain root. Use an empty string for the root. The server creates missing folders. Exclude leading slashes, empty segments, `.` and `..`. Omit `placement` when specifying `folder`.',
    }),
    parentDocumentPath: z
      .string()
      .regex(/\.[Mm][Dd][Xx]?$/, { error: 'Name the page by its full path, ending in .md or .mdx' })
      .optional()
      .meta({
        description:
          'Full path of the page the file belongs to, from the brain root, such as `notes/plan.md`. A path naming no page answers `404`, unless `folder` or `placement: parent_dir` places the file. Defaults to the brain root.',
      }),
    placement: UploadPlacementSchema.optional().meta({
      description:
        'Determines where to save the file when `folder` is omitted. The default, `configured_attachments`, uses the brain’s attachment settings. `parent_dir` uses the folder containing `parentDocumentPath`.',
    }),
    naming: UploadNamingSchema.optional().meta({
      description:
        '`keep` (default) adds a numbered suffix when needed; `exact` refuses a name in use with `409` and `name_taken`; `paste` renames generic clipboard names, such as `image.png`, `Clipboard…`, `Untitled…` or none, to `pasted-<date>-<time>`, otherwise as `keep`.',
    }),
  }),
).meta({
  id: 'UploadNewTarget',
  description:
    'Creates a file in the configured attachment folder by default. To change the destination, choose either `folder` or `placement`.',
});

export const ReplaceUploadTargetSchema = z
  .strictObject({
    kind: z.literal('replace').meta({
      description:
        'Replaces file contents and preserves the filename and path. A skill companion stays a companion only if its folder or an ancestor below the brain root contains `SKILL.md`.',
    }),
    assetId: ResourceIdSchemas.asset.meta({
      description: `ID of the asset to replace. ${idFormsDescription('asset')}`,
    }),
    ifMatch: StrongEtagSchema.meta({
      description:
        'Current strong `etag`, including double quotes. Invalid tags return `400`. Stale tags return `412` with the current `etag`.',
    }),
  })
  .meta({
    id: 'UploadReplaceTarget',
    description: 'An existing file whose content this upload replaces.',
  });

const SkillFileUploadTargetSchema = z
  .strictObject({
    kind: z.literal('skill_file').meta({
      description:
        'Stores a skill companion with its filename and contents unchanged. Downloads always use `application/octet-stream`.',
    }),
    name: z.string().meta({
      description:
        'Exact filename, including extension. Exclude slashes and backslashes. The name `SKILL.md` is reserved in every letter case. An existing file with the same name returns `name-collision`.',
    }),
    folder: z.string().meta({
      description:
        'Folder relative to the brain root. It or an ancestor below the root must contain `SKILL.md`. Custom locations are allowed. Adding a companion does not register the skill for agent discovery.',
    }),
  })
  .meta({
    id: 'UploadSkillFileTarget',
    description: 'A companion file stored in an existing skill folder.',
  });

const FolderSyncUploadTargetSchema = z
  .strictObject({
    kind: z.literal('folder_sync').meta({
      description:
        'Stages a file for `asset_create` or `asset_update` in your open folder sync batch. Match the operation’s filename, `size`, `contentType` and `sha256`. A mismatch returns `400` `BAD_REQUEST` with `field` set to `target`. Check `folderSyncStagingRefusal` for details.\n\nThese uploads skip name reservation, deduplication and listing. Publish with `brains_folderSync_batches_execute`. This target does not support `brains_uploads_complete`.',
    }),
    name: z.string().meta({
      description: 'Filename from the last segment of the operation’s path.',
    }),
    operation: FolderSyncUploadAssociationSchema,
  })
  .meta({
    id: 'UploadFolderSyncTarget',
    description: 'Bytes staged for one folder sync operation.',
  });

export const UploadTargetSchema = z
  .discriminatedUnion('kind', [
    NewUploadTargetSchema,
    ReplaceUploadTargetSchema,
    SkillFileUploadTargetSchema,
    FolderSyncUploadTargetSchema,
  ])
  .meta({
    id: 'UploadTarget',
    description:
      'Upload destination. Use `new` to create a file, `replace` to update one, `skill_file` for a skill companion or `folder_sync` to stage a sync operation.',
  });
export type UploadTarget = z.infer<typeof UploadTargetSchema>;

export const UploadCreateRequestSchema = z
  .strictObject({
    target: UploadTargetSchema,
    size: NonNegativeInt.meta({
      description:
        'Total file size in bytes. The parts must add up to this size. Oversized files return `400` `FILE_TOO_LARGE` with the maximum size in `limitBytes`.',
    }),
    contentType: z.string().meta({
      description:
        'MIME type hint. If unknown, send an empty string or `application/octet-stream`. The file contents determine the stored type.',
    }),
    sha256: UploadSha256Schema.optional().meta({
      description:
        'SHA-256 of the file, 64 lowercase hex digits; required for `folder_sync` and one-part uploads with `descriptors`. A same-named destination file with these bytes returns `existing_asset` (for `skill_file`, only the folder’s companion; for `replace`, a keyless retry after completion).',
    }),
    channel: UploadChannelSchema.optional()
      .meta({
        description:
          'Client that started the upload. Defaults to `api` if the credential does not authorize the specified channel.',
      })
      .register(REFERENCE_WITHHELD, { withhold: 'field' }),
    requestId: UploadRequestIdSchema.optional().meta({
      description:
        'ID of the associated upload request. Filter uploads by `requestId` to find it later. Omit for `folder_sync`.',
    }),
  })
  .meta({
    description: 'File details and upload destination.',
  });
export type UploadCreateRequest = z.infer<typeof UploadCreateRequestSchema>;

export interface InProcessUploadRequest {
  readonly name: string;
  readonly size: number;
  readonly contentType: string;
  readonly skillFile?: true;
  readonly matchCollisionCandidates?: true;
  readonly intake?: UploadIntake;
  readonly parentDocName?: string;
  readonly placement?: UploadPlacement;
  readonly folder?: string;
  readonly sha256?: string;
  readonly replaceAssetId?: string;
  readonly channel?: UploadChannel;
  readonly requestId?: string;
}

export const StorageUsageSchema = z
  .object({
    usedBytes: NonNegativeInt.meta({
      description:
        'Total stored and reserved bytes, including incomplete uploads. An active upload reserves its declared size until stored.',
    }),
    reservedBytes: NonNegativeInt.meta({
      description: 'Portion of `usedBytes` reserved for active uploads.',
    }),
    limitBytes: NonNegativeInt.meta({
      description:
        'Storage limit in bytes. Starting an upload that would exceed it returns `507` `storage-quota-exceeded`.',
    }),
    warnAtBytes: NonNegativeInt.meta({
      description:
        'Storage threshold in bytes. At or above this level, a successful create response includes `storage_near_limit`.',
    }),
  })
  .loose()
  .meta({ description: 'Brain asset storage figures, in bytes.' });
export type StorageUsage = z.infer<typeof StorageUsageSchema>;

export const UploadPartDescriptorSchema = z
  .object({
    method: z.literal('PUT').meta({ description: 'Always `PUT`.' }),
    url: z.url().meta({ description: 'Where to send this part.' }),
    headers: z.record(z.string(), z.string()).meta({
      description: 'Headers to send with this part, exactly as given.',
    }),
    expiresAt: z.iso.datetime().meta({
      description:
        'Expiration time of the part token in `headers`. Issuing new descriptors or ending the upload invalidates it earlier.',
    }),
  })
  .loose();
export type UploadPartDescriptor = z.infer<typeof UploadPartDescriptorSchema>;

const UploadPartDescriptorsSchema = z.array(UploadPartDescriptorSchema).meta({
  id: 'UploadPartDescriptors',
  description:
    'One request per part. Use the supplied headers, exact `Content-Length` and raw part bytes, for example with `curl -T <file>`. The opaque token authorizes only these part uploads for up to 15 minutes.',
});

const CURL_COMMANDS_DESCRIPTION =
  'One `curl` command per part, in order. Replace `FILE` or `FILE.part1`, `FILE.part2` and so on with the corresponding paths.';
const POWERSHELL_COMMANDS_DESCRIPTION = 'Equivalent PowerShell commands using `Invoke-WebRequest`.';

const UploadPartCommandsShape = {
  curl: z.array(z.string()).optional().meta({
    'x-openknowledge-omitted-when': 'not_requested_in_body',
    description: CURL_COMMANDS_DESCRIPTION,
  }),
  powershell: z.array(z.string()).optional().meta({
    'x-openknowledge-omitted-when': 'not_requested_in_body',
    description: POWERSHELL_COMMANDS_DESCRIPTION,
  }),
};

const UploadRequestPageUrlSchema = z.url().nullable().meta({
  description:
    'Page where someone can upload the file directly. Returns `null` if you omitted `requestId`.',
});

export const UploadCreatedSchema = UploadSchema.extend({
  kind: z.literal('upload').meta({
    description: 'Upload reserved. Send the parts and complete the upload.',
  }),
  status: z.literal('uploading').meta({
    description:
      'Always `uploading` in a create response, even on retries. Check `brains_uploads_get` for current status.',
  }),
  reason: z.null().meta({ description: 'Always `null`.' }),
  partsReceived: UploadSchema.shape.partsReceived.meta({
    description:
      'Always empty in a create response. Use `brains_uploads_get` to see which parts arrived.',
  }),
  result: z.null().meta({ description: 'Always `null` in a create response.' }),
  descriptors: UploadPartDescriptorsSchema.optional().meta({
    'x-openknowledge-omitted-when': 'not_requested_in_body',
  }),
  ...UploadPartCommandsShape,
  pageUrl: UploadRequestPageUrlSchema,
  warnings: warningsField,
}).meta({
  id: 'UploadCreated',
  description:
    'Upload plan and, if requested, a descriptor for each part. If reserving space brings `usedBytes` to or above `warnAtBytes`, each new upload includes a `storage_near_limit` warning until usage drops below the threshold. Read `detail` for the totals.',
});
export type UploadCreated = z.infer<typeof UploadCreatedSchema>;
export type UploadCreatedReply = z.input<typeof UploadCreatedSchema>;

const UploadExistingRequestShape = {
  requestId: UploadRequestIdSchema.nullable().meta({
    description:
      'Associated upload request ID, or `null` if omitted. The existing asset or document satisfies the request.',
  }),
  pageUrl: UploadRequestPageUrlSchema,
};

export const UploadExistingAssetSchema = z
  .object({
    kind: z.literal('existing_asset').meta({
      description:
        'The file matched the requested content when the server first processed the request.',
    }),
    asset: UploadedAssetSchema.meta({
      description:
        'The existing asset as `brains_assets_get` answers it; its `etag` as `ifMatch` in a `replace` target overwrites that version. A keyed create’s first answer replays unchanged for 24 hours; with `uploadId`, this is the file now.',
    }),
    uploadId: UploadIdSchema.nullable().meta({
      description:
        'ID of a completed upload found when retrying a request with `descriptors` and no explicit `idempotencyKey`. Otherwise `null`.',
    }),
    ...UploadExistingRequestShape,
  })
  .loose()
  .meta({
    id: 'UploadExistingAsset',
    description:
      'Identical file found. No upload was reserved. Skip sending parts and completing the upload.',
  });
export type UploadExistingAsset = z.infer<typeof UploadExistingAssetSchema>;
export type UploadExistingAssetReply = z.input<typeof UploadExistingAssetSchema>;

export const UploadExistingDocumentSchema = z
  .object({
    kind: z.literal('existing_document').meta({
      description:
        'The document matched the requested content when the server first processed the request.',
    }),
    document: DocumentSchema.meta({
      description:
        'The existing document as `brains_documents_get` answers it, without `capabilities`. A keyed create’s first answer replays unchanged for 24 hours, even if the document changed or was deleted since.',
    }),
    ...UploadExistingRequestShape,
  })
  .loose()
  .meta({
    id: 'UploadExistingDocument',
    description:
      'The requested text file matches an existing document. This check requires `descriptors`. No upload was reserved. Skip sending parts and completing the upload.',
  });
export type UploadExistingDocument = z.infer<typeof UploadExistingDocumentSchema>;
export type UploadExistingDocumentReply = z.input<typeof UploadExistingDocumentSchema>;

export const UploadCreateAnswerSchema = closedResponseUnion(
  z.discriminatedUnion('kind', [
    UploadCreatedSchema,
    UploadExistingAssetSchema,
    UploadExistingDocumentSchema,
  ]),
);
export type UploadCreateAnswer = z.infer<typeof UploadCreateAnswerSchema>;

export const UploadRefreshedSchema = UploadSchema.extend({
  status: z.literal('uploading').meta({
    description: 'Always `uploading`. Only active uploads can be refreshed.',
  }),
  reason: z.null().meta({ description: 'Always `null`.' }),
  result: z.null().meta({ description: 'Always `null` while the upload is active.' }),
  descriptors: UploadPartDescriptorsSchema,
  curl: z.array(z.string()).meta({ description: CURL_COMMANDS_DESCRIPTION }),
  powershell: z.array(z.string()).meta({ description: POWERSHELL_COMMANDS_DESCRIPTION }),
}).meta({
  description: 'Active upload with fresh part requests. Earlier requests no longer work.',
});
export type UploadRefreshed = z.infer<typeof UploadRefreshedSchema>;

export const UploadPartResponseSchema = z
  .object({
    partNumber: PositiveInt.meta({ description: 'Number of the recorded part.' }),
    size: NonNegativeInt.meta({ description: 'Bytes recorded for the part.' }),
  })
  .loose()
  .meta({
    description: 'Confirms that the server stored the upload part.',
  });
export type UploadPartResponse = z.infer<typeof UploadPartResponseSchema>;

export const UploadCompletedSchema = UploadSchema.extend({
  status: z.literal('complete'),
  reason: z.null(),
  result: UploadResultSchema,
});
export type UploadCompleted = z.infer<typeof UploadCompletedSchema>;
export type UploadCompletedAsset = UploadCompleted & { readonly result: UploadAssetResult };
export type UploadCompletedReply = z.input<typeof UploadCompletedSchema>;
export type UploadCompletedAssetReply = UploadCompletedReply & {
  readonly result: UploadAssetResultReply;
};

export const UPLOAD_ACTION_PROBLEM_TYPES = [
  'urn:openknowledge:error:brain-action-credential',
  'urn:openknowledge:error:brain-action-permission',
  'urn:openknowledge:error:brain-action-superseded',
  'urn:openknowledge:error:brain-action-stale',
] as const satisfies readonly ProblemType[];

export const UPLOAD_PROBLEM_TYPES = [
  ...UPLOAD_ACTION_PROBLEM_TYPES,
  'urn:openknowledge:error:invalid-request',
  'urn:openknowledge:error:content-mismatch',
  'urn:openknowledge:error:part-size-mismatch',
  'urn:openknowledge:error:forbidden',
  'urn:openknowledge:error:membership-unavailable',
  'urn:openknowledge:error:upload-not-found',
  'urn:openknowledge:error:upload-state-conflict',
  'urn:openknowledge:error:idempotency-key-reused',
  'urn:openknowledge:error:concurrent-operation',
  'urn:openknowledge:error:asset-uploading',
  'urn:openknowledge:error:asset-not-ready',
  'urn:openknowledge:error:asset-not-found',
  'urn:openknowledge:error:doc-not-found',
  'urn:openknowledge:error:asset-name-refused',
  'urn:openknowledge:error:name-collision',
  'urn:openknowledge:error:asset-precondition-failed',
  'urn:openknowledge:error:precondition-required',
  'urn:openknowledge:error:file-too-large',
  'urn:openknowledge:error:unsupported-asset-type',
  'urn:openknowledge:error:rate-limited',
  'urn:openknowledge:error:brain-busy',
  'urn:openknowledge:error:sync-not-active',
  'urn:openknowledge:error:api-timeout',
  'urn:openknowledge:error:storage-full',
  'urn:openknowledge:error:storage-quota-exceeded',
  'urn:openknowledge:error:storage-limit-reached',
  'urn:openknowledge:error:storage-error',
  'urn:openknowledge:error:internal',
  'urn:openknowledge:error:brain-open-failed',
] as const satisfies readonly ProblemType[];
export type UploadProblemType = (typeof UPLOAD_PROBLEM_TYPES)[number];

export function uploadParentNotFoundMessage(parentDocName: string): string {
  return `No document exists at \`${parentDocName}\`. Name the parent document by its full path.`;
}

export const UPLOAD_PROBLEM_TITLES: Readonly<Record<UploadLifecycleProblemType, string>> = {
  'urn:openknowledge:error:invalid-request': 'The upload request is malformed.',
  'urn:openknowledge:error:content-mismatch': 'The bytes did not match the declared hash or size.',
  'urn:openknowledge:error:part-size-mismatch':
    'Every part but the last must be the advertised part size, and the last the remainder.',
  'urn:openknowledge:error:membership-unavailable':
    'Brain access changed; reconnect before uploading.',
  'urn:openknowledge:error:forbidden':
    'Uploading needs edit access, and only the member who started an upload can change it.',
  'urn:openknowledge:error:upload-not-found': 'The upload does not exist or has ended.',
  'urn:openknowledge:error:upload-state-conflict':
    'The upload is not in a state that allows this request.',
  'urn:openknowledge:error:idempotency-key-reused':
    'This Idempotency-Key was already used for a different upload.',
  'urn:openknowledge:error:concurrent-operation':
    'The same request is already in progress. Retry shortly.',
  'urn:openknowledge:error:asset-uploading': 'The file is still uploading.',
  'urn:openknowledge:error:asset-not-ready':
    'The file is still uploading or its upload did not finish.',
  'urn:openknowledge:error:asset-not-found': 'Asset not found.',
  'urn:openknowledge:error:doc-not-found': 'The parent document does not exist.',
  'urn:openknowledge:error:asset-name-refused':
    'The file name cannot be used in the destination folder.',
  'urn:openknowledge:error:name-collision':
    'A file or upload already has the name of a folder this upload would create.',
  'urn:openknowledge:error:asset-precondition-failed':
    'The file changed since the version this upload replaces.',
  'urn:openknowledge:error:precondition-required':
    'Replacing a file needs ifMatch naming the version it replaces.',
  'urn:openknowledge:error:file-too-large': 'The file is larger than the maximum upload size.',
  'urn:openknowledge:error:unsupported-asset-type':
    'A Markdown, code, config, text or diagram file that fits a document is imported, not uploaded as a file.',
  'urn:openknowledge:error:rate-limited': 'Too many open uploads. Retry shortly.',
  'urn:openknowledge:error:brain-busy': 'This brain is busy with other requests. Nothing was done.',
  'urn:openknowledge:error:sync-not-active': 'Folder sync is paused.',
  'urn:openknowledge:error:api-timeout': 'The part did not arrive within its deadline.',
  'urn:openknowledge:error:storage-full': 'Storage is full.',
  'urn:openknowledge:error:storage-quota-exceeded':
    'This upload would take the brain past its storage limit.',
  'urn:openknowledge:error:storage-limit-reached': STORAGE_LIMIT_REACHED_MESSAGES.assetStorage,
  'urn:openknowledge:error:storage-error': 'The upload could not be stored.',
  'urn:openknowledge:error:internal': 'The upload failed unexpectedly.',
  'urn:openknowledge:error:brain-open-failed': 'The brain did not finish opening.',
};

const PERMISSION_PROBLEM_TYPE = 'urn:openknowledge:error:brain-action-permission';

const UPLOAD_PROBLEM_TYPE_OF_WIRE_TYPE: ReadonlyMap<string, UploadProblemType> = new Map([
  ['urn:openknowledge:error:request-timeout', 'urn:openknowledge:error:api-timeout'],
  ['urn:openknowledge:error:internal-server-error', 'urn:openknowledge:error:internal'],
  [
    'urn:openknowledge:error:precondition-failed',
    'urn:openknowledge:error:asset-precondition-failed',
  ],
  [
    'urn:openknowledge:error:connection-unauthorized',
    'urn:openknowledge:error:brain-action-credential',
  ],
  ['urn:openknowledge:error:insufficient-role', PERMISSION_PROBLEM_TYPE],
  ['urn:openknowledge:error:workspace-read-only', PERMISSION_PROBLEM_TYPE],
  ['urn:openknowledge:error:document-share-only', PERMISSION_PROBLEM_TYPE],
  ['urn:openknowledge:error:brain-setting-up', PERMISSION_PROBLEM_TYPE],
  ['urn:openknowledge:error:brain-reopening', PERMISSION_PROBLEM_TYPE],
  ['urn:openknowledge:error:brain-creation-failed', PERMISSION_PROBLEM_TYPE],
]);

function earlierUploadFilledIn(upload: unknown): unknown {
  if (!isPublicApiAnswerObject(upload)) return upload;
  return { maxConcurrentParts: CLOUD_UPLOAD_MAX_CONCURRENT_PARTS, ...upload };
}

export function earlierUploadAnswerFilledIn(answer: unknown): unknown {
  if (!isPublicApiAnswerObject(answer)) return answer;
  if (answer.kind === 'upload') return { pageUrl: null, ...answer };
  if (answer.kind === 'existing_document') return { requestId: null, pageUrl: null, ...answer };
  if (answer.kind !== undefined) return answer;
  if (Array.isArray(answer.items))
    return { ...answer, items: answer.items.map(earlierUploadFilledIn) };
  return earlierUploadFilledIn(answer);
}

export function currentUploadProblemType(type: string): string {
  return UPLOAD_PROBLEM_TYPE_OF_WIRE_TYPE.get(type) ?? type;
}

export type UploadLifecycleProblemType = Exclude<
  UploadProblemType,
  (typeof UPLOAD_ACTION_PROBLEM_TYPES)[number]
>;

export const UploadProblemTypeSchema = z.enum(UPLOAD_PROBLEM_TYPES);

const BrainBusyReasonSchema = z.enum(BRAIN_BUSY_REASONS);

const UploadCapScopeSchema = z.enum(['member', 'brain']);
export type UploadCapScope = z.infer<typeof UploadCapScopeSchema>;

const UPLOAD_CONCURRENCY_REASONS = [
  'create_in_flight',
  'part_busy',
  'part_interrupted',
  'parts_reset',
  'brain_busy',
  'document_import_in_flight',
] as const;
export const UploadConcurrencyReasonSchema = z.enum(UPLOAD_CONCURRENCY_REASONS);
export type UploadConcurrencyReason = z.infer<typeof UploadConcurrencyReasonSchema>;

const UPLOAD_PART_TOKEN_REASONS = [
  'expired',
  'superseded',
  'upload_ended',
  'upload_complete',
] as const;
export const UploadPartTokenReasonSchema = z.enum(UPLOAD_PART_TOKEN_REASONS);
export type UploadPartTokenReason = z.infer<typeof UploadPartTokenReasonSchema>;

const FOLDER_SYNC_STAGING_REFUSALS = {
  binding_not_found:
    'Your account has no matching binding in this brain. Register the folder again',
  batch_not_found: 'The binding has no matching batch',
  operation_not_found: 'The batch has no matching operation',
  binding_revoked: 'The binding was replaced. Use the new binding',
  stale_incarnation: 'This binding version is out of date',
  batch_staging: 'The batch is still receiving pages. Finalize it first',
  batch_closed: 'The batch is closed and cannot publish any more changes',
  operation_terminal: 'The operation has already succeeded or failed',
  not_an_asset_publication: 'Only `asset_create` and `asset_update` accept uploads',
  content_mismatch: 'The file size, type or `sha256` differs from the registered value',
  name_mismatch: 'The filename differs from the last segment of the registered path',
  not_supported: 'This brain cannot stage folder sync uploads',
} as const;

export const FolderSyncStagingRefusalSchema = z
  .enum(
    Object.keys(FOLDER_SYNC_STAGING_REFUSALS) as [
      keyof typeof FOLDER_SYNC_STAGING_REFUSALS,
      ...(keyof typeof FOLDER_SYNC_STAGING_REFUSALS)[],
    ],
  )
  .meta({
    description: `Why the folder sync upload could not start. Returned for \`invalid-request\` when \`field\` is \`target\`. Fix the issue before retrying.\n\n${Object.entries(
      FOLDER_SYNC_STAGING_REFUSALS,
    )
      .map(([refusal, meaning]) => `- \`${refusal}\` ${meaning}.`)
      .join('\n')}`,
  });

export type FolderSyncStagingRefusal = z.infer<typeof FolderSyncStagingRefusalSchema>;

export const UploadProblemSchema = DescribedProblemDetailsSchema.extend({
  permission: BrainAuthorizationRefusalSchema.shape.permission,
  retryable: BrainAuthorizationRefusalSchema.shape.retryable.optional().meta({
    description:
      'Only `brain-action-stale` (`503`) supports retries among `brain-action-*` errors. Do not retry `brain-action-superseded` (`403`).',
  }),
  reasons: brainRefusalReasons(
    `\`type\` set to \`urn:openknowledge:error:brain-action-permission\` or with a \`507\` storage error`,
  ).optional(),
  type: UploadProblemTypeSchema.meta({
    description: 'Error URN formed by appending the error code to `urn:openknowledge:error:`.',
  }),
  reason: z
    .union([UploadEndReasonSchema, BrainBusyReasonSchema, z.enum(STORAGE_REFUSAL_REASONS)])
    .optional()
    .meta({
      description:
        'Check `type` first. For `upload-not-found`, the upload’s `failed`, `expired` or `abandoned`, or `discarded`: see `discardCause`, and without one check the status, as it may still finish. For a `507`, the storage reason, as the `upload` capability gives it.',
    }),
  discardCause: responseEnum(UPLOAD_DISCARD_CAUSES).optional().meta({
    description:
      'Why the upload was discarded; treat unknown values as absent. `uploader_discard`, `member_delete`, `folder_delete`; `upload_refused` (a part was rejected, and resending fails again); `replace_target_gone` (start again as `new`); `folder_sync_release`; `skill_scope_lost` (the replacement lost its `SKILL.md`).',
  }),
  missingParts: z.array(PositiveInt).optional().meta({
    description:
      'Missing part numbers. Send these parts before retrying completion after `upload-state-conflict`.',
  }),
  state: UploadStateSchema.optional().meta({
    description: 'Upload state that blocked the request, such as `complete` for a finished upload.',
  }),
  etag: z.string().min(1).optional().meta({
    description:
      'Current quoted asset tag for `asset-precondition-failed`. Also returned in the `ETag` header.',
  }),
  nameReason: responseEnum(UPLOAD_NAME_REASONS).optional().meta({
    description:
      'Why `asset-name-refused`: `reserved_path` (such as `.git`), `secret_path` (such as `.env`), `ignored_path`, `invalid_name`, `case_clash` (see `clashesWith`), `name_taken`, `collision_exhausted`, or, on a local server only, `reserved_device_name` (such as `CON`) and `trailing_space`. Otherwise choose another name or folder.',
  }),
  clashesWith: z.string().min(1).optional().meta({
    description: 'Path of the existing asset, folder or document that caused `case_clash`.',
  }),
  field: z.string().min(1).optional().meta({
    description:
      'Field that caused `invalid-request`, such as `target.folder` or `target.ifMatch`. A missing digest for `descriptors` identifies `sha256` or `partSha256`.',
  }),
  concurrencyReason: responseEnum(UPLOAD_CONCURRENCY_REASONS).optional().meta({
    description:
      'How to retry `concurrent-operation`, after `Retry-After` for parts or `data.retryAfterSeconds` otherwise: `create_in_flight`, the same key; `brain_busy`, `part_busy`, `part_interrupted`, resend the part; `parts_reset`, resend from part 1; `document_import_in_flight`, repeat completion. Otherwise check the upload status.',
  }),
  partTokenReason: responseEnum(UPLOAD_PART_TOKEN_REASONS).optional().meta({
    description:
      'Why a part token got `401` `brain-action-credential`: `expired` (refresh, then send missing parts), `superseded` (use the latest descriptors), `upload_ended` (start a new upload), `upload_complete` (repeat completion). Older, malformed or deleted-upload tokens return `404`; check status with your own credentials.',
  }),
  capScope: UploadCapScopeSchema.optional().meta({
    description:
      'The `member` limit covers your open uploads in this brain. The `brain` limit covers everyone’s open uploads in this brain. Both count uploads with status `uploading` or `incomplete`.',
  }),
  agentHolds: PositiveInt.optional().meta({
    description:
      'Number of your uploads in this brain with `status` set to `uploading` and `agentHold` enabled. Requesting `descriptors` enables the hold automatically. Each hold expires after 30 minutes without a new part.',
  }),
  limitBytes: NonNegativeInt.optional().meta({
    description:
      'Maximum file size for `file-too-large` or total storage limit for `storage-quota-exceeded`, in bytes.',
  }),
  usedBytes: NonNegativeInt.optional().meta({
    description: 'Stored and reserved bytes when the upload exceeded the storage quota.',
  }),
  requestedBytes: NonNegativeInt.optional().meta({
    description: 'Declared upload size in bytes for `storage-quota-exceeded`.',
  }),
  folderSyncStagingRefusal: FolderSyncStagingRefusalSchema.optional(),
}).meta({
  description:
    'Upload error in `application/problem+json` format. Optional fields depend on the error type.',
});
export type UploadProblem = z.infer<typeof UploadProblemSchema>;

export const UploadErrorDataSchema = UploadProblemSchema.omit({
  title: true,
  status: true,
  detail: true,
})
  .extend({
    retryAfterSeconds: NonNegativeInt.optional().meta({
      description: 'Seconds to wait before retrying.',
    }),
  })
  .meta({
    id: 'UploadErrorData',
    description:
      'Upload error. Check `type` for the problem URN and the other fields for details such as `missingParts`, `nameReason` or `retryAfterSeconds`.',
  });
export interface UploadErrorData extends z.infer<typeof UploadErrorDataSchema> {}
