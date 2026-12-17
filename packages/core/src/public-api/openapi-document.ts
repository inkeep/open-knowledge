import { type OpenAPIDocument, OpenAPIGenerator } from '@orpc/openapi';
import { ZodToJsonSchemaConverter } from '@orpc/zod';
import { PRODUCTION_CLOUD_ORIGIN } from '../constants/origins.ts';
import { ASSET_DOWNLOAD_ERRORS, assetDownloadOpenApi } from './asset-download-openapi.ts';
import { BRAIN_PUBLIC_API_ROUTES } from './brain-routes.ts';
import { cloudStartupOpenApi } from './cloud-startup-openapi.ts';
import { publicApiContract } from './contract.ts';
import {
  BROWSER_SESSION_SECURITY_SCHEME,
  FIRST_PARTY_SECURITY_SCHEME,
  PUBLIC_API_SECURITY_SCHEME,
  UPLOAD_PART_TOKEN_SECURITY_SCHEME,
} from './credential-policy.ts';
import { headerParameter, isPublishedProcedure } from './define.ts';
import { ERROR_STATUSES } from './errors/causes/index.ts';
import {
  FILE_TRANSFER_ERRORS,
  fileTransferOpenApi,
  fileTransferTag,
} from './file-transfer-openapi.ts';
import { guardRefusalsOf, isAssetDownloadOperation } from './guard-refusals.ts';
import { operationTagGroup } from './naming-convention.ts';
import {
  addDocumentExamples,
  declareCauseRetryAfter,
  declareCommonHeaders,
  describeErrorComponents,
  describeStatusResponses,
  documentOperations,
  errorChoicesAsAnyOf,
  errorComponentNames,
  liftSchemaDefs,
  listedCauseCodes,
  mergeSchemaComponents,
  preserveUnionRequestBodies,
  publishGuardRefusals,
  stripRedundantFormatPatterns,
  withholdFromReference,
  withoutDefinedFlags,
} from './openapi-document-builders.ts';
import { listCodesWithoutData } from './openapi-error-lists.ts';
import { PUBLIC_API_OPERATION_EXAMPLES } from './openapi-examples.ts';
import { FOLDER_SYNC_GUIDE, GUIDES, PUBLIC_API_OVERVIEW } from './openapi-guides.ts';
import { composeHttpKindErrors } from './openapi-http-kind-errors.ts';
import {
  acceptUnknownKinds,
  acceptUnlistedErrors,
  acceptUnlistedStatuses,
  closeErrorEnvelopes,
  composeOutputTwins,
  literalsIn,
  openResponseObjects,
} from './openapi-response-evolution.ts';
import { listPublicApiProcedures } from './procedures.ts';
import {
  APP_VERSION_PARAMETERS,
  EXPECTED_ACCOUNT_PARAMETER,
  TRACKING_PARAMETERS,
  withSessionHeaders,
} from './request-headers.ts';
import { OPEN_UNION_KEY } from './response-union.ts';
import { TOOL_CATALOG, type ToolIdentity } from './tools/index.ts';

const BRAIN_WRITES: ReadonlySet<string> = new Set(
  BRAIN_PUBLIC_API_ROUTES.filter(
    ({ effect, family }) => effect !== 'read' && family !== 'settings',
  ).map(({ operationId }) => operationId),
);

const TOOLS: readonly (readonly [string, ToolIdentity])[] = Object.entries(TOOL_CATALOG);

export const PUBLISHED_PROCEDURES = listPublicApiProcedures(publicApiContract).filter(
  ({ procedure }) => isPublishedProcedure(procedure),
);
const PUBLISHED_TOOLS = new Set(PUBLISHED_PROCEDURES.flatMap(({ route }) => route.tags ?? []));

export const TAG_GROUPS = [...new Set(TOOLS.map(([, { referenceGroup }]) => referenceGroup))].map(
  (group) => ({
    name: operationTagGroup([group]),
    tags: [
      ...TOOLS.filter(
        ([name, tool]) => tool.referenceGroup === group && PUBLISHED_TOOLS.has(name),
      ).map(([tool, { title, referenceTitle = title, referenceDescription }]) => ({
        name: tool,
        'x-displayName': referenceTitle,
        description:
          tool === 'folder_sync'
            ? `${referenceDescription}\n\n${FOLDER_SYNC_GUIDE}`
            : referenceDescription,
      })),
      ...(group === 'brains' ? [fileTransferTag] : []),
    ],
  }),
);

