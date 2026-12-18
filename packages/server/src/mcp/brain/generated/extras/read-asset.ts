import {
  listPublicApiProcedures,
  problemTypeName,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { AssetVersionSchema, type UploadProblemType } from '@inkeep/openknowledge-core/uploads';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { getLogger } from '../../../../runtime-logger.ts';
import type { ToolOperation } from '../../definitions/derive.ts';
import { setToolCallAttributes } from '../../shared/result.ts';
import { toolResult } from '../../shared/tool-result.ts';
import { ATTACHABLE_IMAGE_TYPES, withImages } from '../../tools/exec-files.ts';
import { apiOperation, type FederatedApiOperation } from '../tools/operations.ts';
import { READ_FILE_IMAGE_MAX_BYTES } from '../tools/registry.ts';
import {
  AssetNotReadySchema,
  type UploadRead,
  UploadReadSchema,
  uploadRead,
} from './record-ids.ts';

export type BrainStoredBytes =
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array }
  | { readonly kind: 'changed' }
  | { readonly kind: 'gone' }
  | { readonly kind: 'not-found' };

export interface BrainFileReads {
  storedBytes(
    assetId: string,
    version: string | undefined,
    expected: { readonly etag: string; readonly maxBytes: number },
  ): Promise<BrainStoredBytes>;
}

const VERSION_UNREADABLE_MESSAGE =
  'The bytes of this version are no longer stored, so it cannot be read. Retrying will not help; list the versions again and pick another.';

const log = getLogger('mcp:read-asset');

const ASSET_NOT_READY: UploadProblemType = 'urn:openknowledge:error:asset-not-ready';
const ASSET_NOT_FOUND: UploadProblemType = 'urn:openknowledge:error:asset-not-found';
const NOT_FOUND_MESSAGE = 'No accessible file matches that path or file ID.';
const NAMES_NO_FILE = toolResult({
  error: {
    code: problemTypeName(ASSET_NOT_FOUND),
    message: NOT_FOUND_MESSAGE,
    retryable: false,
    data: { type: ASSET_NOT_FOUND },
  },
});

const [fileByPath] = listPublicApiProcedures({
  brains: { assets: { lookup: publicApiContract.brains.assets.lookup } },
});
const [fileById] = listPublicApiProcedures({
  brains: { assets: { get: publicApiContract.brains.assets.get } },
});
const [fileVersionById] = listPublicApiProcedures({
  brains: { assets: { versions: { get: publicApiContract.brains.assets.versions.get } } },
});

const READ_BY_ID = apiOperation(fileById, 'read_asset');
const READ_VERSION_BY_ID = apiOperation(fileVersionById, 'read_asset');
const LinkedAssetVersionSchema = AssetVersionSchema.pick({
  contentType: true,
  size: true,
  etag: true,
  link: true,
  expiresAt: true,
}).required({ link: true, expiresAt: true });

function readVersionOf({ path, assetId }: UploadRead): FederatedApiOperation {
  return {
    ...READ_VERSION_BY_ID,
    fitAnswer: (answer) => uploadRead({ ...LinkedAssetVersionSchema.parse(answer), path }, assetId),
  };
}

const URL_DOT_SEGMENTS: ReadonlySet<unknown> = new Set(['.', '..']);

export const UPLOAD_READS_BY_INPUT = [
  { selector: ['assetId', { field: 'version', absent: true }], operation: READ_BY_ID.operation },
  { selector: ['assetId', 'version'], operation: READ_BY_ID.operation },
  { selector: ['assetId', 'version'], operation: READ_VERSION_BY_ID.operation },
  { selector: ['version', { field: 'assetId', absent: true }], operation: fileByPath },
  {
    selector: ['version', { field: 'assetId', absent: true }],
    operation: READ_VERSION_BY_ID.operation,
  },
] as const satisfies readonly ToolOperation[];

export interface ToolApiStep {
  readonly op: FederatedApiOperation;
  readonly fields: Record<string, unknown>;
}

export type ToolApiCall =
  | (ToolApiStep & {
      readonly settle?: (result: CallToolResult) => CallToolResult;
      readonly next?: (answer: unknown) => ToolApiStep;
      readonly refused?: never;
    })
  | { readonly refused: CallToolResult };

export async function runToolApiCall(
  call: Extract<ToolApiCall, ToolApiStep>,
  run: (step: ToolApiStep) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  const answered = await run(call);
  const first = call.settle === undefined ? answered : call.settle(answered);
  if (call.next === undefined || first.isError) return first;
  return run(call.next(first.structuredContent));
}

function readyAsset(result: CallToolResult): CallToolResult {
  if (result.isError) return result;
  const notReady = AssetNotReadySchema.safeParse(result.structuredContent);
  if (!notReady.success) return result;
  const uploading = notReady.data.uploadStatus !== 'incomplete';
  return toolResult({
    error: {
      code: problemTypeName(ASSET_NOT_READY),
      message: uploading
        ? 'The file is still uploading. Try again once its upload completes.'
        : 'The file is unavailable because its upload did not finish. Ask someone with edit access to upload it again.',
      retryable: uploading,
    },
  });
}

