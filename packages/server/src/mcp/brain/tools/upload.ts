import { isStorableAssetName } from '@inkeep/openknowledge-core/asset-naming';
import {
  ASSET_CLASS_PROBE_BYTES,
  cloudAssetClassFor,
  cloudUploadContentType,
} from '@inkeep/openknowledge-core/asset-type';
import { currentDesktopProduct } from '@inkeep/openknowledge-core/constants/product';
import { problemTypeName, type Warning } from '@inkeep/openknowledge-core/public-api';
import {
  type KnownUploadedAsset,
  type KnownUploadedDocument,
  type StoredFileReason,
  takesDocumentImport,
} from '@inkeep/openknowledge-core/schemas/api';
import {
  CLOUD_UPLOAD_LIMITS,
  type InProcessUploadRequest,
  sha256Hex,
  type UploadPlacement,
} from '@inkeep/openknowledge-core/uploads';
import { formatFileSize } from '@inkeep/openknowledge-core/utils/file-size';
import type { ServerContext } from '@modelcontextprotocol/server';
import type { z } from 'zod';
import type { BrainActionAccess } from '../../../brain-action-authority.ts';
import type { BrainProblem } from '../../../brain-responses.ts';
import { getLogger } from '../../../runtime-logger.ts';
import type { DocId } from '../../../storage/doc-id.ts';
import type { BrainToolDoor } from '../generated/binding/brain-host.ts';
import {
  CLAUDE_AI_CLIENT_NAME,
  CUT_SHORT,
  INLINE_UPLOAD_MAX_BYTES,
  largeFileDoorFor,
  type UploadRequestOp,
  type uploadDoorFields,
  type uploadDoorOutput,
  uploadRequest,
} from '../generated/extras/upload.ts';
import type { BrainCaller } from '../shared/caller.ts';
import { refused, type ToolRequestExtra } from '../shared/result.ts';
import { toolActionRefusal } from '../shared/run.ts';
import type { ToolError } from '../shared/schemas.ts';
import { toolResult } from '../shared/tool-result.ts';
import {
  type BrainUploadProblemType,
  type BrainUploadProfile,
  type BrainUploadRefusal,
  quoted,
  storageWarningAnswer,
  uploadToolError,
} from '../shared/upload-answers.ts';

const log = getLogger('mcp:brain-upload');

export type BrainUploadAttribution = Pick<BrainCaller, 'actor' | 'session' | 'writer'> & {
  readonly onBehalfOf: string | null;
};

export interface BrainUploadCredential {
  readonly sessionId?: string;
  readonly clientId?: string;
}

export interface BrainUploadActor {
  readonly authorized: () => boolean;
  readonly principalId: string;
  readonly clientId?: string;
  readonly credential?: BrainUploadCredential;
  readonly attribution?: BrainUploadAttribution;
}

export interface BrainUploadInput {
  readonly request: InProcessUploadRequest;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly ifMatch?: string;
  readonly fromEditor?: true;
}

export type BrainUploadResult<Type extends BrainUploadProblemType = BrainUploadProblemType> =
  | {
      readonly kind: 'uploaded';
      readonly asset: KnownUploadedAsset;
      readonly storedEtag?: string;
      readonly deduped: boolean;
      readonly warnings?: readonly Warning[];
    }
  | BrainUploadRefusal<Type>;

export interface BrainDocumentImportInput {
  readonly name: string;
  readonly folder?: string;
  readonly parentDocName?: string;
  readonly placement?: UploadPlacement;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly summary?: string;
}

export type BrainDocumentImportResult<
  Type extends BrainUploadProblemType = BrainUploadProblemType,
> =
  | {
      readonly kind: 'page';
      readonly id: DocId;
      readonly path: string;
      readonly docName: string;
      readonly docExt?: '.md' | '.mdx' | '';
      readonly deduped: boolean;
    }
  | (Extract<BrainUploadResult, { readonly kind: 'uploaded' }> & {
      readonly storedFileReason?: StoredFileReason;
    })
  | BrainUploadRefusal<Type>
  | { readonly kind: 'problem'; readonly problem: BrainProblem };

export type BrainImportedDocument =
  | {
      readonly kind: 'page';
      readonly document: KnownUploadedDocument;
      readonly docExt?: '.md' | '.mdx' | '';
      readonly deduped: boolean;
    }
  | Exclude<BrainDocumentImportResult, { readonly kind: 'page' }>;

export interface BrainUploadCaller {
  readonly headers?: Readonly<Record<string, string>>;
  readonly actionAccess?: BrainActionAccess;
}

export type BrainUploadOpResult<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | BrainUploadRefusal;

export interface BrainExistingPage {
  readonly path: string;
  readonly docName: string;
  readonly docExt?: '.md' | '.mdx' | '';
  readonly bytes: Uint8Array<ArrayBuffer>;
}

