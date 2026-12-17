import type { OpenAPIV3_1 } from '@orpc/openapi';
import { z } from 'zod';
import {
  ASSET_DELIVERY_BYTES,
  ASSET_DELIVERY_HEADER,
  ASSET_DISPOSITION_PARAM,
  ASSET_DISPOSITIONS,
  ASSET_DOWNLOAD_NAME_PARAM,
  ASSET_ETAG_PARAM,
} from '../constants/asset-links.ts';
import { ResourceIdSchemas } from '../resource-ids.ts';
import { problemType } from '../schemas/api/_envelope.ts';
import { CONNECTION_TYPE_PARAMETER } from './agent-headers.ts';
import {
  ASSET_DOWNLOAD_PERMISSION,
  ASSET_DOWNLOAD_ROUTES,
  assetDownloadPath,
} from './brain-routes.ts';
import { credentialPolicySecurity } from './credential-policy.ts';
import { problemTypeField } from './errors/problem-type-field.ts';
import { BrainApiIdSchema } from './families/shared.ts';
import { TransferInvalidRequestSchema } from './file-transfer-openapi.ts';
import { type GuardedOperation, RETRY_AFTER_HEADERS } from './guard-refusals.ts';
import type { ListedError } from './openapi-document-builders.ts';
import { ERROR_BODY_REF } from './openapi-unlisted.ts';
import { renderPermissionDescription } from './permission.ts';
import { idFormsDescription } from './resource-id-descriptions.ts';
import { operationTag } from './tools/operation-tool.ts';

function inputSchema(schema: z.ZodType): OpenAPIV3_1.SchemaObject {
  const { $schema: _dialect, ...converted } = z.toJSONSchema(schema, { io: 'input' });
  return converted as OpenAPIV3_1.SchemaObject;
}

const brainId: OpenAPIV3_1.ParameterObject = {
  in: 'path',
  name: 'brainId',
  required: true,
  schema: inputSchema(BrainApiIdSchema),
};

const assetId: OpenAPIV3_1.ParameterObject = {
  in: 'path',
  name: 'assetId',
  required: true,
  description: `Asset ID. Stays the same when the file moves or changes name. ${idFormsDescription('asset')}`,
  schema: inputSchema(ResourceIdSchemas.asset),
};

const version: OpenAPIV3_1.ParameterObject = {
  in: 'path',
  name: 'version',
  required: true,
  description: 'Asset version ID from `brains_assets_versions_list`.',
  schema: inputSchema(ResourceIdSchemas.assetVersion),
};

const disposition: OpenAPIV3_1.ParameterObject = {
  in: 'query',
  name: ASSET_DISPOSITION_PARAM,
  required: false,
  description:
    'Delivery mode: `inline` (default; displays supported files in-browser) or `attachment` (downloads the file). Values are case-sensitive. Empty or unknown values return `400`.',
  schema: { type: 'string', enum: [...ASSET_DISPOSITIONS] },
};

const filename: OpenAPIV3_1.ParameterObject = {
  in: 'query',
  name: ASSET_DOWNLOAD_NAME_PARAM,
  required: false,
  description:
    'Suggested filename for `disposition=attachment`. The server keeps the original extension and uses the stored name if the requested name is invalid.',
  schema: { type: 'string' },
};

const delivery: OpenAPIV3_1.ParameterObject = {
  in: 'header',
  name: ASSET_DELIVERY_HEADER,
  required: false,
  description: `Set to \`${ASSET_DELIVERY_BYTES}\` to download the file directly.`,
  schema: { type: 'string', enum: [ASSET_DELIVERY_BYTES] },
};

const connectionType: OpenAPIV3_1.ParameterObject = {
  in: 'header',
  name: CONNECTION_TYPE_PARAMETER.name,
  required: false,
  description: CONNECTION_TYPE_PARAMETER.description,
  schema: { type: 'string', ...CONNECTION_TYPE_PARAMETER.schema },
};

