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
import { DescribedProblemDetailsSchema } from '../schemas/api/_envelope.ts';
import { UploadStateSchema } from '../schemas/api/upload-state.ts';
import { CONNECTION_TYPE_PARAMETER } from './agent-headers.ts';
import {
  ASSET_DOWNLOAD_PERMISSION,
  ASSET_DOWNLOAD_ROUTES,
  assetDownloadPath,
} from './brain-routes.ts';
import { credentialPolicySecurity } from './credential-policy.ts';
import type { ErrorName } from './errors/names.ts';
import { BrainApiIdSchema } from './families/shared.ts';
import type { ProblemTypeListing } from './file-transfer-openapi.ts';
import { RETRY_AFTER_HEADERS } from './guard-refusals.ts';
import { ERROR_BODY_REF, PROBLEM_MODEL } from './openapi-unlisted.ts';
import { renderPermissionDescription } from './permission.ts';
import { IF_MATCH_PROBLEM, narrowedProblem, problemModelSchema } from './problem-model.ts';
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
  description: 'Version ID from the asset’s version history.',
  schema: inputSchema(ResourceIdSchemas.assetVersion),
};

const disposition: OpenAPIV3_1.ParameterObject = {
  in: 'query',
  name: ASSET_DISPOSITION_PARAM,
  required: false,
  description:
    'Set to `attachment` to download the file. The default, `inline`, displays supported files in the browser and downloads other files. Unknown values, including `Attachment`, use the default.',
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
      'Requests byte ranges, such as `bytes=0-1023`; redirects ignore it. Unsatisfiable ranges are dropped: one left returns `206`, none `416`; several left, a malformed value or another unit return the full file.',
    schema: { type: 'string' },
  },
  {
    in: 'header',
    name: 'If-Range',
    required: false,
    description:
      'Applies `Range` only if this value matches the selected version’s strong `ETag`. Otherwise the server returns the full file. Local servers always return the full file when you send this header.',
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
      'For direct cloud downloads, returns `304` if the list includes the selected version’s `ETag` or you send `*`. Local servers ignore this header.',
    schema: { type: 'string' },
  },
];

const ERROR_BODY = { $ref: ERROR_BODY_REF };

const refusedBeforeTheOperation = () =>
  ({
    'application/json': { schema: { oneOf: [ERROR_BODY] } },
  }) satisfies OpenAPIV3_1.ResponseObject['content'];

type DownloadResponse = OpenAPIV3_1.ResponseObject & {
  readonly 'x-openknowledge-problem-types'?: ProblemTypeListing<ErrorName>;
};

function handlerProblems(schema: OpenAPIV3_1.SchemaObject, ...handler: ErrorName[]) {
  return {
    content: {
      ...refusedBeforeTheOperation(),
      'application/problem+json': { schema },
    },
    'x-openknowledge-problem-types': { handler, guard: [] },
  } satisfies Partial<DownloadResponse>;
}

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
  description: `${REFUSED_FORBIDDEN} A local path outside the open folder or inside a nested brain returns \`path-escape\` as \`application/problem+json\`. ${REFUSALS_BY_HOST}`,
  ...handlerProblems(ASSET_OUT_OF_SCOPE_PROBLEM, 'path-escape'),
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
    description: `For cloud downloads, \`openknowledge-asset-delivery\` accepts only \`bytes\`. Other values return \`invalid-request\`. For local downloads, an unlisted \`openknowledge-connection-type\` returns \`invalid-request\`. Earlier request checks use the standard \`/v1\` error body. ${REFUSALS_BY_HOST}`,
    ...handlerProblems(ASSET_DOWNLOAD_PROBLEM, 'invalid-request'),
  },
  401: {
    description: `Missing or invalid credentials for a cloud download. Browser navigation redirects to sign-in instead. ${REFUSALS_BY_HOST}`,
    content: refusedBeforeTheOperation(),
  },
  403: forbidden,
  404: {
    description: `${missing} A missing file or version returns \`asset-not-found\`; a missing or hidden brain, the standard \`/v1\` error body. ${REFUSALS_BY_HOST}`,
    content: {
      'application/json': {
        schema: {
          oneOf: [{ $ref: '#/components/schemas/NotFoundMissingResource' }, ERROR_BODY],
        },
      },
      'application/problem+json': { schema: ASSET_NOT_FOUND_PROBLEM },
    },
    'x-openknowledge-problem-types': { handler: ['asset-not-found'], guard: [] },
  },
  409: {
    description: `The cloud upload is still in progress or ended early. Check \`state\` in the \`asset-not-ready\` response. Earlier request checks use the standard \`/v1\` error body. ${REFUSALS_BY_HOST}`,
    headers: RETRY_AFTER_HEADERS,
    ...handlerProblems(ASSET_NOT_READY_PROBLEM, 'asset-not-ready'),
  },
  412: {
    description:
      'The selected file did not satisfy `If-Match`. Direct downloads return problem details. A signed URL that receives the header returns a plain-text `412` on mismatch.',
    ...handlerProblems(IF_MATCH_PROBLEM, 'precondition-failed'),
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
    description: `The local server could not read the file (\`urn:openknowledge:error:internal\`). Other failures use the standard \`/v1\` error body. ${REFUSALS_BY_HOST}`,
    ...handlerProblems(ASSET_DOWNLOAD_PROBLEM, 'internal'),
  },
  503: {
    description: `The cloud could not read the file (\`storage-error\`) or issue a signed link (\`api-unavailable\`). A local server shutting down returns \`concurrent-operation\`. Other failures use the standard \`/v1\` error body. ${REFUSALS_BY_HOST}`,
    headers: RETRY_AFTER_HEADERS,
    ...handlerProblems(
      ASSET_DOWNLOAD_PROBLEM,
      'concurrent-operation',
      'api-unavailable',
      'storage-error',
    ),
  },
});

