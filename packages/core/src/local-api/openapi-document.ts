import { type OpenAPIDocument, OpenAPIGenerator } from '@orpc/openapi';
import { ZodToJsonSchemaConverter } from '@orpc/zod';
import { CONNECTION_TYPE_HEADER } from '../client-version.ts';
import {
  GATEWAY_BRAIN_HEADER,
  GATEWAY_BRAIN_ID_HEADER,
  GATEWAY_CLIENT_CWD_HEADER,
} from '../constants/cloud.ts';
import { BRAIN_ID_PARAMETER } from '../public-api/brain-identity.ts';
import { publicApiContract } from '../public-api/contract.ts';
import {
  headerParameter,
  INSTANCE_SECRET_SCHEME,
  LOCAL_ENDPOINT_SECURITY_SCHEME,
} from '../public-api/define.ts';
import { ERROR_STATUSES } from '../public-api/errors/causes/index.ts';
import { guardRefusalsOf } from '../public-api/guard-refusals.ts';
import { operationTagGroup } from '../public-api/naming-convention.ts';
import {
  declareCauseRetryAfter,
  declareRequestIdOnInternalErrors,
  describeErrorComponents,
  documentOperations,
  errorChoicesAsAnyOf,
  errorComponentNames,
  liftSchemaDefs,
  listedCauseCodes,
  mergeSchemaComponents,
  preserveUnionRequestBodies,
  publishGuardRefusals,
  stripRedundantFormatPatterns,
  withoutDefinedFlags,
} from '../public-api/openapi-document-builders.ts';
import { listCodesWithoutData } from '../public-api/openapi-error-lists.ts';
import { composeHttpKindErrors } from '../public-api/openapi-http-kind-errors.ts';
import {
  acceptUnknownKinds,
  acceptUnlistedErrors,
  acceptUnlistedStatuses,
  closeErrorEnvelopes,
  composeOutputTwins,
  openResponseObjects,
} from '../public-api/openapi-response-evolution.ts';
import { renderPermissionDescription } from '../public-api/permission.ts';
import { listPublicApiProcedures, type PublicApiProcedure } from '../public-api/procedures.ts';
import { LOCAL_TRACKING_PARAMETERS, withSessionHeaders } from '../public-api/request-headers.ts';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '../public-api/session-headers.ts';
import { LOCAL_BRAIN_API_PERMISSION, LOCAL_SERVER_ORIGIN_TEXT } from './admission.ts';
import { localApiContract } from './contract.ts';
import { LOCAL_ENDPOINT_CAPABILITY_HEADER } from './endpoint.ts';

const folderSyncContract = publicApiContract.brains.folderSync;
export const FOLDER_SYNC_CONTRACT = { brains: { folderSync: folderSyncContract } };

export const FOLDER_SYNC_OPERATIONS: ReadonlyMap<string, PublicApiProcedure> = new Map(
  listPublicApiProcedures(FOLDER_SYNC_CONTRACT).map((procedure) => [
    procedure.route.operationId,
    procedure,
  ]),
);

const FOLDER_SYNC_NOT_SUPPORTED =
  'Requires a cloud brain. Local servers return `501` `NOT_IMPLEMENTED`.';

const LOCAL_FOLDER_SYNC_DESCRIPTIONS = new Map<PublicApiProcedure['procedure'], string>([
  [
    folderSyncContract.capabilities.get,
    'Returns the protocol version and an empty `operations` list. Run folder sync in the cloud.',
  ],
  [folderSyncContract.bindings.snapshot.get, FOLDER_SYNC_NOT_SUPPORTED],
  [folderSyncContract.batches.register, FOLDER_SYNC_NOT_SUPPORTED],
  [
    folderSyncContract.batches.stage,
    'Reserves the only open batch slot for this binding. Local servers cannot accept manifest pages or finalize a batch. Call `brains_folderSync_batches_seal` to release the slot.',
  ],
  [folderSyncContract.batches.pages.add, FOLDER_SYNC_NOT_SUPPORTED],
  [
    folderSyncContract.batches.finalize,
    'Even with a matching `manifestHash`, a local batch returns `409` `FOLDER_SYNC_MANIFEST_INCOMPLETE` because local servers cannot accept manifest pages. Seal the batch to release its slot.',
  ],
  [folderSyncContract.batches.execute, FOLDER_SYNC_NOT_SUPPORTED],
]);

export const DOCUMENTED_CONTRACT = {
  ...localApiContract,
  brains: { ...localApiContract.brains, ...FOLDER_SYNC_CONTRACT.brains },
};

const FOLDER_SYNC_TAG = 'Folder sync';

