import { UPLOADS_DIRNAME } from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import {
  currentDesktopProduct,
  userHomeDisplayPath,
} from '@inkeep/openknowledge-core/constants/product';
import { type WarningCode, warningsField } from '@inkeep/openknowledge-core/public-api';
import {
  DocumentSchema,
  ImportedDocumentExtensionSchema,
  StoredFileReasonSchema,
  UploadedAssetSchema,
} from '@inkeep/openknowledge-core/schemas/api';
import {
  CLOUD_UPLOAD_LIMITS,
  NewUploadTargetSchema,
  ReplaceUploadTargetSchema,
  refusingFolderWithPlacement,
  UploadCreateRequestSchema,
  UploadRequestIdSchema,
  UploadSha256Schema,
} from '@inkeep/openknowledge-core/uploads';
import { formatFileSize } from '@inkeep/openknowledge-core/utils/file-size';
import { z } from 'zod';
import { summaryArg } from '../../shared/schemas.ts';
import type { DoorHandWrittenOp } from './types.ts';

export const INLINE_UPLOAD_MAX_BYTES = 4 * 1024 * 1024;

export const STORAGE_QUOTA_WARNING_CODE = 'storage_near_limit' satisfies WarningCode;

const RUNNING_APP = currentDesktopProduct();

const APP = RUNNING_APP.productName;

const APP_CLI = RUNNING_APP.cliCommandName;

const APP_UPLOADS_FOLDER = userHomeDisplayPath(RUNNING_APP, UPLOADS_DIRNAME);

const PRACTICAL_INLINE_LIMIT = 'about 100 KB';

const REQUEST_DOOR = '`op.kind: "request"` gives the user a page to add it';

const INLINE_DOOR = `the whole file as base64 in \`content\`, practical only up to ${PRACTICAL_INLINE_LIMIT}`;

export const LARGE_FILE_DOOR = `Doors, best first: with the ${APP} app on this computer, pass the file's absolute \`path\` through its local OpenKnowledge MCP; in a shell where \`${APP_CLI}\` is installed, run \`${APP_CLI} upload FILE --brain SCOPE/NAME\`; in another shell that can reach OpenKnowledge Cloud, \`op.kind: "create"\` up to ${formatFileSize(CLOUD_UPLOAD_LIMITS.singlePartMaxSize)}; for a larger file or without its bytes, ${REQUEST_DOOR}; with no such shell, as in a claude.ai or Claude app chat whose sandbox cannot reach OpenKnowledge, call \`op.kind: "request"\` first; last, ${INLINE_DOOR}.`;

export const CLAUDE_AI_CLIENT_NAME = 'Anthropic/ClaudeAI';

const SANDBOXED_FILE_DOOR = `Doors, best first in this chat: its sandbox cannot reach OpenKnowledge unless an organization owner allows \`app.openknowledge.com\`, so ${REQUEST_DOOR}; else ${INLINE_DOOR}.`;

export function largeFileDoorFor(client: string | undefined): string {
  return client === CLAUDE_AI_CLIENT_NAME ? SANDBOXED_FILE_DOOR : LARGE_FILE_DOOR;
}

export const CUT_SHORT =
  'The base64 was probably cut short or altered in transit; resend the whole file. Nothing was saved.';

const newFile = NewUploadTargetSchema.shape;

export const uploadCreateTarget = z
  .discriminatedUnion('kind', [
    refusingFolderWithPlacement(
      z.strictObject({
        kind: newFile.kind,
        name: z.string().meta({
          description:
            'File name, including its extension, stored exactly as given. A name already taken with the same spelling gets a numbered suffix. A name that differs from one already in its folder only by letter case or Unicode form answers 409 `asset-name-refused` with `nameReason` `case_clash`. A name that is empty, `.` or `..`, contains `/` or NUL, or is over 255 UTF-8 bytes answers 409 `asset-name-refused` with `nameReason` `invalid_name`.',
        }),
        folder: newFile.folder,
        parentDocumentPath: newFile.parentDocumentPath,
        placement: newFile.placement,
      }),
    ).meta({
      description:
        'A new file, stored in the brain attachment folder unless `folder` names its folder or `placement` and `parentDocumentPath` choose it. Send `folder` or `placement`, not both.',
    }),
    ReplaceUploadTargetSchema,
  ])
  .meta({
    description:
      'Where the file goes: `kind: "new"` stores a new file, and `kind: "replace"` overwrites the content of the file `assetId` names, keeping its path and links.',
  });