export const OPERATION_IDS = new Map<string, string>(
  PUBLISHED_PROCEDURES.map(({ route }) => [
    route.operationId.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
    route.operationId,
  ]),
);
export const TOOL_NAMED_OPERATION = /`([a-z]+(?:_[a-z]+)+)`/g;

export function canonicalizeOperationNames<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value).replace(TOOL_NAMED_OPERATION, (token, name: string) => {
      const operationId = OPERATION_IDS.get(name);
      return operationId === undefined ? token : `\`${operationId}\``;
    }),
  );
}

export type PublicApiDocument = OpenAPIDocument<'3.2.0'>;

export async function buildPublicApiDocument(): Promise<PublicApiDocument> {
  return canonicalizeOperationNames(await assemblePublicApiDocument());
}

export async function assemblePublicApiDocument(
  operations: 'published' | 'served' = 'published',
): Promise<PublicApiDocument> {
  const document = await new OpenAPIGenerator({
    converters: [new ZodToJsonSchemaConverter({ override: withholdFromReference })],
  }).generate(publicApiContract, {
    filter: operations === 'published' ? isPublishedProcedure : () => true,
    version: '3.2.0',
    errorStatuses: ERROR_STATUSES,
    componentName: errorComponentNames(
      listedCauseCodes(listPublicApiProcedures(publicApiContract)),
    ),
    base: {
      info: {
        title: 'OpenKnowledge API',
        version: '1.0.0',
        description: PUBLIC_API_OVERVIEW,
      },
      servers: [
        { url: PRODUCTION_CLOUD_ORIGIN, description: 'OpenKnowledge Cloud' },
        { url: '/', description: 'Current host (local server or custom origin)' },
      ],
      security: [{ [PUBLIC_API_SECURITY_SCHEME]: [] }],
      tags: [GUIDES, ...TAG_GROUPS].flatMap((group) => group.tags),
      'x-tagGroups': [GUIDES, ...TAG_GROUPS].map((group) => ({
        name: group.name,
        tags: group.tags.map((tag) => tag.name),
      })),
      components: {
        schemas: {
          UploadExisting: {
            oneOf: [
              { $ref: '#/components/schemas/UploadExistingAsset' },
              { $ref: '#/components/schemas/UploadExistingDocument' },
            ],
            [OPEN_UNION_KEY]: true,
            description: 'A matching file already exists. No upload is needed.',
          },
        },
        securitySchemes: {
          [PUBLIC_API_SECURITY_SCHEME]: {
            type: 'http',
            scheme: 'bearer',
            description:
              'Enter your [access token](#tag/authentication) without the `Bearer` prefix.',
          },
          [FIRST_PARTY_SECURITY_SCHEME]: {
            type: 'http',
            scheme: 'bearer',
            description:
              'This field accepts a `/v1` access token issued to OpenKnowledge Desktop or the CLI, without the `Bearer` prefix.',
          },
          [UPLOAD_PART_TOKEN_SECURITY_SCHEME]: {
            type: 'http',
            scheme: 'bearer',
            description:
              'Use the `Authorization` header from the part request in `descriptors`. The token works only for this upload at `/v1/brains/{brainId}/uploads/{uploadId}/parts/{partNumber}`. The token expires at `expiresAt`. Ending the upload or getting new descriptors from `brains_uploads_create` or `brains_uploads_refresh` invalidates it immediately.',
          },
          [BROWSER_SESSION_SECURITY_SCHEME]: {
            type: 'apiKey',
            in: 'cookie',
            name: '__Secure-ok-okcloud.session_token',
            description:
              'Used by the OpenKnowledge web app. For file downloads, you can use your access token.',
          },
        },
      },
    },
  });
  const contractPaths = new Set(Object.keys(document.paths ?? {}));
  const transferPaths = new Set(Object.keys(fileTransferOpenApi.paths));
  for (const path of transferPaths)
    if (contractPaths.has(path)) throw new Error(`File transfer path collision: ${path}`);
  for (const path of Object.keys(assetDownloadOpenApi.paths))
    if (contractPaths.has(path) || transferPaths.has(path))
      throw new Error(`Asset download path collision: ${path}`);
  const transfer = structuredClone(fileTransferOpenApi);
  const downloads = structuredClone(assetDownloadOpenApi);
  const startup =
    operations === 'served'
      ? structuredClone(cloudStartupOpenApi)
      : { paths: {}, components: { schemas: {} } };
  const schemas = mergeSchemaComponents(
    document.components?.schemas ?? {},
    transfer.components.schemas,
    downloads.components.schemas,
    startup.components.schemas,
  );
  const paths = liftSchemaDefs(
    { ...document.paths, ...transfer.paths, ...downloads.paths, ...startup.paths },
    schemas,
  );
  const guardMeanings = publishGuardRefusals(paths, schemas, [
    ...FILE_TRANSFER_ERRORS,
    ...ASSET_DOWNLOAD_ERRORS,
    ...guardRefusalsOf('cloud'),
    ...guardRefusalsOf('local')
      .filter(({ beforeRouting }) => beforeRouting === true)
      .map((guard) => ({ ...guard, appliesTo: isAssetDownloadOperation })),
  ]);
  declareCauseRetryAfter(paths, schemas);
  errorChoicesAsAnyOf(paths);
  declareCommonHeaders(paths);
  describeStatusResponses(paths);
  for (const operation of documentOperations({ paths })) {
    const signedOut = (operation.security as unknown[] | undefined)?.length === 0;
    const effect = (operation['x-openknowledge'] as { effect?: string } | undefined)?.effect;
    const parameters = (operation.parameters as unknown[] | undefined) ?? [];
    operation.parameters = [
      ...(BRAIN_WRITES.has(String(operation.operationId))
        ? withSessionHeaders(parameters)
        : parameters),
      ...[
        ...(signedOut ? [] : [EXPECTED_ACCOUNT_PARAMETER]),
        ...(effect === undefined || effect === 'read' ? [] : APP_VERSION_PARAMETERS),
        ...TRACKING_PARAMETERS,
      ].map(headerParameter),
    ];
  }
  describeErrorComponents(
    schemas,
    ERROR_STATUSES,
    'the [Errors and limits](#tag/errors-and-limits) and [Local server](#tag/local-server) guides',
    guardMeanings,
  );
  preserveUnionRequestBodies(paths, schemas, listPublicApiProcedures(publicApiContract));
  stripRedundantFormatPatterns(paths);
  stripRedundantFormatPatterns(schemas);
  addDocumentExamples(paths, PUBLIC_API_OPERATION_EXAMPLES);
  acceptUnlistedErrors(paths, schemas);
  acceptUnlistedStatuses(paths);
  openResponseObjects(paths, schemas);
  acceptUnknownKinds(paths, schemas);
  composeOutputTwins(paths, schemas);
  closeErrorEnvelopes(schemas);
  listCodesWithoutData(paths, schemas);
  composeHttpKindErrors(paths, schemas, guardMeanings);
  withoutDefinedFlags(paths, schemas);
  return {
    ...document,
    paths,
    components: {
      ...document.components,
      schemas,
    },
  };
}

