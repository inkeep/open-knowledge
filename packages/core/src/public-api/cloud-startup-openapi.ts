import type { OpenAPIV3_1 } from '@orpc/openapi';
import * as z from 'zod';
import { CLOUD_STARTUP_CONTENT_TYPE, type CloudStartupPart } from '../constants/cloud-startup.ts';
import { CLOUD_STARTUP_ROUTE } from './cloud-startup-route.ts';
import { BrainPathIdSchema } from './contract-shared.ts';
import { credentialPolicySecurity } from './credential-policy.ts';
import { cloudBrainReadPermission } from './families/shared.ts';
import { errorCodeComponentName } from './openapi-document-builders.ts';
import { ERROR_BODY_REF } from './openapi-unlisted.ts';

export const CloudStartupPartSchema = z
  .strictObject({
    path: z.string().regex(/^\//),
    status: z.int().min(200).max(599),
    headers: z.array(z.tuple([z.string(), z.string()])),
    body: z.string(),
    usableForMs: z.number().nonnegative().optional(),
  })
  .meta({
    description: 'One independently completed startup read, encoded on one NDJSON line.',
  }) satisfies z.ZodType<CloudStartupPart>;

const { $schema: _dialect, ...part } = z.toJSONSchema(CloudStartupPartSchema);

const refusals = {
  '401': ['UNAUTHORIZED', 'A same-origin browser session is required.'],
  '403': ['FORBIDDEN', 'The request origin is not allowed.'],
  '404': ['NOT_FOUND', 'The selected brain address is invalid.'],
} as const;

const { $schema: _brainIdDialect, ...brainIdSchema } = z.toJSONSchema(BrainPathIdSchema, {
  io: 'input',
});

const refusalResponses = Object.fromEntries(
  Object.entries(refusals).map(([status, [code, description]]) => [
    status,
    {
      description,
      content: {
        'application/json': {
          schema: {
            oneOf: [
              { $ref: `#/components/schemas/${errorCodeComponentName(code)}` },
              { $ref: ERROR_BODY_REF },
            ],
          },
        },
      },
    },
  ]),
);

export const cloudStartupOpenApi: {
  paths: OpenAPIV3_1.PathsObject;
  components: { schemas: Record<string, OpenAPIV3_1.SchemaObject> };
} = {
  paths: {
    [CLOUD_STARTUP_ROUTE.path]: {
      get: {
        operationId: CLOUD_STARTUP_ROUTE.operationId,
        tags: ['brains'],
        summary: 'Stream app startup reads',
        description:
          'Requires a same-origin Cloud browser session, not a bearer token. Use a brain ID here. At `/v1/workspaces/{workspaceId}/brains/{brainId}/startup`, both parameters accept an ID or alias, for example `GET /v1/workspaces/acme/brains/handbook/startup`. Exact IDs take precedence. See [Addressing brains](#tag/addressing-brains) for former aliases.\n\nEach NDJSON line carries one response. Timed-out reads and responses larger than 3 MiB are omitted; request an omitted response from its own operation with the same query. The file-list line lists the whole brain, so its own request is `recursive=true` with the largest `limit` the file list accepts. Bootstrap and file-list lines require a successful account read and a ready brain. Local servers do not serve this operation.',
        security: credentialPolicySecurity('browser-session'),
        'x-stability-level': 'alpha',
        'x-openknowledge': { effect: 'read', permission: cloudBrainReadPermission },
        parameters: [
          {
            in: 'path',
            name: 'brainId',
            required: true,
            schema: brainIdSchema as OpenAPIV3_1.SchemaObject,
          },
        ],
        responses: {
          '200': {
            description: 'Startup reads, one JSON object per line, with Cache-Control: no-store.',
            content: {
              [CLOUD_STARTUP_CONTENT_TYPE]: {
                itemSchema: { $ref: '#/components/schemas/CloudStartupPart' },
              } as OpenAPIV3_1.MediaTypeObject,
            },
          },
          ...refusalResponses,
        },
      },
    },
  },
  components: {
    schemas: { CloudStartupPart: part as OpenAPIV3_1.SchemaObject },
  },
};
