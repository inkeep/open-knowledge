import * as z from 'zod';
import { STORAGE_LIMIT_REACHED_MESSAGES } from '../../constants/cloud.ts';
import { CLOUD_UPLOAD_MAX_CONCURRENT_PARTS } from '../../constants/upload.ts';
import { isPublicApiAnswerObject } from '../../public-api/answer.ts';
import { BrainAuthorizationRefusalSchema } from '../../public-api/brain-content-schemas.ts';
import { RequiredBrainPermissionSchema } from '../../public-api/brain-permissions.ts';
import { brainRefusalReasons, STORAGE_REFUSAL_REASONS } from '../../public-api/capabilities.ts';
import { FolderSyncUploadAssociationSchema } from '../../public-api/folder-sync-ids.ts';
import { storedAssetDigest } from '../../public-api/folder-sync-spellings.ts';
import { ListTotalCountSchema } from '../../public-api/list-count.ts';
import { REFERENCE_WITHHELD } from '../../public-api/reference-withheld.ts';
import { idFormsDescription } from '../../public-api/resource-id-descriptions.ts';
import { closedResponseEnum, responseEnum } from '../../public-api/response-enum.ts';
import { closedResponseUnion, responseUnion } from '../../public-api/response-union.ts';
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
  UPLOAD_NAME_REASON_DESCRIPTION,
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
        kind: z.literal('sha256').meta({ description: 'Digest kind for a single-part upload.' }),
        value: UploadSha256Schema.meta({
          description: 'SHA-256 of the file bytes.',
        }),
      })
      .meta({ id: 'UploadSha256Digest', description: 'SHA-256 of a file sent as one part.' }),
    z
      .strictObject({
        kind: z.literal('sha256_parts').meta({
          description: 'Digest kind for a multipart upload.',
        }),
        value: UploadSha256Schema.meta({
          description:
            'SHA-256 of the concatenated 32-byte raw SHA-256 hashes of all parts in order.',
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
  description: 'Asset metadata as returned by `brains_assets_get` without `link` or `expiresAt`.',
});
export type KnownUploadedAsset = z.input<typeof UploadedAssetSchema>;

const UploadIdSchema = ResourceIdSchemas.upload.meta({
  description: 'Unique upload ID.',
});

const UploadAssetResultSchema = z
  .object({
    kind: z.literal('asset').meta({ description: 'The upload stored an asset.' }),
    asset: UploadedAssetSchema.nullable().meta({
      description:
        'Current asset metadata (following later moves and replacements), or `null` if the asset was trashed or deleted.',
    }),
    digest: UploadDigestSchema.meta({
      description: 'Compare this digest with your own to verify the uploaded file.',
    }),
    storedEtag: z.string().min(1).meta({
      description:
        'ETag of the version this upload stored. Unlike `asset.etag`, it stays unchanged after later replacements.',
    }),
    deduped: z.boolean().meta({
      description: '`true` if the same file contents already existed at this path.',
    }),
    storedAssetReason: z
      .string()
      .min(1)
      .nullable()
      .meta({
        description: `Why a \`descriptors\` upload was stored as a read-only asset at completion (${StoredFileReasonSchema.options.map((reason) => `\`${reason}\``).join(', ')}, or another value), or \`null\` if none was recorded or the file cannot become a document. May differ from \`asset.assetReason\`.`,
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
        'Current document metadata without `capabilities`, following later moves. `null` if the document was trashed or deleted, or its ID was not recorded.',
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

export const UploadResultSchema = responseUnion(
  z.discriminatedUnion('kind', [UploadAssetResultSchema, UploadDocumentResultSchema]),
  {
    id: 'UploadResult',
    description: 'File created by the upload. Check `kind` for the type.',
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
        'Upload state: `uploading` (accepting parts), `complete` (see `result`), or `incomplete` (stopped early; see `reason`). Treat unknown values as `incomplete`.',
    }),
    reason: responseEnum(KNOWN_UPLOAD_END_REASONS).nullable().meta({
      description:
        '`failed` means unsupported type or size mismatch. `expired` means timeout or lifetime limit. `abandoned` means the uploader stopped. `null` while uploading or complete. Treat unknown reasons as `null`.',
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
        'Part numbers received so far (cleared once the upload ends). Send only missing parts.',
    }),
    maxConcurrentParts: PositiveInt.meta({
      description: 'Maximum number of parts you can send at once.',
    }),
    expiresAt: z.iso.datetime().meta({
      description:
        'Expiration time. Each new part extends the deadline until the upload reaches its maximum lifetime.',
    }),
    requestId: UploadRequestIdSchema.nullable().meta({
      description: 'Associated upload request ID, or `null` if none was supplied.',
    }),
    createdBy: UserSchema.meta({
      description:
        'Account that started the upload (`image` is always `null`; missing names or emails are empty strings).',
    }),
    createdAt: z.iso.datetime().meta({ description: 'When the upload was created.' }),
    result: UploadResultSchema.nullable().meta({
      description: 'Created file once `status` is `complete`, or `null` beforehand.',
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
      description: 'Pass this value as `cursor` for the next page. The last page returns `null`.',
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
    'Filename with extension, up to 255 UTF-8 bytes, without `/` or NUL and not `.` or `..`. An empty name needs `naming: paste`. Refused names return `409` with `nameReason`.',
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
        'Brain-relative destination, empty for root. Missing folders are created. Omit `placement`. No leading slash, backslashes, NUL, empty segments, `.` or `..`.',
    }),
    parentDocumentPath: z
      .string()
      .regex(/\.[Mm][Dd][Xx]?$/, { error: 'Name the page by its full path, ending in .md or .mdx' })
      .optional()
      .meta({
        description:
          'Brain-relative path of the parent Markdown document (such as `notes/plan.md`), defaulting to the brain root. Returns `404` if missing unless `folder` or `placement: parent_dir` sets the destination.',
      }),
    placement: UploadPlacementSchema.optional().meta({
      description:
        'Destination rule when `folder` is omitted: `configured_attachments` (default; uses brain attachment settings) or `parent_dir` (uses `parentDocumentPath`’s folder).',
    }),
    naming: UploadNamingSchema.optional().meta({
      description:
        '`keep` (default) adds a number on conflict. `exact` refuses conflicts with `409`. `paste` uses `pasted-<date>-<time>` for empty or generic names such as `image.png`, `Clipboard…` or `Untitled…`, otherwise like `keep`.',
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
        'Current strong `etag`, including double quotes. Stale tags return `412` with the current `etag`.',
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
        'Exact filename with extension. No slashes or backslashes. `SKILL.md` is reserved in any letter case. Conflicts return `name-collision`.',
    }),
    folder: z.string().meta({
      description:
        'Brain-relative folder where this folder or a non-root ancestor contains `SKILL.md`. Does not register the skill for agent discovery.',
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
        'Only the OpenKnowledge folder sync client uses this target. A file that does not match the synced change returns `400` `BAD_REQUEST` with `field` set to `target`. These uploads skip name reservation, deduplication and listing, and cannot use `brains_uploads_complete`.',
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
      'Upload destination. Use `new` to create a file, `replace` to update one, or `skill_file` for a skill companion. OpenKnowledge reserves `folder_sync` for its sync client.',
  });
export type UploadTarget = z.infer<typeof UploadTargetSchema>;

export const UploadCreateRequestSchema = z
  .strictObject({
    target: UploadTargetSchema,
    size: NonNegativeInt.meta({
      description: 'Total file size in bytes. Uploaded parts must sum to this size.',
    }),
    contentType: z.string().meta({
      description:
        'MIME type hint. If unknown, send an empty string or `application/octet-stream`. The file bytes determine the stored type.',
    }),
    sha256: UploadSha256Schema.optional().meta({
      description:
        'SHA-256 of the file. Required for `folder_sync` and single-part `descriptors` uploads. For a `new` target, an identical file at the destination returns `existing_asset`, or `existing_document` with `descriptors`.',
    }),
    channel: UploadChannelSchema.optional()
      .meta({
        description:
          'Client that started the upload. Defaults to `api` if the credential does not authorize the specified channel.',
      })
      .register(REFERENCE_WITHHELD, { withhold: 'field' }),
    requestId: UploadRequestIdSchema.optional().meta({
      description:
        'Associated upload request ID for filtering via `brains_uploads_list`. Omit for `folder_sync`.',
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
        'Stored and reserved bytes, including incomplete uploads. An active upload reserves its declared size until stored.',
    }),
    reservedBytes: NonNegativeInt.meta({
      description: 'Portion of `usedBytes` reserved for active uploads.',
    }),
    limitBytes: NonNegativeInt.meta({
      description:
        'Asset storage quota in bytes. Exceeding it returns `507` `storage-quota-exceeded`.',
    }),
    warnAtBytes: NonNegativeInt.meta({
      description:
        'Threshold in bytes at or above which new uploads include a `storage_near_limit` warning.',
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
        'When the part upload token in `headers` expires (invalidated earlier if refreshed or ended).',
    }),
  })
  .loose()
  .meta({ id: 'UploadPartDescriptor', description: 'The request to send one part of an upload.' });
export type UploadPartDescriptor = z.infer<typeof UploadPartDescriptorSchema>;

const UploadPartDescriptorsSchema = z.array(UploadPartDescriptorSchema).meta({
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
    'Browser URL for uploading the file directly, or `null` when `requestId` was omitted.',
});

export const UploadCreatedSchema = UploadSchema.extend({
  kind: z.literal('upload').meta({
    description: 'Upload reserved. Send the parts and complete the upload.',
  }),
  status: z.literal('uploading').meta({
    description:
      'Always `uploading` in a create response, even on retries. Check `brains_uploads_get` for current status.',
  }),
  reason: z.null().meta({ description: 'Always `null` on a newly created upload.' }),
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
    'Upload plan and optional part descriptors. Includes a `storage_near_limit` warning when reserving space reaches 80% of the brain’s asset quota (`retainedAssetStorage`).',
});
export type UploadCreated = z.infer<typeof UploadCreatedSchema>;
export type UploadCreatedReply = z.input<typeof UploadCreatedSchema>;

const UploadExistingRequestShape = {
  requestId: UploadRequestIdSchema.nullable().meta({
    description:
      'Associated upload request ID satisfied by this existing file, or `null` if omitted.',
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
        'Existing asset metadata (current when `uploadId` is set; replayed for 24 hours on keyed repeats). Pass its `etag` as `ifMatch` to replace it.',
    }),
    uploadId: UploadIdSchema.nullable().meta({
      description:
        'Completed upload ID matched on a keyless retry with `descriptors`, or `null` otherwise.',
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
        'Existing document metadata without `capabilities`. Keyed repeats replay the original snapshot for 24 hours.',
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

export const UploadCreateAnswerSchema = responseUnion(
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
  reason: z.null().meta({ description: 'Always `null` while the upload is active.' }),
  result: z.null().meta({ description: 'Always `null` while the upload is active.' }),
  descriptors: UploadPartDescriptorsSchema,
  curl: z.array(z.string()).meta({ description: CURL_COMMANDS_DESCRIPTION }),
  powershell: z.array(z.string()).meta({ description: POWERSHELL_COMMANDS_DESCRIPTION }),
}).meta({
  id: 'UploadRefreshed',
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
  'urn:openknowledge:error:document-not-found',
  'urn:openknowledge:error:asset-name-refused',
  'urn:openknowledge:error:not-a-folder',
  'urn:openknowledge:error:reserved-document-name',
  'urn:openknowledge:error:document-already-exists',
  'urn:openknowledge:error:name-collision',
  'urn:openknowledge:error:asset-precondition-failed',
  'urn:openknowledge:error:precondition-required',
  'urn:openknowledge:error:file-too-large',
  'urn:openknowledge:error:unsupported-asset-type',
  'urn:openknowledge:error:rate-limited',
  'urn:openknowledge:error:brain-busy',
  'urn:openknowledge:error:sync-not-active',
  'urn:openknowledge:error:request-timeout',
  'urn:openknowledge:error:api-timeout',
  'urn:openknowledge:error:payload-too-large',
  'urn:openknowledge:error:brain-importing',
  'urn:openknowledge:error:principal-mismatch',
  'urn:openknowledge:error:upgrade-required',
  'urn:openknowledge:error:folder-sync-binding-not-current',
  'urn:openknowledge:error:folder-sync-operation-required',
  'urn:openknowledge:error:unknown-brain',
  'urn:openknowledge:error:api-unavailable',
  'urn:openknowledge:error:storage-full',
  'urn:openknowledge:error:storage-quota-exceeded',
  'urn:openknowledge:error:storage-limit-reached',
  'urn:openknowledge:error:storage-error',
  'urn:openknowledge:error:upload-page-link-unavailable',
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
  'urn:openknowledge:error:document-not-found': 'The parent document does not exist.',
  'urn:openknowledge:error:asset-name-refused':
    'The file name cannot be used in the destination folder.',
  'urn:openknowledge:error:not-a-folder':
    'A file or pending upload occupies a parent folder path. Choose another folder.',
  'urn:openknowledge:error:reserved-document-name':
    'The document name is reserved. Choose another name.',
  'urn:openknowledge:error:document-already-exists':
    'A document already exists at that path. Choose another name.',
  'urn:openknowledge:error:name-collision':
    'A file or upload already has the name of a folder this upload would create.',
  'urn:openknowledge:error:asset-precondition-failed':
    'The target does not satisfy the request precondition.',
  'urn:openknowledge:error:precondition-required':
    'Replacing a file needs ifMatch naming the version it replaces.',
  'urn:openknowledge:error:file-too-large': 'The file is larger than the maximum upload size.',
  'urn:openknowledge:error:unsupported-asset-type':
    'A Markdown, code, config, text or diagram file that fits a document is imported, not uploaded as a file.',
  'urn:openknowledge:error:rate-limited': 'Too many open uploads. Retry shortly.',
  'urn:openknowledge:error:brain-busy': 'This brain is busy with other requests. Nothing was done.',
  'urn:openknowledge:error:sync-not-active': 'Folder sync is paused.',
  'urn:openknowledge:error:request-timeout': 'The part did not arrive within its deadline.',
  'urn:openknowledge:error:api-timeout': 'The server did not answer in time.',
  'urn:openknowledge:error:payload-too-large': 'The request is larger than the server accepts.',
  'urn:openknowledge:error:brain-importing':
    'The move from the desktop app to the cloud is incomplete.',
  'urn:openknowledge:error:principal-mismatch':
    'The request expected a different account than the one signed in.',
  'urn:openknowledge:error:upgrade-required': 'Update the app to keep syncing this folder.',
  'urn:openknowledge:error:folder-sync-binding-not-current':
    'The synced folder is no longer the current binding.',
  'urn:openknowledge:error:folder-sync-operation-required':
    'This folder sync upload needs its registered operation.',
  'urn:openknowledge:error:unknown-brain': 'The brain does not exist or you cannot reach it.',
  'urn:openknowledge:error:api-unavailable': 'The server is unavailable right now.',
  'urn:openknowledge:error:storage-full': 'Storage is full.',
  'urn:openknowledge:error:storage-quota-exceeded':
    'This upload would take the brain past its storage limit.',
  'urn:openknowledge:error:storage-limit-reached': STORAGE_LIMIT_REACHED_MESSAGES.assetStorage,
  'urn:openknowledge:error:storage-error': 'The upload could not be stored.',
  'urn:openknowledge:error:upload-page-link-unavailable':
    'The page link for this upload request could not be created.',
  'urn:openknowledge:error:internal': 'The upload failed unexpectedly.',
  'urn:openknowledge:error:brain-open-failed': 'The brain did not finish opening.',
};

const PERMISSION_PROBLEM_TYPE = 'urn:openknowledge:error:brain-action-permission';

const UPLOAD_PROBLEM_TYPE_OF_WIRE_TYPE: ReadonlyMap<string, UploadProblemType> = new Map([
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

export const UPLOAD_PART_TOKEN_REASONS = [
  'expired',
  'superseded',
  'upload_ended',
  'upload_complete',
] as const;
export const UploadPartTokenReasonSchema = z.enum(UPLOAD_PART_TOKEN_REASONS);
export type UploadPartTokenReason = z.infer<typeof UploadPartTokenReasonSchema>;

export const FolderSyncStagingRefusalSchema = z
  .enum([
    'binding_not_found',
    'batch_not_found',
    'operation_not_found',
    'binding_revoked',
    'stale_incarnation',
    'batch_staging',
    'batch_closed',
    'operation_terminal',
    'not_an_asset_publication',
    'content_mismatch',
    'name_mismatch',
    'not_supported',
  ])
  .meta({
    description:
      'Why OpenKnowledge Desktop could not stage a file for folder sync. Returned for `invalid-request` when `field` is `target`. For a regular upload, use a `new`, `replace` or `skill_file` target.',
  });

export type FolderSyncStagingRefusal = z.infer<typeof FolderSyncStagingRefusalSchema>;

export const UploadProblemSchema = DescribedProblemDetailsSchema.extend({
  permission: RequiredBrainPermissionSchema,
  retryable: BrainAuthorizationRefusalSchema.shape.retryable.optional().meta({
    description:
      'Whether the request can be retried. True only for `brain-action-stale` (`503`) among `brain-action-*` errors.',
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
        'For `upload-not-found`, how the upload ended. If `discarded` lacks `discardCause`, check status and look for the file before restarting. For `507` or `brain-busy`, the storage or busy reason.',
    }),
  discardCause: responseEnum(UPLOAD_DISCARD_CAUSES).optional().meta({
    description:
      'Why the upload was discarded. `upload_refused`: resending the refused part won’t help. `replace_target_gone`: the file is gone, so start a `new` upload. `skill_scope_lost`: its `SKILL.md` was removed. Treat unknown causes as absent.',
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
  nameReason: responseEnum(UPLOAD_NAME_REASONS)
    .optional()
    .meta({ description: UPLOAD_NAME_REASON_DESCRIPTION }),
  clashesWith: z.string().min(1).optional().meta({
    description: 'Path of the existing asset, folder or document that caused `case_clash`.',
  }),
  field: z.string().min(1).optional().meta({
    description:
      'Field that caused `invalid-request`, such as `target.folder` or `target.ifMatch`. A missing digest for `descriptors` identifies `sha256` or `partSha256`.',
  }),
  concurrencyReason: responseEnum(UPLOAD_CONCURRENCY_REASONS).optional().meta({
    description:
      'After waiting: for `create_in_flight`, repeat the create with the same key. For `brain_busy`, `part_busy` or `part_interrupted`, resend the part. For `parts_reset`, restart at part 1. For `document_import_in_flight`, repeat completion. Otherwise check upload status.',
  }),
  partTokenReason: responseEnum(UPLOAD_PART_TOKEN_REASONS).optional().meta({
    description:
      'Why a part token failed (`401`): `expired` (refresh and send missing parts), `superseded` (use the latest descriptors), `upload_ended` (restart) or `upload_complete` (repeat completion). Unrecognized tokens return `404`.',
  }),
  capScope: UploadCapScopeSchema.optional().meta({
    description:
      'Which limit was reached, counting `uploading` and `incomplete` uploads in this brain: `member` (yours) or `brain` (everyone’s).',
  }),
  agentHolds: PositiveInt.optional().meta({
    description:
      'Your active uploads in this brain with `agentHold` enabled (set automatically when requesting `descriptors`; expires after 30 minutes idle).',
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
  description: 'Upload error. Optional fields depend on the error type.',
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