const byteReadHeaders: OpenAPIV3_1.ParameterObject[] = [
  {
    in: 'header',
    name: 'Range',
    required: false,
    description:
      'Byte ranges such as `bytes=0-1023`. Direct downloads drop unsatisfiable ranges: one left returns `206`, none `416`. Several left, malformed headers or other units return the full file. Redirects ignore this header.',
    schema: { type: 'string' },
  },
  {
    in: 'header',
    name: 'If-Range',
    required: false,
    description:
      'Applies `Range` only if this matches the version’s strong `ETag`; otherwise returns the full file (local servers always return the full file).',
    schema: { type: 'string' },
  },
  {
    in: 'header',
    name: 'If-Match',
    required: false,
    description:
      'Cloud checks `*` or a list of strong tags when serving bytes. The redirect skips this check. The signed URL checks any forwarded header against its own `ETag`. Only `*` matches an existing local file.',
    schema: { type: 'string' },
  },
  {
    in: 'header',
    name: 'If-None-Match',
    required: false,
    description:
      'Direct cloud downloads return `304` for `*` or a list containing the version’s `ETag`, including a weak match. Local servers ignore this header.',
    schema: { type: 'string' },
  },
];

const ERROR_BODY = { $ref: ERROR_BODY_REF };

const refusedBeforeTheOperation = () =>
  ({
    'application/json': { schema: { oneOf: [ERROR_BODY] } },
  }) satisfies OpenAPIV3_1.ResponseObject['content'];

type DownloadResponse = OpenAPIV3_1.ResponseObject;

const REFUSALS_BY_HOST =
  'See [Errors and limits](#tag/errors-and-limits) for download errors on each host.';

const servedBytesHeaders = {
  ETag: {
    description: '`ETag` of the asset version returned. Only available in the cloud.',
    schema: { type: 'string' },
  },
  'Content-Disposition': {
    description: '`inline` or `attachment` and the suggested filename.',
    schema: { type: 'string' },
  },
} satisfies OpenAPIV3_1.ResponseObject['headers'];

const REFUSED_FORBIDDEN =
  'Access denied. Both hosts use the standard `/v1` error body for permission checks.';

const forbiddenBeforeTheOperation = (): DownloadResponse => ({
  description: `${REFUSED_FORBIDDEN} ${REFUSALS_BY_HOST}`,
  content: refusedBeforeTheOperation(),
});

const forbiddenOrOutOfScope = (): DownloadResponse => ({
  description: `${REFUSED_FORBIDDEN} A local path outside the open folder or inside a nested brain returns \`OUTSIDE_BRAIN\`. ${REFUSALS_BY_HOST}`,
  content: refusedBeforeTheOperation(),
});