export const uploadCreateSha256 = UploadSha256Schema.meta({
  description:
    'SHA-256 of the whole file, as 64 lowercase hexadecimal digits. For a `new` target, when the destination folder already holds a file of the same name with this digest, the answer can be `kind` `existing_asset` naming that file instead of a new upload; a `replace` answers `existing_asset` only when it repeats a replace that already completed.',
});

export const uploadCreateRequestId = UploadRequestIdSchema.optional().meta({
  description:
    'Upload request this upload answers. List your uploads with this `requestId` to find it.',
});

const folder = newFile.folder.describe(
  'Optional. Brain folder to put the file in, such as `images`.',
);
const parentDocumentPath = newFile.parentDocumentPath.describe(
  'Optional. Full path of the page the file belongs to, from the brain root, such as `notes/plan.md`, not a path on this computer.',
);
const placement = newFile.placement.describe(
  'Optional, with `parentDocumentPath`. `parent_dir` puts the file beside the page and ignores the attachment folder setting.',
);

export const uploadDoorFields = {
  name: newFile.name
    .min(1)
    .optional()
    .describe(
      'Inline: file name, such as `diagram.png` or `Makefile`. Not a path. A Cloud brain keeps the name as given; a local brain replaces characters other than letters, digits, spaces, `.`, `-` and `_` with `_` and drops a leading `.` or `_`. If the name is taken, a new file gets a numbered suffix. For an inline asset with identical bytes, Cloud can return an existing numbered copy with `deduped: true`. Check `asset.path` or `document.path` for the actual name. A `.md` or `.mdx` name is eligible to become a page, and a code, config, text or diagram name is eligible to become a text document; SVG, oversize, non-UTF-8, protected-location and same-named-page cases remain stored files. Required unless `replaceAssetId` is set; a replaced file keeps its name.',
    ),
  content: z.string().optional().describe('Inline: the whole file as base64.'),
  size: UploadCreateRequestSchema.shape.size
    .optional()
    .describe('Inline: byte length of the file before base64 encoding.'),
  sha256: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/)
    .optional()
    .describe('Inline: hex SHA-256 of the file before base64 encoding.'),
  folder,
  parentDocumentPath,
  placement,
  replaceAssetId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Inline, optional. The ID of a file to overwrite in place, keeping its path and links: `asset.id` from an inline or `path` upload or from a `create` answer of kind `existing_asset`, or `result.asset.id` from `complete`. Needs `ifMatch`; takes no `folder`, `parentDocumentPath` or `placement`.',
    ),
  ifMatch: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Inline, with `replaceAssetId`: the etag of the version you mean to replace: `result.storedEtag` from `complete` (the version that upload stored), `storedEtag` from an inline or `path` upload, or `asset.etag` from a `path` upload of `kind` `asset` or a `create` answer of kind `existing_asset` (the file’s current version when it answered). A file changed since that etag is refused.',
    ),
  summary: summaryArg.describe(
    'Optional, inline or with `path`; with `op`, pass it inside `op` on `op.kind: "complete"` instead, and omit it for `op.kind: "request"`: a file the user adds on its request page records none. One-line user-outcome description of the upload, recorded in the history of the page or text document the file becomes and shown as a bullet in its timeline, cut to 80 characters. Not recorded when the file is stored as a file, or for a `replaceAssetId` replacement.',
  ),
  path: z
    .string()
    .min(1)
    .optional()
    .describe(
      `Optional, instead of \`content\` and \`op\`. Absolute path of a file on this computer. Only the local OpenKnowledge MCP on a computer where ${APP} is signed in reads it, and only from the folders synced with the brain or the uploads folder of ${APP}, \`${APP_UPLOADS_FOLDER}\`, which also holds the files the user attached in its agent chat. Keys, credentials, environment files and files in a git folder are never uploaded. For any other file outside those folders, first copy it into the uploads folder with your own tools, then pass the copy's path. The bytes never pass through you. \`name\` renames the file; \`folder\`, \`parentDocumentPath\` and \`placement\` place it. An \`uploadStatus\` of \`uploading\` means the upload is still running: check it with \`op.kind: "get"\` and its \`uploadId\`.`,
    ),
};