interface ListedResponse {
  readonly content?: Readonly<
    Record<string, { readonly schema?: Readonly<Record<string, unknown>> } | undefined>
  >;
}

export function guardedOperationAnswers(
  document: PublicApiDocument,
): Record<string, Record<string, string[]>> {
  const schemas = (document.components?.schemas ?? {}) as Record<
    string,
    Readonly<Record<string, unknown>>
  >;
  const componentOf = ({ $ref }: { readonly $ref?: unknown }) =>
    typeof $ref === 'string' ? schemas[$ref.split('/').pop() ?? ''] : undefined;
  return Object.fromEntries(
    documentOperations(document)
      .map((operation) => [
        String(operation.operationId),
        Object.fromEntries(
          Object.entries((operation.responses ?? {}) as Record<string, ListedResponse>)
            .filter(([status]) => /^[45]\d\d$/.test(status) && status !== '405')
            .map(([status, response]) => {
              const listed = response.content?.['application/json']?.schema;
              const schema = listed === undefined ? undefined : (componentOf(listed) ?? listed);
              const branches = (schema?.oneOf ?? schema?.anyOf ?? []) as unknown[];
              const answers = branches.flatMap(
                (branch) => literalsIn(branch, 'code', schemas) ?? [],
              );
              return [status, [...new Set(answers.map(String))].toSorted()];
            }),
        ),
      ])
      .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
  );
}

export function guardedAnswersModuleSource(
  answers: Record<string, Record<string, string[]>>,
): string {
  return `export const GUARDED_OPERATION_ANSWERS: Readonly<\n  Record<string, Readonly<Record<string, readonly string[]>>>\n> = ${JSON.stringify(answers, null, 2)};\n`;
}