interface BrainUploadPage {
  readonly requestId: string;
  readonly pageUrl: string;
}

export interface BrainUploadOps {
  request(page: {
    readonly name?: string;
    readonly folder?: string;
    readonly client?: string;
    readonly requestId?: string;
  }): Promise<BrainUploadOpResult<BrainUploadPage>>;
}

export interface BrainUploadTools {
  readonly profile?: BrainUploadProfile;
  readonly actionAccess?: BrainActionAccess;
  upload(attribution: BrainUploadAttribution, input: BrainUploadInput): Promise<BrainUploadResult>;
  importDocument(
    attribution: BrainUploadAttribution,
    input: BrainDocumentImportInput,
  ): Promise<BrainImportedDocument>;
  ops?(): BrainUploadOps;
}

const DATA_URI_PREFIX = /^data:[^,]*;base64,/;

const REPLACED_FILE_NAME = 'file';

function decodeBase64(content: string): Uint8Array<ArrayBuffer> | undefined {
  let binary: string;
  try {
    binary = atob(content.replace(DATA_URI_PREFIX, ''));
  } catch {
    return undefined;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

type UploadArgs = Partial<z.infer<z.ZodObject<typeof uploadDoorFields>>>;

type UploadAnswer = Partial<z.infer<typeof uploadDoorOutput>> & { readonly error?: ToolError };

const INLINE_FIELDS = [
  'name',
  'content',
  'size',
  'sha256',
  'folder',
  'parentDocumentPath',
  'placement',
  'replaceAssetId',
  'ifMatch',
  'summary',
] as const;

const INLINE_REQUIRED = ['content', 'size', 'sha256'] as const;

function localPathUnavailableOnThisConnection(): string {
  const { productName, cliCommandName } = currentDesktopProduct();
  return `\`path\` names a file on the agent's computer, and only the local OpenKnowledge MCP on a computer where ${productName} is signed in reads it. This connection reads no files from that computer, so nothing ran. From a shell there, \`${cliCommandName} upload FILE --brain SCOPE/NAME\` sends the file; any other shell can use \`op.kind: "create"\` up to ${formatFileSize(CLOUD_UPLOAD_LIMITS.singlePartMaxSize)}; for a larger file or without the file's bytes, \`op.kind: "request"\` returns a page where the user adds it.`;
}

function localPathUnavailable(client: string | undefined): string {
  return client === CLAUDE_AI_CLIENT_NAME
    ? `\`path\` names a file on a computer, and this connection reads no files, so nothing ran. ${largeFileDoorFor(client)}`
    : localPathUnavailableOnThisConnection();
}

function problemToolError(problem: BrainProblem): ToolError {
  return refused(
    problemTypeName(problem.type),
    problem.title,
    problem.status >= 500 && problem.status !== 501,
  ).error;
}

function uploadedAnswer(
  result: Extract<BrainUploadResult, { readonly kind: 'uploaded' }>,
): UploadAnswer {
  const { asset, storedEtag } = result;
  return {
    asset,
    ...(storedEtag === undefined ? {} : { storedEtag }),
    deduped: result.deduped,
    ...storageWarningAnswer(result.warnings),
    error: undefined,
  };
}

function importAnswer(
  result: BrainImportedDocument,
  fileName: string,
  profile: BrainUploadProfile | undefined,
): UploadAnswer {
  switch (result.kind) {
    case 'page':
      return {
        kind: 'document',
        document: result.document,
        ...(result.docExt === undefined ? {} : { docExt: result.docExt }),
        deduped: result.deduped,
        ...storageWarningAnswer(undefined),
        error: undefined,
      };
    case 'uploaded':
      return {
        kind: 'asset',
        ...uploadedAnswer(result),
        ...(result.storedFileReason === undefined
          ? {}
          : { storedAssetReason: result.storedFileReason }),
      };
    case 'refused':
      return { error: uploadToolError(result, profile, fileName) };
    case 'problem':
      return { error: problemToolError(result.problem) };
  }
}

async function runInline(
  uploads: BrainUploadTools,
  attribution: BrainUploadAttribution,
  args: UploadArgs,
  client: string | undefined,
): Promise<UploadAnswer> {
  const profile = uploads.profile;
  const largeFileDoor = profile?.largeFileDoor ?? largeFileDoorFor(client);
  const missing = INLINE_REQUIRED.filter((field) => args[field] === undefined);
  if (missing.length > 0)
    return refused(
      'invalid-request',
      `An upload without \`op\` carries the file inline and needs ${missing.map((field) => `\`${field}\``).join(', ')}. ${largeFileDoor}`,
    );
  const { content, size } = args as UploadArgs & {
    readonly content: string;
    readonly size: number;
    readonly sha256: string;
  };
  if (size > INLINE_UPLOAD_MAX_BYTES)
    return refused(
      'payload-too-large',
      `${args.name === undefined ? 'The file' : quoted(args.name)} is ${size} bytes, over the ${formatFileSize(INLINE_UPLOAD_MAX_BYTES)} limit for inline \`content\`, so nothing was saved. ${largeFileDoor}`,
    );
  const replacing = args.replaceAssetId !== undefined;
  if (!replacing && args.name === undefined)
    return refused(
      'invalid-arguments',
      'Pass `name`, the file name with its extension. Only a replacement can leave it out. Nothing was saved.',
    );
  if (replacing && [args.folder, args.parentDocumentPath, args.placement].some(Boolean))
    return refused(
      'invalid-arguments',
      '`replaceAssetId` keeps the file where it is, so it takes no `folder`, `parentDocumentPath` or `placement`. Nothing was saved.',
    );
  if (replacing !== (args.ifMatch !== undefined))
    return refused(
      'invalid-arguments',
      'Pass `replaceAssetId` and `ifMatch` together: the file to replace and the etag of the version you mean to replace, the `storedEtag` its last upload returned or, when that answer has none, its `asset.etag`. Nothing was saved.',
    );
  const bytes = decodeBase64(content);
  if (bytes === undefined)
    return refused('invalid-request', `\`content\` is not valid base64. ${CUT_SHORT}`);
  if (bytes.byteLength !== size)
    return refused(
      'content-mismatch',
      `\`content\` decodes to ${bytes.byteLength} bytes but \`size\` is ${size}. ${CUT_SHORT}`,
    );
  const sha256 = (args.sha256 as string).toLowerCase();
  if ((await sha256Hex(bytes)) !== sha256)
    return refused('content-mismatch', `\`content\` does not hash to \`sha256\`. ${CUT_SHORT}`);
  const placement = {
    ...(args.folder === undefined ? {} : { folder: args.folder }),
    ...(args.parentDocumentPath === undefined ? {} : { parentDocName: args.parentDocumentPath }),
    ...(args.placement === undefined ? {} : { placement: args.placement }),
  };
  if (!replacing && args.name !== undefined && takesDocumentImport(args.name, bytes.byteLength))
    return importAnswer(
      isStorableAssetName(args.name)
        ? await uploads.importDocument(attribution, {
            name: args.name,
            ...placement,
            bytes,
            ...(args.summary === undefined ? {} : { summary: args.summary }),
          })
        : {
            kind: 'refused',
            type: 'urn:openknowledge:error:asset-name-refused',
            nameReason: 'invalid-name',
          },
      args.name,
      profile,
    );
  const name = args.name ?? REPLACED_FILE_NAME;
  const assetClass = await cloudAssetClassFor(name, bytes.subarray(0, ASSET_CLASS_PROBE_BYTES));
  const result = await uploads.upload(attribution, {
    request: {
      name,
      size,
      contentType: cloudUploadContentType(assetClass),
      sha256,
      ...placement,
      ...(args.replaceAssetId === undefined
        ? { matchCollisionCandidates: true }
        : { replaceAssetId: args.replaceAssetId }),
    },
    bytes,
    ...(args.ifMatch === undefined ? {} : { ifMatch: args.ifMatch }),
  });
  if (result.kind === 'refused') return { error: uploadToolError(result, profile, args.name) };
  return uploadedAnswer(result);
}