export const uploadDoorOutput = z.object({
  kind: z
    .enum(['document', 'asset', 'upload', 'existing_asset', 'existing_document'])
    .optional()
    .describe(
      'For an inline or `path` upload that became a document import, `document` when it became a page or text document, or `asset` when it stayed a read-only asset. For `create`, `upload` when a new upload was reserved, `existing_asset` with the file in `asset` or `existing_document` with the page or text document in `document` when the destination of a `new` target already holds the bytes, or `existing_asset` when a `create` repeats one that already completed. `complete` answers the upload, with what it made in `result`, the file in `result.asset` or the page or text document in `result.document`.',
    ),
  docExt: ImportedDocumentExtensionSchema.optional().describe(
    'Exact extension of a completed imported document; empty for a text document.',
  ),
  storedAssetReason: StoredFileReasonSchema.optional().describe(
    'Why a completed document import remained a read-only file.',
  ),
  asset: UploadedAssetSchema.optional().describe(
    'The file, as `brains_assets_get` answers it without `link` and `expiresAt`: the file an inline upload or an upload by `path` stored or found, or the file a `create` of kind `existing_asset` found.',
  ),
  storedEtag: z
    .string()
    .min(1)
    .optional()
    .describe(
      'For an inline upload or an upload by `path` that stored a file: the version tag of the version it stored, to send as `ifMatch` with `replaceAssetId`. When the file was already there (`deduped`), the version an earlier upload of the same file stored, which differs from `asset.etag` if the file was replaced since, or else the version it found. Absent while an upload by `path` is still running, when the file could not be read back, when an upload by `path` stayed a file (`kind` `asset`), whose `asset.etag` is the file’s version when it answered, or when no version was returned.',
    ),
  document: DocumentSchema.optional().describe(
    'The page or text document, as `brains_documents_get` answers it without `capabilities`: the document an inline upload or an upload by `path` made or found, or the one a `create` of kind `existing_document` found.',
  ),
  deduped: z.boolean().optional(),
  uploadId: z.string().nullable().optional(),
  uploadStatus: z
    .string()
    .meta({ examples: ['pending', 'uploading', 'complete', 'incomplete'] })
    .optional(),
  size: z.number().int().optional(),
  localPath: z.string().optional(),
  warnings: warningsField,
});

export const pathDoorAnswer = uploadDoorOutput
  .extend({
    uploadStatus: z.string().meta({ examples: ['uploading', 'complete'] }),
    path: z
      .string()
      .optional()
      .describe(
        'Where the file goes, sent only while the upload is still running or when the file landed but could not be read back. Otherwise read `asset.path` or `document.path`.',
      ),
    src: z
      .string()
      .optional()
      .describe('File name the upload was given. It can differ from the requested `name`.'),
  })
  .required({ localPath: true, uploadStatus: true })
  .meta({
    description:
      'Answer to an upload by `path`: `localPath` is the file read on this computer, and `uploadStatus` says whether it landed or is still uploading. A landed file is in `asset`, with `storedEtag` unless it was read as a document and stayed a file (`kind` `asset`), and a page or text document in `document`.',
  });

export type PathDoorAnswer = z.infer<typeof pathDoorAnswer>;

const requestBranch = z
  .strictObject({
    kind: z.literal('request'),
    name: newFile.name.min(1).optional().describe('Optional. Suggested file name.'),
    folder,
  })
  .meta({
    description:
      'Give the user a page where they add the file; find the file once it lands with `list` and the returned `requestId`',
  });

export type UploadRequestOp = z.infer<typeof requestBranch>;

export const uploadRequest: DoorHandWrittenOp = {
  op: 'request',
  effect: 'create',
  branch: requestBranch,
  output: z.object({
    requestId: UploadRequestIdSchema.optional(),
    pageUrl: z.string().optional(),
    uploadStatus: z.literal('pending').optional(),
  }),
};