function invalidArguments(message: string): CallToolResult {
  return toolResult({ error: { code: 'invalid-arguments', message, retryable: false } });
}

function namedCount(...targets: readonly unknown[]): number {
  return targets.filter((target) => target !== undefined).length;
}

export const REFERENCE_NEEDS_DOCUMENT_ID = 'reference requires documentId.';

function brainReadRefusal({
  assetId,
  path,
  reference,
}: Record<string, unknown>): CallToolResult | undefined {
  if (reference !== undefined)
    return invalidArguments(
      `${REFERENCE_NEEDS_DOCUMENT_ID} Without documentId, name the file by path or assetId.`,
    );
  if (namedCount(path, assetId) !== 1)
    return invalidArguments('Give exactly one of path and assetId.');
  return undefined;
}

function documentReadRefusal({
  assetId,
  path,
  reference,
}: Record<string, unknown>): CallToolResult | undefined {
  if (assetId !== undefined)
    return invalidArguments(
      'With documentId, name the file by path or by the reference the document embeds it with. A brain member reads a file by assetId without documentId.',
    );
  if (namedCount(path, reference) !== 1)
    return invalidArguments('Give exactly one of path and reference.');
  return undefined;
}

export function uploadReadCall(
  byPath: FederatedApiOperation,
  fields: Record<string, unknown>,
): ToolApiCall {
  const { version, ...named } = fields;
  const { assetId, documentId } = named;
  const refused = documentId !== undefined ? documentReadRefusal(named) : brainReadRefusal(named);
  if (refused !== undefined) return { refused };
  if (URL_DOT_SEGMENTS.has(version))
    return {
      refused: invalidArguments('version must be a version ID from the file’s version list.'),
    };
  if (URL_DOT_SEGMENTS.has(assetId)) return { refused: NAMES_NO_FILE };
  const current = {
    settle: readyAsset,
    ...(assetId === undefined
      ? { op: byPath, fields: named }
      : { op: { ...READ_BY_ID, op: byPath.op }, fields: { assetId } }),
  };
  if (version === undefined) return current;
  return {
    ...current,
    next: (answer) => {
      const file = UploadReadSchema.parse(answer);
      return {
        op: { ...readVersionOf(file), op: byPath.op },
        fields: { assetId: file.assetId, version, includeDownloadLink: true },
      };
    },
  };
}

function errorType(result: CallToolResult): { type?: unknown } | undefined {
  const body = result.structuredContent;
  const error =
    typeof body === 'object' && body !== null && 'error' in body ? body.error : undefined;
  if (typeof error !== 'object' || error === null || !('data' in error)) return undefined;
  const data = error.data;
  return typeof data === 'object' && data !== null ? data : undefined;
}

export function uploadReadAnswer(
  result: CallToolResult,
  args: Record<string, unknown>,
  reads: 'project' | 'guest',
): CallToolResult {
  const data = errorType(result);
  if (data?.type === ASSET_NOT_FOUND) {
    const notFound =
      args.documentId === undefined
        ? NOT_FOUND_MESSAGE
        : 'No accessible file matches that reference or path.';
    return toolResult({
      error: {
        code: problemTypeName(ASSET_NOT_FOUND),
        message:
          reads === 'guest'
            ? notFound
            : `${notFound} Read pages and other text files with \`exec\` (\`cat\`).`,
        retryable: false,
      },
    });
  }
  return result;
}

export async function withSmallImage(
  result: CallToolResult,
  args: Record<string, unknown>,
  reads: BrainFileReads | undefined,
): Promise<CallToolResult> {
  if (reads === undefined || result.isError || args.documentId !== undefined) return result;
  const asset = UploadReadSchema.safeParse(result.structuredContent);
  if (!asset.success) return result;
  const { path, contentType, size, assetId } = asset.data;
  if (!ATTACHABLE_IMAGE_TYPES.has(contentType)) return result;
  if (size > READ_FILE_IMAGE_MAX_BYTES) {
    setToolCallAttributes({ image: 'over-budget' });
    return result;
  }
  try {
    const stored = await reads.storedBytes(
      assetId,
      typeof args.version === 'string' ? args.version : undefined,
      { etag: asset.data.etag, maxBytes: READ_FILE_IMAGE_MAX_BYTES },
    );
    setToolCallAttributes({ image: stored.kind === 'bytes' ? 'shown' : 'unreadable' });
    if (stored.kind === 'gone')
      return toolResult({
        error: {
          code: 'version-unreadable',
          message: VERSION_UNREADABLE_MESSAGE,
          retryable: false,
        },
      });
    if (stored.kind === 'not-found' || stored.kind === 'changed') return result;
    const data = Buffer.from(stored.bytes).toString('base64');
    return withImages({ ...result, content: result.content ?? [] }, [
      { path, type: contentType, size, data },
    ]);
  } catch (error) {
    setToolCallAttributes({ image: 'unreadable' });
    log.warn({ err: error }, 'read_asset could not read an image it would show');
    return result;
  }
}