const replies = (
  missing: string,
  forbidden: DownloadResponse,
): Record<string, DownloadResponse> => ({
  200: {
    description:
      'The full file. Local servers send it directly; on Cloud, send `openknowledge-asset-delivery: bytes` for a direct download, which text documents always get. `HEAD` returns the status `GET` would, `206` and `416` included, without a body.',
    headers: servedBytesHeaders,
    content: { '*/*': { schema: { type: 'string', format: 'binary' } } },
  },
  206: {
    description: 'The requested part of the file. Exactly one byte range was satisfiable.',
    headers: {
      'Content-Range': {
        description: 'Byte range and total file size in the format `bytes <first>-<last>/<size>`.',
        schema: { type: 'string' },
      },
      ...servedBytesHeaders,
    },
    content: { '*/*': { schema: { type: 'string', format: 'binary' } } },
  },
  302: {
    description:
      'Redirects to a signed URL anyone can use for 45 to 60 minutes; caches must revalidate it before reuse. A browser that is not signed in is sent through sign-in and back.',
    headers: {
      Location: {
        description: 'Absolute download URL or relative sign-in URL.',
        schema: { type: 'string', format: 'uri-reference' },
      },
    },
  },
  304: {
    description:
      'The requested version matches `If-None-Match`. The cloud server returns no body. Local servers ignore this header.',
    headers: {
      ETag: {
        description: '`ETag` of the requested asset version.',
        schema: { type: 'string' },
      },
    },
  },
  400: {
    description: `Invalid \`disposition\` returns \`BAD_REQUEST\` with \`data.issues\`. Cloud also rejects invalid \`openknowledge-asset-delivery\` headers and malformed asset \`etag\` values by path. Unknown \`openknowledge-connection-type\` returns \`AGENT_HEADER_INVALID\`. ${REFUSALS_BY_HOST}`,
    content: refusedBeforeTheOperation(),
  },
  401: {
    description: `Missing or invalid credentials for a cloud download. Browser navigation redirects to sign-in instead. ${REFUSALS_BY_HOST}`,
    content: refusedBeforeTheOperation(),
  },
  403: forbidden,
  404: {
    description: `${missing} A missing file or version returns \`NOT_FOUND\` with \`data.resource\` \`asset\`; a missing or hidden brain, \`data.resource\` \`brain\`. ${REFUSALS_BY_HOST}`,
    content: refusedBeforeTheOperation(),
  },
  409: {
    description: `The cloud upload is still in progress or ended early. Check \`data.state\` in \`ASSET_NOT_READY\`. ${REFUSALS_BY_HOST}`,
    content: refusedBeforeTheOperation(),
  },
  412: {
    description: `The selected file did not satisfy \`If-Match\`. Direct downloads return \`PRECONDITION_FAILED\`. A signed URL that receives the header returns a plain-text \`412\` on mismatch. ${REFUSALS_BY_HOST}`,
    content: refusedBeforeTheOperation(),
  },
  416: {
    description:
      'None of the requested byte ranges is available. The response has no body. Only direct downloads check `Range`.',
    headers: {
      'Content-Range': {
        description: 'File size in the format `bytes */<size>`.',
        schema: { type: 'string' },
      },
    },
  },
  500: {
    description: `The server could not read the file or sent an invalid request to the signing service. Include \`x-request-id\` when reporting it. ${REFUSALS_BY_HOST}`,
    content: refusedBeforeTheOperation(),
  },
  503: {
    description: `The cloud could not read the file (\`STORAGE_ERROR\`) or issue a signed link (\`ASSET_LINK_UNAVAILABLE\`), or a local server is shutting down (\`SERVICE_UNAVAILABLE\`). Retry only after \`Retry-After\`. ${REFUSALS_BY_HOST}`,
    headers: RETRY_AFTER_HEADERS,
    content: refusedBeforeTheOperation(),
  },
});

export const assetDownloadErrors = [
  'Downloads by path, asset ID or version return the file or a redirect. `HEAD` returns the status `GET` would, with headers and no body.',
  [
    '| Status | Cloud | Local server |\n| --- | --- | --- |\n| `400` | `BAD_REQUEST` for invalid `disposition` (`data.issues`), or if `openknowledge-asset-delivery` differs from `bytes` or an asset download by path has a malformed `etag`. `AGENT_HEADER_INVALID` if `openknowledge-connection-type` is not a listed value. `data.field` names the header or `etag`. | `BAD_REQUEST` for invalid `disposition` (`data.issues`), or `AGENT_HEADER_INVALID` if `openknowledge-connection-type` is not a listed value. |\n| `401` | Missing or invalid credentials | Never returned |\n| `403` | Standard access error | `OUTSIDE_BRAIN` for a path outside the open folder or inside a nested brain. [Local server](#tag/local-server) access checks use their own codes. |',
    '| `404` | `NOT_FOUND` with `data.resource` `asset` for a missing file or version, `brain` for a missing or inaccessible brain. | Same as cloud. |\n| `405` | | Unsupported method, as plain text. See `Allow: GET, HEAD`. |\n| `409` | `ASSET_NOT_READY` includes the upload’s `data.state`, with `Retry-After` while it is `uploading`. | Never returned |\n| `412` | Direct downloads return `PRECONDITION_FAILED`. The redirect skips `If-Match`, but the signed URL checks it and returns plain text on mismatch. | Only `*` matches an existing file. |\n| `416` | No body. See `Content-Range: bytes */<size>`. | Same as cloud. |',
    '| `500` | `INTERNAL_SERVER_ERROR` | `INTERNAL_SERVER_ERROR` if the file cannot be read. |\n| `503` | `STORAGE_ERROR` with `Retry-After` if the file cannot be read. `ASSET_LINK_UNAVAILABLE` with `Retry-After` if the signing service cannot issue a temporary download link. | `SERVICE_UNAVAILABLE` if the server is shutting down. |\n\nOnly direct downloads check `Range`. Local servers always send the file directly. In the cloud, direct downloads require `openknowledge-asset-delivery: bytes` unless the path points to a text file stored as a document.',
  ].join('\n'),
].join('\n\n');