const LOCAL_MCP_HEADERS = [
  '| Header | Meaning |',
  '| --- | --- |',
  '| `Authorization` | `Bearer` and the background process’s token. A missing or wrong token returns `401`. |',
  '| `Content-Type` | `application/json`. Any other value returns `415`. |',
  '| `Accept` | `application/json, text/event-stream`. Versions before `2026-07-28` return `406` unless it lists both. |',
  `| \`${GATEWAY_CLIENT_CWD_HEADER}\` | The agent’s working folder, as an absolute path. A relative path is ignored. |`,
  `| \`${GATEWAY_BRAIN_HEADER}\` | The brain to use, by percent-encoded name. An empty or malformed value returns \`400\`. |`,
  `| \`${GATEWAY_BRAIN_ID_HEADER}\` | The brain to use, by ID. |`,
  `| \`${CONNECTION_TYPE_HEADER}\` | How the agent connected. An unlisted value, \`browser\`, \`desktop\` or \`folder_sync\` returns \`400\`. |`,
  `| \`${SESSION_ID_HEADER}\` | Identifies the agent’s connection. |`,
  `| \`${SESSION_NAME_HEADER}\` | The agent’s display name. |`,
  '| `MCP-Protocol-Version` | The MCP version. Required from `2026-07-28`. |',
  '| `Mcp-Method` | The method in the request body. Required from `2026-07-28`. |',
  '| `Mcp-Name` | The tool, prompt or resource in the request body. Required from `2026-07-28` when the method names one. |',
  '| `mcp-session-id` | Versions before `2026-07-28` only. The value the server gave you when you connected. |',
].join('\n');

export const LOCAL_API_TAGS = [
  {
    name: 'Metrics',
    description: 'Server counters, active agents, recent edits and file watcher activity.',
  },
  { name: 'Server', description: 'Recording on a running local brain server.' },
  { name: 'Client logs', description: 'Browser console logs sent to the server log.' },
  { name: 'Comments', description: 'Who can be mentioned in a comment on this brain.' },
  {
    name: 'Doc notices',
    description: 'Document notices about external changes.',
  },
  { name: 'Documents', description: 'Re-reading documents from disk.' },
  {
    name: 'Agents',
    description: 'Available agents, models, installed tools and integrations.',
  },
  {
    name: 'Skills',
    description: 'Local skill folders, install locations, import sources and version history.',
  },
  {
    name: FOLDER_SYNC_TAG,
    description: 'Sync status and branch selection for the local folder.',
  },
  {
    name: 'Brain open',
    description: 'Recovery options when a brain fails its initial file check.',
  },
  { name: 'Device', description: 'Settings kept on this computer for everyone who uses it.' },
  { name: 'Account', description: 'Who is signed in to the Cloud on this computer.' },
  {
    name: 'Brains',
    description: 'Brains stored in folders on this computer.',
  },
  {
    name: 'Cloud release',
    description: 'Desktop app compatibility with the cloud service.',
  },
  { name: 'Cloud slide source', description: 'A Cloud deck’s slide source, for a local preview.' },
  {
    name: 'Me',
    description: 'Account settings and themes. When signed out, you use this computer’s settings.',
  },
];