export const assetDownloadErrors = [
  'Downloads by path, asset ID or version return the file or a redirect.',
  'Check `Content-Type` on errors. For `application/problem+json`, read `type`, `title` and `status`. Each `type` starts with `urn:openknowledge:error:` followed by a name from the table. `Retry-After` comes only when a retry can succeed: with `storage-error`, with `api-unavailable` unless the link request is invalid, and with `asset-not-ready` while the upload is `uploading`. For standard `/v1` errors, follow the retry rules above.',
  [
    '| Status | Cloud | Local server |\n| --- | --- | --- |\n| `400` | `invalid-request` if `openknowledge-asset-delivery` differs from `bytes`. Standard error if `openknowledge-connection-type` is not a listed value. | `invalid-request` if `openknowledge-connection-type` is not a listed value. Otherwise a standard error. |\n| `401` | Missing or invalid credentials | Never returned |\n| `403` | Standard access error | `path-escape` for a path outside the open folder or inside a nested brain. [Local server](#tag/local-server) access checks use standard errors. |',
    '| `404` | `asset-not-found` for a missing file or version. Standard error for a missing or inaccessible brain. | `asset-not-found` for a missing file or version. Standard error for a missing brain. |\n| `405` | | Unsupported method. See `Allow: GET, HEAD`. |\n| `409` | `asset-not-ready` includes the upload’s `state`, with `Retry-After` while it is `uploading`. | Never returned |\n| `412` | Direct downloads return `precondition-failed`. The redirect skips `If-Match`, but the signed URL checks it and returns plain text on mismatch. | Only `*` matches an existing file. |\n| `416` | No body. See `Content-Range: bytes */<size>`. | Same as cloud. |',
    '| `500` | | `internal` if the file cannot be read. |\n| `503` | `storage-error` with `Retry-After` if the file cannot be read. `api-unavailable` if the server cannot issue a signed link. | `concurrent-operation` if the server is shutting down. |\n\nOnly direct downloads check `Range`. Local servers always send the file directly. In the cloud, direct downloads require `openknowledge-asset-delivery: bytes` unless the path points to a text file stored as a document.',
  ].join('\n'),
].join('\n\n');

function problemStatus(status: 403 | 404 | 409) {
  return z
    .literal(status)
    .meta({ type: 'integer', description: DescribedProblemDetailsSchema.shape.status.description });
}

const ASSET_NOT_FOUND_PROBLEM = narrowedProblem(
  DescribedProblemDetailsSchema.extend({
    type: z.literal('urn:openknowledge:error:asset-not-found'),
    status: problemStatus(404),
  }),
  { description: 'The file or version does not exist.' },
);

const ASSET_OUT_OF_SCOPE_PROBLEM = narrowedProblem(
  DescribedProblemDetailsSchema.extend({
    type: z.literal('urn:openknowledge:error:path-escape'),
    status: problemStatus(403),
  }),
  {
    description:
      'The requested path is outside the local server’s scope, for example inside a nested brain.',
  },
);

const ASSET_DOWNLOAD_PROBLEM = narrowedProblem(
  DescribedProblemDetailsSchema.extend({
    type: z.enum([
      'urn:openknowledge:error:invalid-request',
      'urn:openknowledge:error:storage-error',
      'urn:openknowledge:error:internal',
      'urn:openknowledge:error:concurrent-operation',
      'urn:openknowledge:error:api-unavailable',
    ]),
  }),
  { description: 'Download failed. Check `type` for the cause.' },
);

const ASSET_NOT_READY_PROBLEM = narrowedProblem(
  DescribedProblemDetailsSchema.extend({
    type: z.literal('urn:openknowledge:error:asset-not-ready'),
    status: problemStatus(409),
    state: UploadStateSchema.extract(['uploading', 'incomplete']).meta({
      description: '`uploading` while the upload is in progress. `incomplete` if it stopped early.',
    }),
  }),
  { description: 'The file is unavailable because its upload has not finished.' },
);

const operationBase = {
  'x-stability-level': 'beta',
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
              'Selects a specific file version in the cloud. An unknown `etag` returns `404`. A malformed value returns the current file. Local servers and text files stored as documents always return current content.',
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
          `Downloads the current asset by ID, even after a move or rename. ${STABLE_URL} To use a path from a document, see \`${ASSET_DOWNLOAD_ROUTES.path.operationId}\`. ${LOCAL_BYTES}`,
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
          `Downloads a specific asset version. Use a \`version\` from the asset’s version history. ${STABLE_URL} Local servers do not keep asset versions and always return \`404\`.`,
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
  components: {
    schemas: { [PROBLEM_MODEL]: problemModelSchema() },
  },
};