const AssetDownloadNotFoundSchema = z
  .object({
    resource: z.literal('asset').meta({ description: 'Always `asset`.' }),
    type: z
      .literal(problemType('asset-not-found'))
      .meta({ description: problemTypeField.type.description }),
  })
  .meta({ id: 'AssetDownloadNotFound', description: 'The file or version does not exist.' });

const AssetDownloadPreconditionFailedSchema = z
  .object({
    type: z
      .literal(problemType('precondition-failed'))
      .meta({ description: problemTypeField.type.description }),
  })
  .meta({
    id: 'AssetDownloadPreconditionFailed',
    description: 'The selected file did not satisfy `If-Match`.',
  });

const DOWNLOAD_OPERATIONS = Object.values(ASSET_DOWNLOAD_ROUTES).map(
  ({ operationId }) => operationId,
);

const PATH_SCOPED_OPERATIONS: readonly string[] = [
  ASSET_DOWNLOAD_ROUTES.path.operationId,
  ASSET_DOWNLOAD_ROUTES.id.operationId,
];

function onOperations(operationIds: readonly string[]) {
  return ({ operationId }: GuardedOperation) => operationIds.includes(operationId);
}

export const ASSET_DOWNLOAD_ERRORS: readonly ListedError[] = [
  {
    code: 'BAD_REQUEST',
    data: TransferInvalidRequestSchema,
    meaning: 'The request is invalid. Check `data.field` or `data.issues`.',
    headers: {},
    appliesTo: onOperations(DOWNLOAD_OPERATIONS),
  },
  {
    code: 'NOT_FOUND',
    data: AssetDownloadNotFoundSchema,
    meaning: 'The file or version does not exist.',
    headers: {},
    appliesTo: onOperations(DOWNLOAD_OPERATIONS),
  },
  { code: 'OUTSIDE_BRAIN', headers: {}, appliesTo: onOperations(PATH_SCOPED_OPERATIONS) },
  { code: 'ASSET_NOT_READY', headers: {}, appliesTo: onOperations(DOWNLOAD_OPERATIONS) },
  {
    code: 'PRECONDITION_FAILED',
    data: AssetDownloadPreconditionFailedSchema,
    meaning: 'The selected file did not satisfy `If-Match`.',
    headers: {},
    appliesTo: onOperations(DOWNLOAD_OPERATIONS),
  },
  { code: 'STORAGE_ERROR', headers: {}, appliesTo: onOperations(DOWNLOAD_OPERATIONS) },
  {
    code: 'ASSET_LINK_UNAVAILABLE',
    headers: RETRY_AFTER_HEADERS,
    appliesTo: onOperations(DOWNLOAD_OPERATIONS),
  },
];

const operationBase = {
  'x-stability-level': 'stable',
  'x-openknowledge': { effect: 'read', permission: ASSET_DOWNLOAD_PERMISSION },
} satisfies Partial<OpenAPIV3_1.OperationObject>;