async function runRequest(
  uploads: BrainUploadTools,
  op: UploadRequestOp,
  client: string | undefined,
): Promise<Record<string, unknown>> {
  if (uploads.ops === undefined)
    return refused(
      'not-implemented',
      '`request` is not available on this connection, so nothing ran. Pass the file inline without `op`.',
    );
  const page = await uploads.ops().request({
    ...(op.name === undefined ? {} : { name: op.name }),
    ...(op.folder === undefined ? {} : { folder: op.folder }),
    ...(client === undefined ? {} : { client }),
  });
  if (page.kind === 'refused') return { error: uploadToolError(page) };
  return { ...page.value, uploadStatus: 'pending' };
}

type UploadDoorCall =
  | { readonly kind: 'local-path' }
  | { readonly kind: 'inline' }
  | {
      readonly kind: 'misplaced-inline-fields';
      readonly fields: readonly string[];
      readonly opKind: unknown;
    }
  | { readonly kind: 'request'; readonly op: UploadRequestOp };

function uploadDoorCall(args: Record<string, unknown>): UploadDoorCall | undefined {
  if (args.path !== undefined) return { kind: 'local-path' };
  const op = args.op as { readonly kind?: unknown } | undefined;
  if (op === undefined) return { kind: 'inline' };
  const fields = INLINE_FIELDS.filter((field) => args[field] !== undefined);
  if (fields.length > 0) return { kind: 'misplaced-inline-fields', fields, opKind: op.kind };
  if (op.kind === uploadRequest.op) return { kind: 'request', op: op as UploadRequestOp };
  return undefined;
}