export async function buildLocalApiDocument(): Promise<OpenAPIDocument<'3.2.0'>> {
  const document = await new OpenAPIGenerator({
    converters: [new ZodToJsonSchemaConverter()],
  }).generate(DOCUMENTED_CONTRACT, {
    version: '3.2.0',
    errorStatuses: ERROR_STATUSES,
    componentName: errorComponentNames(
      listedCauseCodes(listPublicApiProcedures(DOCUMENTED_CONTRACT)),
    ),
    base: {
      info: {
        title: 'OpenKnowledge local API',
        version: '1.0.0-beta.1',
        description: [
          'The `/v1/local` endpoints run on this computer. Check **Required permissions** to find the host for each operation.\n\n- **Local brain server.** Start it with `openknowledge start` or the desktop app. Use it for server diagnostics, local files and agent metrics.\n- **Desktop background process.** The desktop app uses these endpoints for account and device settings. They do not serve brain content.\n\nThe cloud API at `/v1/openapi.json` excludes these endpoints.',
          '## Folder sync',
          'Use `local` or the brain ID in `/v1/brains/{brainId}/folder-sync`. The local server returns an empty `operations` list. Use a cloud brain to run sync. If you staged a local batch, seal it to release its slot.',
          '## Errors and limits',
          'The local server uses the JSON error format and `x-request-id` header described in `/v1/openapi.json`. See **Local server** and **Errors and limits** for other responses.\n\n- `403` indicates an invalid origin, host, client address or forwarding header.\n- `421` means the request targets a different brain.\n- `503` can mean the server is reloading files or shutting down. If you retry, follow `Retry-After` when present.\n- `504` means a read timed out.',
          '**Desktop background process.** An invalid host returns `421`. An invalid origin or capability returns `403`. Neither response includes a body or CORS headers. When present, the `openknowledge-local-state` header explains the error.\n\n| Status | State |\n| --- | --- |\n| `401` | `signed_out` |\n| `503` | `cloud_unreachable` |\n| `504` | `outcome_unknown` |',
          '## Connecting',
          'Connect to the local brain server from this computer. You don’t need an access token. The desktop background process is for the OpenKnowledge desktop app.',
          LOCAL_SERVER_ORIGIN_TEXT,
          '## Local MCP headers',
          `The background process serves MCP to agents on this computer at \`/mcp\`, outside this document’s operations. \`openknowledge mcp\` sends these headers for you. Always send \`Authorization\`, \`Content-Type\` and \`Accept\`. Newer MCP versions also require the \`Mcp\` headers marked below.\n\n${LOCAL_MCP_HEADERS}`,
          '## Stability',
          'Check `x-stability-level` for each operation. Within a major app version, `beta` and `stable` operations, parameters and fields remain compatible. Removal requires deprecation in an earlier release. Expect breaking changes in `draft` and `alpha` operations.',
          'Ignore unfamiliar response fields. An `x-extensible-enum` can gain values beyond those in `examples`. Follow the field’s guidance or treat new values as unknown. Adding a value to an `x-openknowledge-closed-enum` is a breaking change.',
          'A union marked `x-openknowledge-open-union` can gain a branch with a new `kind`. If your client does not recognize the `kind`, treat the object as unknown and keep it in place. For grouped alternatives, use the outer union’s marker. On a `beta` or `stable` operation, adding a branch to a union marked `x-openknowledge-closed-union` requires a declared breaking change.',
        ].join('\n\n'),
      },
      servers: [{ url: '/' }],
      tags: LOCAL_API_TAGS,
      'x-tagGroups': [
        { name: operationTagGroup(['local']), tags: LOCAL_API_TAGS.map((tag) => tag.name) },
      ],
      components: {
        securitySchemes: {
          [INSTANCE_SECRET_SCHEME]: {
            type: 'apiKey',
            in: 'header',
            name: 'openknowledge-retire-secret',
            description: 'Used by the desktop background process to manage this server.',
          },
          [LOCAL_ENDPOINT_SECURITY_SCHEME]: {
            type: 'apiKey',
            in: 'header',
            name: LOCAL_ENDPOINT_CAPABILITY_HEADER,
            description: 'Used by the OpenKnowledge desktop app.',
          },
        },
      },
    },
  });
  const schemas = mergeSchemaComponents(document.components?.schemas ?? {});
  const paths = liftSchemaDefs({ ...document.paths }, schemas);
  for (const operation of documentOperations({ paths })) {
    const folderSync = FOLDER_SYNC_OPERATIONS.get(String(operation.operationId));
    if (folderSync === undefined) continue;
    const description =
      LOCAL_FOLDER_SYNC_DESCRIPTIONS.get(folderSync.procedure) ??
      folderSync.route.description ??
      '';
    operation.tags = [FOLDER_SYNC_TAG];
    operation.security = [];
    operation.parameters = [
      ...(folderSync.meta.effect === 'read'
        ? ((operation.parameters as unknown[] | undefined) ?? [])
        : withSessionHeaders((operation.parameters as unknown[] | undefined) ?? [])),
      headerParameter(BRAIN_ID_PARAMETER),
    ];
    operation.description = renderPermissionDescription(description, LOCAL_BRAIN_API_PERMISSION);
    operation['x-openknowledge'] = {
      ...(operation['x-openknowledge'] as object),
      permission: LOCAL_BRAIN_API_PERMISSION,
    };
    delete (operation.responses as Record<string, unknown>)['401'];
  }
  for (const operation of documentOperations({ paths })) {
    const { permission } = operation['x-openknowledge'] as {
      permission: { requires?: { kind: string } };
    };
    if (permission.requires?.kind !== 'local-server') continue;
    operation.parameters = [
      ...((operation.parameters as unknown[] | undefined) ?? []),
      ...LOCAL_TRACKING_PARAMETERS.map(headerParameter),
    ];
  }
  const guardMeanings = publishGuardRefusals(paths, schemas, guardRefusalsOf('local'));
  declareCauseRetryAfter(paths, schemas);
  errorChoicesAsAnyOf(paths);
  declareRequestIdOnInternalErrors(paths);
  describeErrorComponents(
    schemas,
    ERROR_STATUSES,
    '**Errors and limits** in this reference and **Local server** in `/v1/openapi.json`',
    guardMeanings,
  );
  preserveUnionRequestBodies(paths, schemas, listPublicApiProcedures(FOLDER_SYNC_CONTRACT));
  stripRedundantFormatPatterns(paths);
  stripRedundantFormatPatterns(schemas);
  acceptUnlistedErrors(paths, schemas);
  acceptUnlistedStatuses(paths);
  openResponseObjects(paths, schemas);
  acceptUnknownKinds(paths, schemas);
  composeOutputTwins(paths, schemas);
  closeErrorEnvelopes(schemas);
  listCodesWithoutData(paths, schemas);
  composeHttpKindErrors(paths, schemas, guardMeanings);
  withoutDefinedFlags(paths, schemas);
  return { ...document, paths, components: { ...document.components, schemas } };
}