const STABLE_URL =
  'Cloud asset downloads redirect to a temporary signed URL by default. Send `openknowledge-asset-delivery: bytes` for a direct download. `HEAD` returns the same status and headers without a body.';

const LOCAL_BYTES = 'Local servers always send the file directly.';

export const assetDownloadOpenApi: {
  paths: OpenAPIV3_1.PathsObject;
  components: { schemas: Record<string, OpenAPIV3_1.SchemaObject> };
} = {
  paths: {
    [assetDownloadPath('path')]: {
      get: {
        security: credentialPolicySecurity(ASSET_DOWNLOAD_ROUTES.path.credentials),
        ...operationBase,
        operationId: ASSET_DOWNLOAD_ROUTES.path.operationId,
        tags: [operationTag(ASSET_DOWNLOAD_ROUTES.path.operationId)],
        summary: 'Download an asset by path',
        description: renderPermissionDescription(
          `Downloads an asset or text document by path. Embed assets with this URL, for example in an \`<img>\` tag. ${STABLE_URL} Cloud text documents, including imported CSVs, return their current bytes directly and ignore \`etag\`. ${LOCAL_BYTES}`,
          ASSET_DOWNLOAD_PERMISSION,
        ),
        responses: replies(
          'No file at this path, or on Cloud no version matching `etag`.',
          forbiddenOrOutOfScope(),
        ),
        parameters: [
          brainId,
          {
            in: 'query',
            name: 'path',
            required: true,
            description: 'File path relative to the brain root.',
            schema: { type: 'string', minLength: 1 },
          },
          {
            in: 'query',
            name: ASSET_ETAG_PARAM,
            required: false,
            description:
              'Selects a Cloud asset version. Use its `etag` from `brains_assets_versions_list`, including the double quotes. Malformed values return `400` and unknown versions return `404`. Local servers and text documents ignore this parameter.',
            schema: { type: 'string' },
          },
          disposition,
          filename,
          delivery,
          ...byteReadHeaders,
          connectionType,
        ],
      },
    },
    [assetDownloadPath('id')]: {
      get: {
        security: credentialPolicySecurity(ASSET_DOWNLOAD_ROUTES.id.credentials),
        ...operationBase,
        operationId: ASSET_DOWNLOAD_ROUTES.id.operationId,
        tags: [operationTag(ASSET_DOWNLOAD_ROUTES.id.operationId)],
        summary: 'Download an asset by ID',
        description: renderPermissionDescription(
          `Downloads the current asset by ID, even after moves or renames. ${STABLE_URL} Use \`${ASSET_DOWNLOAD_ROUTES.path.operationId}\` to download by path. ${LOCAL_BYTES}`,
          ASSET_DOWNLOAD_PERMISSION,
        ),
        parameters: [
          brainId,
          assetId,
          disposition,
          filename,
          delivery,
          ...byteReadHeaders,
          connectionType,
        ],
        responses: replies('The asset does not exist or was deleted.', forbiddenOrOutOfScope()),
      },
    },
    [assetDownloadPath('version')]: {
      get: {
        security: credentialPolicySecurity(ASSET_DOWNLOAD_ROUTES.version.credentials),
        ...operationBase,
        operationId: ASSET_DOWNLOAD_ROUTES.version.operationId,
        tags: [operationTag(ASSET_DOWNLOAD_ROUTES.version.operationId)],
        summary: 'Download an asset version',
        description: renderPermissionDescription(
          `Downloads a specific historical asset version using a \`version\` ID from \`brains_assets_versions_list\`. ${STABLE_URL} Local servers do not keep asset versions (\`404\` for valid requests).`,
          ASSET_DOWNLOAD_PERMISSION,
        ),
        parameters: [
          brainId,
          assetId,
          version,
          disposition,
          filename,
          delivery,
          ...byteReadHeaders,
          connectionType,
        ],
        responses: replies(
          'The asset was deleted or the asset ID or version does not exist.',
          forbiddenBeforeTheOperation(),
        ),
      },
    },
  },
  components: { schemas: {} },
};