const SUMMARY_WITH_OP =
  'With `op`, pass `summary` inside `op` on `op.kind: "complete"`, the only op that takes it.';

const SUMMARY_WITH_REQUEST_OP =
  '`op.kind: "request"` takes no `summary`: a file the user adds on the request page records none. Call it again without `summary`.';

const SUMMARY_WITH_UNAVAILABLE_REQUEST_OP =
  '`op.kind: "request"` takes no `summary`, and `request` is not available on this connection. Pass the file inline without `op`, with `summary` beside it.';

function summaryWithOp(opKind: unknown, requestAvailable: boolean): string {
  if (opKind !== uploadRequest.op) return SUMMARY_WITH_OP;
  return requestAvailable ? SUMMARY_WITH_REQUEST_OP : SUMMARY_WITH_UNAVAILABLE_REQUEST_OP;
}

const FILE_FIELDS_WITH_CREATE_OP =
  'With `op.kind: "create"`, pass `size` and `sha256` inside `op`, and the file\'s name and place inside `op.target`: for a `new` target, `name`, which goes to the brain attachment folder unless you add `folder`, or `placement` with `parentDocumentPath`, never both; for a `replace` target, `assetId` and `ifMatch`.';

const FILE_FIELDS_WITH_REQUEST_OP =
  'With `op.kind: "request"`, pass `name` and `folder` inside `op`; the user adds the file on the request page.';

function fileFieldsWithOp(
  fileFields: readonly string[],
  opKind: unknown,
  requestAvailable: boolean,
): string {
  const verb = fileFields.length === 1 ? 'belongs' : 'belong';
  const named = `${fileFields.map((field) => `\`${field}\``).join(', ')} ${verb} to the inline upload without \`op\`.`;
  if (opKind === 'create') return `${named} ${FILE_FIELDS_WITH_CREATE_OP}`;
  if (opKind === uploadRequest.op && requestAvailable)
    return `${named} ${FILE_FIELDS_WITH_REQUEST_OP}`;
  return named;
}

function misplacedInlineFields(
  fields: readonly string[],
  opKind: unknown,
  requestAvailable: boolean,
): string {
  const fileFields = fields.filter((field) => field !== 'summary');
  return [
    ...(fileFields.length === 0 ? [] : [fileFieldsWithOp(fileFields, opKind, requestAvailable)]),
    ...(fileFields.length === fields.length ? [] : [summaryWithOp(opKind, requestAvailable)]),
  ].join(' ');
}

async function runDoor(
  uploads: BrainUploadTools,
  call: UploadDoorCall,
  args: Record<string, unknown>,
  context: ServerContext,
  caller: (extra: ToolRequestExtra | undefined) => BrainCaller,
  clientName: (extra: ToolRequestExtra | undefined) => string | undefined,
): Promise<Record<string, unknown>> {
  const { actor, session, onBehalfOf, writer } = caller(context);
  switch (call.kind) {
    case 'local-path':
      return refused('local-path-unavailable', localPathUnavailable(clientName(context)));
    case 'inline':
      await uploads.actionAccess?.require();
      return runInline(
        uploads,
        {
          actor,
          session,
          onBehalfOf: onBehalfOf || null,
          ...(writer === undefined ? {} : { writer }),
        },
        args as UploadArgs,
        clientName(context),
      );
    case 'misplaced-inline-fields':
      return refused(
        'invalid-request',
        misplacedInlineFields(call.fields, call.opKind, uploads.ops !== undefined),
      );
    case 'request':
      await uploads.actionAccess?.require();
      return runRequest(uploads, call.op, clientName(context));
  }
}

export function uploadDoor(
  uploads: BrainUploadTools,
  caller: (extra: ToolRequestExtra | undefined) => BrainCaller,
  clientName: (extra: ToolRequestExtra | undefined) => string | undefined = () => undefined,
): BrainToolDoor {
  return (args, context) => {
    const call = uploadDoorCall(args);
    if (call === undefined) return undefined;
    return runDoor(uploads, call, args, context, caller, clientName).then(
      toolResult,
      (error: unknown) => {
        const action = toolActionRefusal(context, error);
        if (action) return toolResult({ error: action });
        log.warn({ err: error }, 'the upload threw; nothing is reported as saved');
        return toolResult({
          error: uploadToolError({
            kind: 'refused',
            type: 'urn:openknowledge:error:internal',
          }),
        });
      },
    );
  };
}
