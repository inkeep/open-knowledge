import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { toPublicSchemaIssue } from '@orpc/contract';
import { getOpenAPIMeta } from '@orpc/openapi';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { CLIENT_VERSION_HEADER } from '../client-version.ts';
import {
  CLOUD_RENDERER_REQUEST_HEADERS,
  CLOUD_REQUEST_HEADER,
  CLOUD_RESPONSE_HEADER,
} from '../cloud-request-headers.ts';
import { inlineSharedComponents } from '../openapi-components.ts';
import { assetDownloadOpenApi } from './asset-download-openapi.ts';
import { ASSET_DOWNLOAD_ROUTES, BRAIN_PUBLIC_API_ROUTES } from './brain-routes.ts';
import { CLOUD_STARTUP_ROUTE } from './cloud-startup-route.ts';
import { publicApiContract } from './contract.ts';
import {
  BROWSER_SESSION_SECURITY_SCHEME,
  CREDENTIAL_POLICY_SCHEMES,
  FIRST_PARTY_SECURITY_SCHEME,
  UPLOAD_PART_TOKEN_SECURITY_SCHEME,
} from './credential-policy.ts';
import {
  isPublishedProcedure,
  PUBLIC_API_SECURITY_SCHEME,
  renderOperationDescription,
} from './define.ts';
import { PUBLIC_API_ERROR_CODES } from './error-codes.ts';
import { ERROR_STATUSES, isCauseCode } from './errors/causes/index.ts';
import { fileTransferOpenApi, fileTransferTag } from './file-transfer-openapi.ts';
import { FILE_TRANSFER_OPERATIONS as FILE_TRANSFER_ROUTES } from './file-transfer-routes.ts';
import { GUARD_REFUSALS } from './guard-refusals.ts';
import { GUARDED_OPERATION_ANSWERS } from './guarded-answers.generated.ts';
import type { OperationEffect } from './naming-convention.ts';
import {
  assemblePublicApiDocument,
  buildPublicApiDocument,
  canonicalizeOperationNames,
  guardedOperationAnswers,
  OPERATION_IDS,
  PUBLISHED_PROCEDURES,
  type PublicApiDocument,
  TAG_GROUPS,
  TOOL_NAMED_OPERATION,
} from './openapi-document.ts';
import {
  documentOperations,
  isErrorEnvelopeComponent,
  openRefusalReasons,
  refusalCausesDeclaredTwice,
  shareRepeatedComponents,
} from './openapi-document-builders.ts';
import { PUBLIC_API_OPERATION_EXAMPLES } from './openapi-examples.ts';
import {
  ACTION_PATH_EXAMPLES,
  BRAIN_LEVEL_MANAGEMENT_SEGMENTS,
  GUIDES,
  operationsWithInput,
} from './openapi-guides.ts';
import { publicApiSpecification } from './openapi-reference.ts';
import { listPublicApiProcedures } from './procedures.ts';
import { KNOWN_REFUSAL_REASONS } from './refusal-reasons.ts';
import { CREATION_DEADLINE_EXCEEDED } from './schemas.ts';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from './session-headers.ts';
import { TOOL_CATALOG } from './tools/index.ts';
import { toolOfOperation } from './tools/operation-tool.ts';
import { WORKSPACE_ACTIONS } from './workspace-capabilities.ts';

interface JsonSchema {
  readonly $ref?: string;
  readonly description?: string;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
}

interface OpenApiOperation {
  readonly operationId: string;
  readonly parameters?: readonly {
    readonly name: string;
    readonly in: string;
    readonly description?: string;
    readonly schema?: JsonSchema;
  }[];
  readonly requestBody?: {
    readonly content?: Readonly<Record<string, { readonly schema?: JsonSchema }>>;
  };
  readonly responses?: Readonly<
    Record<
      string,
      { readonly content?: Readonly<Record<string, { readonly schema?: JsonSchema }>> }
    >
  >;
  readonly 'x-openknowledge'?: {
    readonly effect?: OperationEffect;
    readonly permission?: { readonly text?: string; readonly exempt?: string };
  };
}

const FILE_TRANSFER_OPERATIONS = 6;
const ASSET_DOWNLOAD_OPERATIONS = 3;

const SNAPSHOT = fileURLToPath(new URL('../../openapi/public-api.v1.json', import.meta.url));

const CURRENT_OPERATION_IDS = new Set(OPERATION_IDS.values());
const PROSE_NAME = /`([a-z][a-zA-Z0-9]*(?:_[a-zA-Z0-9]+)*)`/g;
const PROSE_TERMS = new Set([
  'agentId',
  'agentName',
  'appMajor',
  'billing_not_configured',
  'brain_busy',
  'brain_creation_failed',
  'brain_reopening',
  'build_failed',
  'company_domain_required',
  'document_share_only',
  'document_unavailable',
  'file_unavailable',
  'first_charge',
  'guest_lookups',
  'insufficient_role',
  'list_my_shared',
  'manifest_mismatch',
  'member_removed',
  'membership_pending',
  'no_named_role',
  'node_modules',
  'page_refused',
  'part_busy',
  'part_interrupted',
  'parts_reset',
  'past_due',
  'publish_unavailable',
  'read_only',
  'uploadLimits',
  'write_outcome_unknown',
  ...KNOWN_REFUSAL_REASONS,
  ...WORKSPACE_ACTIONS,
  CREATION_DEADLINE_EXCEEDED,
]);

function noncanonicalOperationNames(prose: string): string[] {
  return [...prose.matchAll(TOOL_NAMED_OPERATION)].flatMap(([, name]) => {
    if (name === undefined) return [];
    const operationId = OPERATION_IDS.get(name);
    return operationId !== undefined && operationId !== name ? [name] : [];
  });
}

interface DocumentOperationEntry {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly effect: OperationEffect | undefined;
  readonly tags: readonly string[];
  readonly inputs: ReadonlyMap<string, string>;
}

function documentOperationEntries(document: PublicApiDocument): DocumentOperationEntry[] {
  type BodySchema = JsonSchema & {
    readonly anyOf?: readonly BodySchema[];
    readonly oneOf?: readonly BodySchema[];
  };
  const schemas = (document.components?.schemas ?? {}) as Record<string, BodySchema>;
  const fields = (schema: BodySchema | undefined): string[] => {
    const resolved =
      schema?.$ref === undefined ? schema : schemas[schema.$ref.split('/').pop() ?? ''];
    return [
      ...Object.keys(resolved?.properties ?? {}),
      ...[...(resolved?.anyOf ?? []), ...(resolved?.oneOf ?? [])].flatMap(fields),
    ];
  };
  return Object.entries(document.paths ?? {}).flatMap(([path, item]) =>
    Object.entries(item ?? {}).flatMap(([method, value]) => {
      if (typeof value !== 'object' || value === null || !('operationId' in value)) return [];
      const operation = value as OpenApiOperation & { readonly tags?: readonly string[] };
      const inputs = new Map<string, string>([
        ...fields(operation.requestBody?.content?.['application/json']?.schema).map(
          (name) => [name, 'body'] as const,
        ),
        ...(operation.parameters ?? []).map((parameter) => [parameter.name, parameter.in] as const),
      ]);
      return [
        {
          operationId: operation.operationId,
          method,
          path,
          effect: operation['x-openknowledge']?.effect,
          tags: operation.tags ?? [],
          inputs,
        },
      ];
    }),
  );
}

function tagSlug(name: string): string {
  return name.toLowerCase().replaceAll(/[ _]/g, '-');
}

function operationTags(document: { readonly paths?: Record<string, unknown> }): Set<string> {
  return new Set(
    Object.values(document.paths ?? {}).flatMap((item) =>
      Object.values(item ?? {}).flatMap((value) =>
        typeof value === 'object' && value !== null && 'tags' in value
          ? (value.tags as string[])
          : [],
      ),
    ),
  );
}

const TYPED_NOT_FOUND_OPERATIONS: readonly string[] = [
  'brains_assets_path_download',
  'brains_assets_download',
  'brains_assets_versions_download',
  'brains_imports_register',
  'brains_imports_delete',
  'brains_imports_batches_submit',
  'brains_imports_asset_upload',
  'brains_imports_seal',
  'brains_uploads_parts_upload',
];

let publishedDocument: ReturnType<typeof buildPublicApiDocument> | undefined;

async function freshPublicApiDocument() {
  publishedDocument ??= buildPublicApiDocument();
  return structuredClone(await publishedDocument);
}

describe('public API OpenAPI snapshot', () => {
  it('matches the committed document', async () => {
    expect(
      shareRepeatedComponents(await freshPublicApiDocument()),
      'The published API document is stale; run `pnpm --dir packages/core run api:snapshot` and commit the result.',
    ).toEqual(JSON.parse(readFileSync(SNAPSHOT, 'utf8')));
  });

  it('lists the open snapshot statuses and uses ready for a page that can be served', async () => {
    const document = await freshPublicApiDocument();
    const statuses = ['queued', 'building', 'ready', 'retained', 'failed', 'canceled'];
    expect(document.components?.schemas?.SitePageSnapshot).toMatchObject({
      properties: { status: { type: 'string', 'x-extensible-enum': statuses, examples: statuses } },
    });
  });

  it('lists cancelled as an open import status', async () => {
    const document = await freshPublicApiDocument();
    const statuses = ['importing', 'sealed', 'canceled'];
    expect(document.components?.schemas?.FileTransferImportState).toMatchObject({
      properties: { status: { type: 'string', 'x-extensible-enum': statuses, examples: statuses } },
    });
  });

  it('shares parameters, headers and responses without changing what the document says', async () => {
    const document = await freshPublicApiDocument();
    const shared = shareRepeatedComponents(await freshPublicApiDocument());
    expect(Object.keys(shared.components ?? {})).toEqual(
      expect.arrayContaining(['parameters', 'headers', 'responses']),
    );
    expect(inlineSharedComponents(shared)).toEqual(document);
  });

  it('gives every published component a readable name, without a hash', () => {
    const { components } = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as {
      components: Record<string, Record<string, unknown>>;
    };
    const names = Object.values(components).flatMap((kind) => Object.keys(kind));
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => /_[0-9a-f]{6}$/.test(name))).toEqual([]);
  });

  it('refuses an overlong header rather than publishing an empty reference beside a valid header', () => {
    const operation = (operationId: string) => ({
      operationId,
      responses: {
        200: {
          description: 'OK',
          headers: {
            ['X'.repeat(81)]: { description: 'Long'.repeat(40), schema: { type: 'string' } },
            Example: { description: 'Short'.repeat(40), schema: { type: 'string' } },
          },
        },
      },
    });
    const paths = { '/a': { get: operation('a') }, '/b': { get: operation('b') } };
    expect(() => shareRepeatedComponents({ paths })).toThrow('No short component name');
  });

  it('names a shared response by its model, then its headers, then its status, then its content, whatever order operations come in', () => {
    const refusal = (description: string) => ({
      description,
      content: {
        'application/json': {
          schema: {
            oneOf: [
              { $ref: '#/components/schemas/Forbidden' },
              { $ref: '#/components/schemas/ErrorBody' },
            ],
          },
        },
      },
    });
    const challenged = {
      ...refusal('Refused until the caller signs in again.'),
      headers: { 'WWW-Authenticate': { schema: { type: 'string' } } },
    };
    const operation = (operationId: string, responses: Record<string, unknown>) => ({
      get: { operationId, responses },
    });
    const document = {
      paths: {
        '/a': operation('a', { 403: refusal('Refused by the brain.'), 404: refusal('Missing.') }),
        '/b': operation('b', { 403: refusal('Refused by the brain.'), 404: refusal('Missing.') }),
        '/c': operation('c', { 403: refusal('Refused by the workspace.') }),
        '/d': operation('d', { 403: refusal('Refused by the workspace.'), 401: challenged }),
        '/e': operation('e', { 401: challenged }),
      },
      components: { schemas: {} },
    };
    const namesOf = (paths: typeof document.paths) => {
      const shared = shareRepeatedComponents({ ...structuredClone(document), paths }) as {
        components: { responses: Record<string, { description: string }> };
      };
      return Object.fromEntries(
        Object.entries(shared.components.responses).map(([name, { description }]) => [
          name,
          description,
        ]),
      );
    };
    const expected = {
      Forbidden: 'Refused by the brain.',
      Forbidden2: 'Refused by the workspace.',
      ForbiddenStatus404: 'Missing.',
      ForbiddenWithWWWAuthenticate: 'Refused until the caller signs in again.',
    };
    expect(namesOf(structuredClone(document.paths))).toEqual(expected);
    const { '/a': a, '/b': b, '/c': c, '/d': d, '/e': e } = structuredClone(document.paths);
    expect(namesOf({ '/e': e, '/c': c, '/d': d, '/a': a, '/b': b })).toEqual(expected);
  });

  it('checks the published errors of every served procedure, file transfer and file download', async () => {
    const answers = guardedOperationAnswers(await assemblePublicApiDocument('served'));
    expect(Object.keys(answers).toSorted()).toEqual(
      [
        ...listPublicApiProcedures(publicApiContract).map(({ route }) => route),
        CLOUD_STARTUP_ROUTE,
        ...FILE_TRANSFER_ROUTES,
        ...Object.values(ASSET_DOWNLOAD_ROUTES),
      ]
        .map((route) => route.operationId)
        .toSorted(),
    );
    expect(
      GUARDED_OPERATION_ANSWERS,
      'The guarded answer table is stale; run `pnpm --dir packages/core run api:snapshot` and commit the result.',
    ).toEqual(answers);
  });

  it('documents the ordinary forbidden response for a company-access join', async () => {
    const document = await freshPublicApiDocument();
    const join = document.paths?.['/v1/workspaces/{workspaceId}/join']?.post;
    expect(join?.responses?.['403']).toMatchObject({
      headers: { 'WWW-Authenticate': { schema: { type: 'string' } } },
      content: {
        'application/json': {
          schema: {
            anyOf: [
              {
                allOf: [
                  { $ref: '#/components/schemas/ErrorBody' },
                  {
                    properties: {
                      code: {
                        enum: ['FORBIDDEN', 'ACCOUNT_DEACTIVATED'],
                        'x-enumDescriptions': {
                          FORBIDDEN: expect.any(String),
                          ACCOUNT_DEACTIVATED: expect.any(String),
                        },
                      },
                    },
                  },
                ],
              },
              {
                allOf: [
                  { $ref: '#/components/schemas/ErrorBody' },
                  {
                    not: {
                      required: ['code'],
                      properties: {
                        code: { enum: ['FORBIDDEN', 'ACCOUNT_DEACTIVATED'] },
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    });
  });

  it('names operations in published prose by their operationId', async () => {
    expect(noncanonicalOperationNames(JSON.stringify(await freshPublicApiDocument()))).toEqual([]);
  });

  it('rejects a tool-style spelling when it differs from the operation ID', () => {
    expect(noncanonicalOperationNames('Use `me_joinable_workspaces_list`.')).toEqual([
      'me_joinable_workspaces_list',
    ]);
  });

  it('accepts an underscore name that is already the canonical operation ID', () => {
    expect(noncanonicalOperationNames('Use `workspaces_invitations_list`.')).toEqual([]);
  });

  it('names only current operations, commands and terms in published prose', async () => {
    const document = await assemblePublicApiDocument();
    const defined = new Set<string>();
    const collect = (value: unknown): void => {
      if (typeof value === 'string') defined.add(value);
      else if (Array.isArray(value)) value.forEach(collect);
      else if (value !== null && typeof value === 'object')
        for (const [key, entry] of Object.entries(value)) {
          defined.add(key);
          collect(entry);
        }
    };
    collect(document);
    for (const tool of Object.keys(TOOL_CATALOG)) defined.add(tool);
    const unknown = [...JSON.stringify(document).matchAll(PROSE_NAME)]
      .map(([, name]) => name)
      .filter(
        (name): name is string =>
          name !== undefined &&
          /[A-Z_]/.test(name) &&
          !OPERATION_IDS.has(name) &&
          !CURRENT_OPERATION_IDS.has(name) &&
          !defined.has(name) &&
          !PROSE_TERMS.has(name),
      );
    expect([...new Set(unknown)]).toEqual([]);
  });

  it('describes every operation parameter', async () => {
    const document = await freshPublicApiDocument();
    const schemas = (document.components?.schemas ?? {}) as Record<
      string,
      { description?: string }
    >;
    const described = (schema: { $ref?: string; description?: string } | undefined) =>
      Boolean(
        schema?.description ||
          (schema?.$ref && schemas[schema.$ref.replace('#/components/schemas/', '')]?.description),
      );
    const parameters = Object.entries(document.paths ?? {}).flatMap(([path, item]) =>
      Object.entries(item ?? {}).flatMap(([method, operation]) =>
        (
          ((operation as { parameters?: unknown[] }).parameters ?? []) as {
            in: string;
            name: string;
            description?: string;
            schema?: { $ref?: string; description?: string };
          }[]
        ).map((parameter) => ({
          label: `${method.toUpperCase()} ${path} ${parameter.in} ${parameter.name}`,
          parameter,
        })),
      ),
    );
    expect(parameters.length).toBeGreaterThan(0);
    expect(
      parameters
        .filter(({ parameter }) => !parameter.description && !described(parameter.schema))
        .map(({ label }) => label),
    ).toEqual([]);
  });

  it('names an HTTP error code’s one component after the code, and a cause’s after its code and the data component it references', async () => {
    const schemas = (await freshPublicApiDocument()).components?.schemas ?? {};
    const httpCodes: ReadonlySet<string> = new Set(PUBLIC_API_ERROR_CODES);
    let errorComponents = 0;
    for (const [name, schema] of Object.entries(schemas)) {
      if (!isErrorEnvelopeComponent(schema)) continue;
      const { code, data } = schema.properties as {
        code?: { const?: unknown };
        data?: { $ref?: string; anyOf?: { $ref?: string }[] };
      };
      if (typeof code?.const !== 'string') continue;
      errorComponents += 1;
      const base = code.const
        .toLowerCase()
        .split('_')
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join('');
      const referenced = (data?.$ref === undefined ? (data?.anyOf ?? []) : [data]).map(({ $ref }) =>
        $ref?.split('/').pop(),
      );
      expect(name).toBe(
        httpCodes.has(code.const) || referenced.length !== 1 ? base : `${base}${referenced[0]}`,
      );
    }
    expect(errorComponents).toBeGreaterThan(0);
  });

  it('accepts a type-only payload as the data of every listed error that is not a cause', () => {
    const refused: string[] = [];
    for (const { route, procedure } of listPublicApiProcedures(publicApiContract))
      for (const [code, config] of Object.entries(procedure['~orpc'].errorMap)) {
        if (isCauseCode(code) || config?.data === undefined) continue;
        const read = config.data['~standard'].validate({
          type: 'urn:openknowledge:error:not-found',
        });
        if (read instanceof Promise || read.issues !== undefined)
          refused.push(`${route.operationId} ${code}`);
      }
    expect(refused).toEqual([]);
  });

  it('publishes one envelope per HTTP error code, whose data is one component that every operation narrows', async () => {
    const schemas = (await freshPublicApiDocument()).components?.schemas ?? {};
    const models = {
      BadRequest: 'InvalidRequestDetails',
      NotFound: 'MissingResource',
      PreconditionFailed: 'CurrentEtag',
      PayloadTooLarge: 'SizeLimit',
      TooManyRequests: 'UploadRateLimited',
      Conflict: 'ClientOutdatedRefusal',
    };
    for (const [envelope, model] of Object.entries(models)) {
      const data = (schemas[envelope] as JsonSchema | undefined)?.properties?.data;
      expect(data, envelope).toMatchObject({ $ref: `#/components/schemas/${model}` });
      expect(data, envelope).not.toHaveProperty('anyOf');
    }
    expect(schemas).not.toHaveProperty('RefusalProblemTypeOnly');
    expect((schemas.MissingResource as JsonSchema).properties?.resource).toMatchObject({
      'x-extensible-enum': expect.arrayContaining([
        'brain',
        'document',
        'folder',
        'workspace',
        'operation',
      ]),
    });
  });

  it('publishes each refusal cause once, and each operation refusal as a union of causes', async () => {
    const schemas = (await freshPublicApiDocument()).components?.schemas ?? {};
    expect(openRefusalReasons(schemas, KNOWN_REFUSAL_REASONS)).toEqual([]);
    expect(refusalCausesDeclaredTwice(schemas, {})).toEqual([]);
    for (const legacy of [
      'WorkspaceMemberRemovalRefusal',
      'BrainLeaveRefusal',
      'AccountSettingsRefusal',
      'BrainSettingsRefusal',
      'BrainTransferRefusal',
      'InvitationResendLimit',
      'WorkspaceDeletionAccessBlocked',
      'DocumentAccessConflict',
    ])
      expect(Object.keys(schemas), legacy).not.toContain(legacy);
  });

  it('lists the company domain rule only on the operation that can answer it', () => {
    const codesOf = (operationId: string) =>
      Object.keys(
        listPublicApiProcedures(publicApiContract).find(
          ({ route }) => route.operationId === operationId,
        )?.procedure['~orpc'].errorMap ?? {},
      );
    expect(codesOf('workspaces_invitations_create')).toEqual(
      expect.arrayContaining(['TEAM_WORKSPACE_REQUIRED', 'COMPANY_DOMAIN_REQUIRED']),
    );
    for (const operationId of [
      'workspaces_invitations_update',
      'workspaces_invitations_delete',
      'workspaces_invitations_resend',
      'workspaces_companyDomains_approve',
      'workspaces_companyDomains_remove',
    ]) {
      expect(codesOf(operationId), operationId).toContain('TEAM_WORKSPACE_REQUIRED');
      expect(codesOf(operationId), operationId).not.toContain('COMPANY_DOMAIN_REQUIRED');
    }
  });

  it('titles every error component with its own component name', async () => {
    const schemas = (await freshPublicApiDocument()).components?.schemas ?? {};
    const errors = Object.entries(schemas).flatMap(([name, schema]) =>
      isErrorEnvelopeComponent(schema) ? [{ name, title: schema.title }] : [],
    );
    expect(errors.length).toBeGreaterThan(1);
    expect(errors.filter(({ name, title }) => title !== name)).toEqual([]);
  });

  it('describes every component and every property inside it', async () => {
    const schemas = (await freshPublicApiDocument()).components?.schemas ?? {};
    type Schema = {
      description?: string;
      type?: unknown;
      $ref?: string;
      anyOf?: Schema[];
      oneOf?: Schema[];
      allOf?: Schema[];
      items?: Schema;
      additionalProperties?: Schema | boolean;
      properties?: Record<string, Schema>;
    };
    const described = (schema: Schema | undefined): boolean =>
      schema !== undefined &&
      (Boolean(schema.description) ||
        (schema.$ref !== undefined &&
          described(schemas[schema.$ref.split('/').pop() ?? ''] as Schema | undefined)) ||
        schema.anyOf?.every((option) => described(option) || option.type === 'null') === true);
    const undescribed = (schema: Schema, path: string): string[] => [
      ...Object.entries(schema.properties ?? {}).flatMap(([name, property]) => [
        ...(described(property) ? [] : [`${path}.${name}`]),
        ...undescribed(property, `${path}.${name}`),
      ]),
      ...(['anyOf', 'oneOf', 'allOf'] as const).flatMap((key) =>
        (schema[key] ?? []).flatMap((member, index) =>
          undescribed(member, `${path}.${key}[${index}]`),
        ),
      ),
      ...(schema.items === undefined ? [] : undescribed(schema.items, `${path}[]`)),
      ...(typeof schema.additionalProperties === 'object'
        ? undescribed(schema.additionalProperties, `${path}{}`)
        : []),
    ];
    const missing = Object.entries(schemas).flatMap(([name, value]) => {
      const schema = value as Schema;
      return [...(schema.description ? [] : [name]), ...undescribed(schema, name)];
    });
    expect(missing).toEqual([]);
  });

  it('leaves unlisted operations out of the document', async () => {
    const unlisted = listPublicApiProcedures(publicApiContract).filter(
      ({ procedure }) => !isPublishedProcedure(procedure),
    );
    const published = Object.values((await freshPublicApiDocument()).paths ?? {}).flatMap((item) =>
      Object.values(item ?? {}).flatMap((value) =>
        typeof value === 'object' && value !== null && 'operationId' in value
          ? [value.operationId]
          : [],
      ),
    );
    expect(unlisted).not.toHaveLength(0);
    for (const { route } of unlisted) expect(published).not.toContain(route.operationId);
  });

  it('leaves the route families of unlisted operations out of every guide', async () => {
    const document = await freshPublicApiDocument();
    const familyOf = (path: string): string | undefined => {
      const segments = path.split('/');
      return segments.find(
        (segment, index) =>
          segments[index - 1]?.startsWith('{') === true && !segment.startsWith('{'),
      );
    };
    const topicOf = (family: string): RegExp => {
      const words = family
        .split('-')
        .map((word, index, all) =>
          index === all.length - 1 ? `${word.replace(/s$/, '')}s?` : word,
        );
      return new RegExp(`\\b${words.join('[\\s-]+')}\\b`, 'i');
    };
    const publishedSegments = new Set(
      Object.keys(document.paths ?? {}).flatMap((path) => path.split('/')),
    );
    const unlistedFamilies = [
      ...new Set(
        listPublicApiProcedures(publicApiContract)
          .filter(({ procedure }) => !isPublishedProcedure(procedure))
          .flatMap(({ route }) => familyOf(route.path ?? '') ?? []),
      ),
    ].filter((family) => !publishedSegments.has(family));
    const guideLines = [
      document.info.description,
      ...(document.tags ?? []).map((tag) => tag.description),
    ].flatMap((text) => (text ?? '').split('\n'));
    expect(unlistedFamilies).not.toHaveLength(0);
    expect(guideLines.join('')).not.toBe('');
    for (const family of unlistedFamilies)
      expect(topicOf(family).test(family.replaceAll('-', ' ')), family).toBe(true);
    expect(
      unlistedFamilies.flatMap((family) =>
        guideLines.filter((line) => topicOf(family).test(line)).map((line) => `${family}: ${line}`),
      ),
    ).toEqual([]);
  });

  it('preserves permission descriptions, authentication and stability on every operation', async () => {
    const document = await freshPublicApiDocument();
    const procedures = PUBLISHED_PROCEDURES;
    const operations = Object.values(document.paths ?? {}).flatMap((item) =>
      Object.values(item ?? {})
        .filter((value) => typeof value === 'object' && value !== null && 'operationId' in value)
        .map((value) => value as Record<string, unknown>),
    );
    expect(operations).toHaveLength(
      procedures.length + FILE_TRANSFER_OPERATIONS + ASSET_DOWNLOAD_OPERATIONS,
    );
    expect(new Set(operations.map((operation) => operation.operationId)).size).toBe(
      operations.length,
    );
    for (const operation of operations) {
      expect(['draft', 'alpha', 'beta', 'stable'], String(operation.operationId)).toContain(
        operation['x-stability-level'],
      );
      expect(operation['x-openknowledge'], String(operation.operationId)).toHaveProperty(
        'permission',
      );
      expect(
        String(operation.description).match(/### Required permissions/g),
        String(operation.operationId),
      ).toHaveLength(1);
      expect(String(operation.description), String(operation.operationId)).toMatch(
        /^[^#\s][^\n]*\S[\s\S]*\n\n### Required permissions\n/,
      );
    }
    for (const { route, meta } of procedures) {
      const operation = operations.find((entry) => entry.operationId === route.operationId);
      expect(operation, route.operationId).toBeDefined();
      expect(operation?.description, route.operationId).toBe(
        canonicalizeOperationNames(
          renderOperationDescription(route.description, meta.permission, meta.defaultOrder),
        ),
      );
      expect(operation?.description, route.operationId).toMatch(/### Required permissions\n\n\S.+/);
      expect(operation?.['x-openknowledge']).toMatchObject({
        permission: canonicalizeOperationNames(meta.permission),
      });
      expect(operation?.['x-stability-level'], route.operationId).toBe(meta.stability);
      if (meta.permission.exempt === undefined)
        expect(operation?.security, route.operationId).toEqual(
          CREDENTIAL_POLICY_SCHEMES[meta.credentials ?? 'none'].map((scheme) => ({
            [scheme]: [],
          })),
        );
      else {
        expect(operation?.security, route.operationId).toEqual([]);
        expect(Object.keys(operation?.responses ?? {}), route.operationId).toContain('401');
        expect(Object.keys(operation?.responses ?? {}), route.operationId).not.toContain('409');
        expect(Object.keys(operation?.responses ?? {}), route.operationId).not.toContain('403');
      }
    }
  });

  it('lists the session headers on every brain write that checks them', async () => {
    const brainOperations = new Set<string>(
      BRAIN_PUBLIC_API_ROUTES.filter(({ family }) => family !== 'settings').map(
        ({ operationId }) => operationId,
      ),
    );
    const document = await freshPublicApiDocument();
    const writes = documentOperations(document).filter(
      (operation) =>
        brainOperations.has(String(operation.operationId)) &&
        (operation['x-openknowledge'] as { effect: string }).effect !== 'read',
    );
    expect(writes.map(({ operationId }) => operationId)).toContain('brains_comments_create');
    expect(
      writes
        .filter((operation) => {
          const names = ((operation.parameters ?? []) as { name?: string }[]).map(
            ({ name }) => name,
          );
          return !names.includes(SESSION_ID_HEADER) || !names.includes(SESSION_NAME_HEADER);
        })
        .map(({ operationId }) => operationId),
    ).toEqual([]);
  });

  it.each([
    [CLOUD_REQUEST_HEADER.appVersion, CLOUD_RESPONSE_HEADER.minAppVersion],
    [CLIENT_VERSION_HEADER.runtime, CLOUD_RESPONSE_HEADER.minAppVersion],
    [CLOUD_REQUEST_HEADER.expectedPrincipalId, CLOUD_RESPONSE_HEADER.authError],
  ])('lists %s on exactly the operations whose 409 carries %s', async (sent, answered) => {
    const operations = documentOperations(await freshPublicApiDocument());
    const listing = operations
      .filter((operation) =>
        ((operation.parameters ?? []) as { name?: string }[]).some(({ name }) => name === sent),
      )
      .map(({ operationId }) => operationId);
    const refusing = operations
      .filter((operation) => {
        const responses = operation.responses as Record<string, { headers?: object } | undefined>;
        return answered in (responses['409']?.headers ?? {});
      })
      .map(({ operationId }) => operationId);
    expect(refusing.length).toBeGreaterThan(0);
    expect(listing).toEqual(refusing);
  });

  it('documents every header an OpenKnowledge client may send or a served reference operation declares', async () => {
    const document = await freshPublicApiDocument();
    const guide = document.tags?.find(({ name }) => name === 'Request headers')?.description ?? '';
    const declared = documentOperations(publicApiSpecification(document)).flatMap((operation) =>
      ((operation.parameters ?? []) as { in?: string; name?: string }[])
        .filter((parameter) => parameter.in === 'header')
        .map(({ name }) => name ?? ''),
    );
    const undocumented = [...new Set([...CLOUD_RENDERER_REQUEST_HEADERS, ...declared])].filter(
      (name) => !guide.toLowerCase().includes(`\`${name.toLowerCase()}\``),
    );
    expect(undocumented).toEqual([]);
  });

  it('publishes the browser session only where it is the only credential, and on every download', async () => {
    const document = await freshPublicApiDocument();
    const downloads = new Set<string>(
      Object.values(ASSET_DOWNLOAD_ROUTES).map(({ operationId }) => operationId),
    );
    const listing = Object.values(document.paths ?? {})
      .flatMap((item) => Object.values(item ?? {}))
      .filter((value) => typeof value === 'object' && value !== null && 'operationId' in value)
      .map((value) => {
        const operation = value as { operationId: string; security?: object[] };
        return {
          operationId: operation.operationId,
          schemes: (operation.security ?? []).flatMap((requirement) => Object.keys(requirement)),
        };
      });
    const misplaced = listing
      .filter(
        ({ operationId, schemes }) =>
          schemes.includes(BROWSER_SESSION_SECURITY_SCHEME) &&
          !downloads.has(operationId) &&
          schemes.length !== 1,
      )
      .map(({ operationId }) => operationId);
    const unlisted = listing
      .filter(
        ({ operationId, schemes }) =>
          downloads.has(operationId) && !schemes.includes(BROWSER_SESSION_SECURITY_SCHEME),
      )
      .map(({ operationId }) => operationId);
    expect({ misplaced, unlisted }).toEqual({ misplaced: [], unlisted: [] });
    expect(listing.filter(({ operationId }) => downloads.has(operationId))).toHaveLength(
      downloads.size,
    );
  });

  it('defines every security scheme an operation names', async () => {
    const document = await freshPublicApiDocument();
    expect(document.security).toEqual([{ [PUBLIC_API_SECURITY_SCHEME]: [] }]);
    const defined = Object.keys(document.components?.securitySchemes ?? {});
    expect(defined).toEqual([
      PUBLIC_API_SECURITY_SCHEME,
      FIRST_PARTY_SECURITY_SCHEME,
      UPLOAD_PART_TOKEN_SECURITY_SCHEME,
      BROWSER_SESSION_SECURITY_SCHEME,
    ]);
    const named = new Set(
      Object.values(document.paths ?? {})
        .flatMap((item) => Object.values(item ?? {}))
        .filter((value) => typeof value === 'object' && value !== null && 'operationId' in value)
        .flatMap((value) => (value as OpenApiOperation & { security?: object[] }).security ?? [])
        .flatMap((requirement) => Object.keys(requirement)),
    );
    expect([...named].sort()).toEqual([...defined].sort());
    const partUpload = FILE_TRANSFER_ROUTES.find(
      ({ operationId }) => operationId === 'brains_uploads_parts_upload',
    );
    for (const path of Object.keys(fileTransferOpenApi.paths)) {
      for (const operation of Object.values(document.paths?.[path] ?? {})) {
        if (typeof operation !== 'object' || operation === null || !('operationId' in operation))
          continue;
        expect((operation as { security?: object[] }).security, path).toEqual(
          path === partUpload?.path
            ? [{ [PUBLIC_API_SECURITY_SCHEME]: [] }, { [UPLOAD_PART_TOKEN_SECURITY_SCHEME]: [] }]
            : [{ [PUBLIC_API_SECURITY_SCHEME]: [] }],
        );
      }
    }
    for (const path of Object.keys(assetDownloadOpenApi.paths)) {
      for (const operation of Object.values(document.paths?.[path] ?? {})) {
        if (typeof operation !== 'object' || operation === null || !('operationId' in operation))
          continue;
        expect((operation as { security?: object[] }).security, path).toEqual([
          { [PUBLIC_API_SECURITY_SCHEME]: [] },
          { [BROWSER_SESSION_SECURITY_SCHEME]: [] },
        ]);
      }
    }
  });

  it('publishes brain roles without activation alternatives or inactive errors', async () => {
    const document = await freshPublicApiDocument();
    const serialized = JSON.stringify(document);
    expect(serialized).not.toContain('brain-role-activation');
    expect(serialized).not.toContain('feature_not_active');
    expect(serialized).not.toContain('Not yet available');
    for (const [operationId, relation] of [
      ['brains_audience_get', 'can_view'],
      ['brains_audience_switch', 'can_manage_owners'],
      ['brains_members_list', 'can_view'],
      ['brains_delete', 'can_delete'],
    ]) {
      const operations = Object.values(document.paths ?? {}).flatMap((item) =>
        Object.values(item ?? {}),
      );
      const operation = operations.find(
        (value) =>
          typeof value === 'object' &&
          value !== null &&
          'operationId' in value &&
          value.operationId === operationId,
      );
      expect(operation, operationId).toMatchObject({
        'x-openknowledge': {
          permission: {
            requires: { kind: 'brain-relation', brain: { object: 'brain', relation } },
          },
        },
      });
    }
  });

  it('keeps per-recipient updates in a strict body and removals in the ifMatch query', async () => {
    const document = await freshPublicApiDocument();
    const operations = document.paths?.['/v1/brains/{brainId}/members/{userId}'];
    const parameters = [
      { in: 'path', name: 'brainId', required: true },
      { in: 'path', name: 'userId', required: true },
    ];
    const headers = [
      { in: 'header', name: 'If-Match', required: false },
      { in: 'header', name: 'openknowledge-connection-type' },
      { in: 'header', name: 'openknowledge-expected-principal-id' },
      { in: 'header', name: 'openknowledge-cloud-app-version' },
      { in: 'header', name: 'openknowledge-client-runtime' },
      { in: 'header', name: 'x-request-id' },
      { in: 'header', name: 'traceparent' },
    ];
    expect(operations?.patch?.parameters).toMatchObject([...parameters, ...headers]);
    expect(operations?.patch?.requestBody).toMatchObject({
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['role', 'ifMatch'],
            properties: {
              role: { enum: ['owner', 'editor', 'viewer'] },
              ifMatch: { type: 'string' },
            },
          },
        },
      },
    });
    expect(operations?.delete?.parameters).toMatchObject([
      ...parameters,
      { in: 'query', name: 'ifMatch', required: true, schema: { type: 'string' } },
      ...headers,
    ]);
    expect(operations?.delete).not.toHaveProperty('requestBody');
    for (const operation of [operations?.patch, operations?.delete]) {
      expect(operation?.responses).toHaveProperty('200');
      expect(operation?.responses).not.toHaveProperty('202');
      expect(operation?.responses).toHaveProperty('412');
      expect(operation?.['x-openknowledge']).toMatchObject({ idempotent: false });
    }
  });

  it('marks a conditional theme replacement idempotent even if a retry returns 412', async () => {
    const document = await freshPublicApiDocument();
    const theme = document.paths?.['/v1/me/settings/themes/{themeId}'];
    expect(theme?.put?.['x-openknowledge']).toMatchObject({ idempotent: true });
    expect(theme?.put?.responses).toHaveProperty('412');
    expect(theme?.delete?.['x-openknowledge']).toMatchObject({ idempotent: false });
  });

  it('leaves files off the skill write replies, which never read content', async () => {
    const schemas = (await freshPublicApiDocument()).components?.schemas ?? {};
    for (const name of [
      'SkillMovedToAgents',
      'SkillForkResolved',
      'SkillImported',
      'SkillReimported',
      'SkillReverted',
      'BrainSkillSummary',
    ])
      expect((schemas[name] as JsonSchema).properties, name).not.toHaveProperty('files');
    expect((schemas.BrainSkill as JsonSchema).properties).toHaveProperty('files');
  });

  it.each([
    'brains_skills_replace',
    'brains_skills_update',
    'brains_skills_rename',
    'brains_skills_duplicate',
  ])(
    'answers %s with the skill summary on every success, which carries no files',
    async (operationId) => {
      const document = await freshPublicApiDocument();
      const operation = documentOperations(document).find(
        (candidate) => candidate.operationId === operationId,
      );
      const successes = Object.entries(operation?.responses ?? {})
        .filter(([status]) => status.startsWith('2'))
        .map(([status, success]) => {
          const reference = (success as { readonly $ref?: string }).$ref;
          const response = (
            reference === undefined
              ? success
              : document.components?.responses?.[reference.split('/').at(-1) ?? '']
          ) as
            | {
                readonly content?: Record<
                  string,
                  { readonly schema?: { readonly allOf?: unknown[] } }
                >;
              }
            | undefined;
          return [status, response] as const;
        });
      expect(successes.length).toBeGreaterThan(0);
      for (const [status, response] of successes)
        expect(response?.content?.['application/json']?.schema?.allOf?.[0], status).toEqual({
          $ref: '#/components/schemas/BrainSkillSummary',
        });
    },
  );

  it('requires a body naming at least one change on the partial updates, and refuses unknown settings', async () => {
    const document = await freshPublicApiDocument();
    const body = (path: string, method: 'patch' | 'post') => {
      const requestBody = document.paths?.[path]?.[method]?.requestBody as
        | { required?: boolean; content: Record<string, { schema: JsonSchema }> }
        | undefined;
      return {
        required: requestBody?.required,
        schema: requestBody?.content['application/json']?.schema,
      };
    };
    const namesOneOf = (fields: string[]) => ({
      required: true,
      schema: expect.objectContaining({ anyOf: fields.map((field) => ({ required: [field] })) }),
    });
    expect(body('/v1/me', 'patch')).toEqual(namesOneOf(['name', 'imageSource']));
    expect(body('/v1/workspaces/{workspaceId}', 'patch')).toEqual(
      namesOneOf(['name', 'description']),
    );
    expect(body('/v1/brains/{brainId}', 'patch')).toEqual(
      namesOneOf(['name', 'alias', 'description']),
    );
    expect(body('/v1/brains/{brainId}/skills/{name}', 'patch')).toEqual(
      namesOneOf(['frontmatter', 'body', 'listChanges']),
    );
    expect(
      body('/v1/brains/{brainId}/documents/{documentId}/content/frontmatter/patch', 'post'),
    ).toEqual(namesOneOf(['set', 'remove', 'listChanges']));
    expect(body('/v1/brains/{brainId}/settings', 'patch').schema).toMatchObject({
      additionalProperties: false,
    });
  });

  it('lists known statuses on every invitation response without closing the enum', async () => {
    const document = await freshPublicApiDocument();
    const workspace = ['pending', 'accepted', 'declined', 'canceled', 'expired'];
    const file = ['pending', 'accepted', 'canceled', 'expired'];
    for (const [name, statuses] of Object.entries({
      SentWorkspaceInvitation: workspace,
      SentDocumentInvitation: file,
      WorkspaceInvitationForYou: workspace,
      DocumentInvitationForYou: file,
      WorkspaceInvitationCreation: workspace,
      DocumentInvitationCreation: file,
      WorkspaceInvitationPreview: workspace,
      DocumentInvitationPreview: file,
      AcceptedDocumentInvitationForYou: file,
      UnknownSentInvitation: workspace,
      UnknownInvitationForYou: workspace,
      UnknownInvitationCreation: workspace,
      UnknownInvitationResend: workspace,
    })) {
      const schema = document.components?.schemas?.[name];
      expect(schema, name).toMatchObject({
        required: expect.arrayContaining(['status']),
        properties: {
          status: { type: 'string', 'x-extensible-enum': statuses, examples: statuses },
        },
      });
      expect(schema, name).not.toHaveProperty('properties.status.enum');
    }
  });

  it('publishes unified invitation routes', async () => {
    const document = await freshPublicApiDocument();
    const management = document.paths?.['/v1/workspaces/{workspaceId}/invitations/{invitationId}'];
    expect(management?.delete).toBeDefined();
    expect(management?.patch?.operationId).toBe('workspaces_invitations_update');
    expect(management?.delete?.parameters).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ in: 'query', name: 'documentId' })]),
    );
    expect(management?.delete?.parameters).toEqual([
      expect.objectContaining({ in: 'path', name: 'workspaceId', required: true }),
      expect.objectContaining({ in: 'path', name: 'invitationId', required: true }),
      expect.objectContaining({
        in: 'header',
        name: 'openknowledge-connection-type',
        required: false,
      }),
      expect.objectContaining({ in: 'header', name: 'If-Match', required: false }),
      expect.objectContaining({
        in: 'header',
        name: 'openknowledge-expected-principal-id',
        required: false,
      }),
      expect.objectContaining({ in: 'header', name: 'openknowledge-cloud-app-version' }),
      expect.objectContaining({ in: 'header', name: 'openknowledge-client-runtime' }),
      expect.objectContaining({ in: 'header', name: 'x-request-id' }),
      expect.objectContaining({ in: 'header', name: 'traceparent' }),
    ]);
    expect(document.paths?.['/v1/brains/{brainId}/invitations']).toBeUndefined();
    const flat = '/v1/invitations/{invitationId}';
    expect(Object.keys(document.paths?.[flat] ?? {}).sort()).toEqual(['get']);
    for (const suffix of ['preview', 'accept', 'decline', 'resend'])
      expect(document.paths?.[`${flat}/${suffix}`]).toBeUndefined();
    const recipient = document.paths?.['/v1/invitations/{invitationId}']?.get;
    const token = recipient?.parameters?.find(
      (parameter) => parameter.in === 'query' && parameter.name === 'token',
    );
    expect(token).toBeDefined();
    expect(token?.required).not.toBe(true);
  });

  it.each([
    ['/v1/brains/{brainId}/settings', 'validation.links', 'on'],
    ['/v1/me/settings', 'editor.wordWrap', false],
  ] as const)('publishes the accepted settings changes at %s', async (path, name, value) => {
    const document = await freshPublicApiDocument();
    const schema =
      document.paths?.[path]?.patch?.requestBody?.content?.['application/json']?.schema;
    const validate = new Ajv2020({ strict: false }).compile(schema ?? {});
    expect(validate({ set: {}, reset: [name] })).toBe(true);
    expect(validate({ set: { [name]: value }, reset: [] })).toBe(true);
    expect(validate({})).toBe(false);
    expect(validate({ set: {}, reset: [] })).toBe(false);
    expect(validate({ reset: [name, name] })).toBe(false);
  });

  it('preserves invitation body alternatives in the published request schemas', async () => {
    const document = await freshPublicApiDocument();
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const id = 'https://openknowledge.invalid/public-api.v1.json';
    ajv.addSchema({ $id: id, components: document.components });
    const compile = (schema: unknown) =>
      ajv.compile(
        JSON.parse(
          JSON.stringify(schema ?? {}).replaceAll('"#/components/', `"${id}#/components/`),
        ),
      );
    const base = '/v1/workspaces/{workspaceId}/invitations';
    const create = compile(
      document.paths?.[base]?.post?.requestBody?.content?.['application/json']?.schema,
    );
    const update = compile(
      document.paths?.['/v1/workspaces/{workspaceId}/invitations/{invitationId}']?.patch
        ?.requestBody?.content?.['application/json']?.schema,
    );
    const documentId = '00000000-0000-4000-8000-000000000001';
    const file = {
      kind: 'document',
      email: 'ada@example.com',
      brainId: 'brain',
      documentId,
      role: 'viewer',
    };
    expect(create({ email: 'ada@example.com' })).toBe(false);
    expect(create({ kind: 'workspace', email: 'ada@example.com' })).toBe(true);
    expect(create(file)).toBe(true);
    expect(create({ ...file, brains: [] })).toBe(false);
    expect(create({ ...file, documentId: undefined })).toBe(false);
    expect(create({ kind: 'workspace', email: 'ada@example.com', role: 'viewer' })).toBe(false);
    expect(create({ kind: 'workspace', email: 'ada@example.com', workspaceRole: 'admin' })).toBe(
      false,
    );
    expect(update({ kind: 'workspace', role: 'admin' })).toBe(true);
    expect(update({ kind: 'workspace', workspaceRole: 'admin' })).toBe(false);
    expect(update({ kind: 'workspace', brains: [] })).toBe(true);
    expect(create({ ...file, role: 'editor' })).toBe(false);
    expect(
      create({
        kind: 'workspace',
        email: 'ada@example.com',
        brains: [{ brainId: '00000000-0000-4000-8000-000000000002', role: 'editor' }],
      }),
    ).toBe(true);
    expect(update({ kind: 'document', role: 'viewer' })).toBe(true);
    expect(update({ kind: 'document', role: 'editor' })).toBe(false);
    expect(update({ kind: 'document', role: 'viewer', workspaceRole: 'admin' })).toBe(false);
    expect(update({ kind: 'workspace', role: 'editor' })).toBe(false);
  });

  it('describes every parameter and every top-level request and response field', async () => {
    const document = await freshPublicApiDocument();
    const schemas = (document.components?.schemas ?? {}) as Record<string, JsonSchema>;
    const resolve = (schema: JsonSchema | undefined): JsonSchema | undefined => {
      let current = schema;
      while (current?.$ref !== undefined) current = schemas[current.$ref.split('/').pop() ?? ''];
      return current;
    };
    const described = (schema: JsonSchema | undefined) =>
      Boolean(schema?.description) || Boolean(resolve(schema)?.description);
    const undescribed: string[] = [];
    for (const item of Object.values(document.paths ?? {})) {
      for (const value of Object.values(item ?? {})) {
        if (typeof value !== 'object' || value === null || !('operationId' in value)) continue;
        const operation = value as OpenApiOperation;
        const id = operation.operationId;
        for (const parameter of operation.parameters ?? [])
          if (!parameter.description && !described(parameter.schema))
            undescribed.push(`${id} ${parameter.in} ${parameter.name}`);
        const fields = (side: string, schema: JsonSchema | undefined) => {
          for (const [name, field] of Object.entries(resolve(schema)?.properties ?? {}))
            if (!described(field)) undescribed.push(`${id} ${side} ${name}`);
        };
        fields('body', operation.requestBody?.content?.['application/json']?.schema);
        for (const [status, response] of Object.entries(operation.responses ?? {}))
          if (status.startsWith('2'))
            fields(`${status} response`, response.content?.['application/json']?.schema);
        const permission = operation['x-openknowledge']?.permission;
        if (operation['x-openknowledge'] !== undefined && !permission?.text && !permission?.exempt)
          undescribed.push(`${id} permission`);
      }
    }
    expect(undescribed).toEqual([]);
  });

  it('flags exactly the delete operations as destructive', async () => {
    const document = await freshPublicApiDocument();
    const procedures = listPublicApiProcedures(publicApiContract);
    const operations = Object.values(document.paths ?? {}).flatMap((item) =>
      Object.values(item ?? {})
        .filter((value) => typeof value === 'object' && value !== null && 'operationId' in value)
        .map(
          (value) => value as { operationId: string; 'x-openknowledge'?: Record<string, unknown> },
        ),
    );
    const deletes = procedures.filter(({ meta }) => meta.effect === 'delete');
    expect(deletes.length).toBeGreaterThan(0);
    expect(
      operations
        .filter((operation) => operation['x-openknowledge']?.destructive === true)
        .map((operation) => operation.operationId)
        .sort(),
    ).toEqual(deletes.map(({ route }) => route.operationId).sort());
    for (const operation of operations)
      expect(
        Object.hasOwn(operation['x-openknowledge'] ?? {}, 'destructive'),
        operation.operationId,
      ).toBe(operation['x-openknowledge']?.destructive === true);
  });

  it('authors examples the contract accepts and returns unchanged', async () => {
    for (const { procedure, input, output, errors } of PUBLIC_API_OPERATION_EXAMPLES) {
      const operationId = String(getOpenAPIMeta(procedure)?.operationId);
      const [inputSchema] = procedure['~orpc'].inputSchemas ?? [];
      const [outputSchema] = procedure['~orpc'].outputSchemas ?? [];
      if (input !== undefined) {
        const parsed = await inputSchema?.['~standard'].validate(input);
        expect(parsed?.issues, `${operationId} input`).toBeUndefined();
      }
      if (output !== undefined) {
        const parsed = await outputSchema?.['~standard'].validate(output);
        expect(parsed?.issues, `${operationId} output`).toBeUndefined();
        expect(parsed && 'value' in parsed ? parsed.value : undefined, operationId).toEqual(output);
      }
      for (const [status, { value }] of Object.entries(errors ?? {})) {
        const where = `${operationId} ${status}`;
        const declared = procedure['~orpc'].errorMap[value.code];
        expect(declared, where).toBeDefined();
        expect(String(ERROR_STATUSES[value.code as keyof typeof ERROR_STATUSES]), where).toBe(
          status,
        );
        if (value.code === 'BAD_REQUEST') continue;
        if (declared?.data === undefined) expect(value.data, where).toBeUndefined();
        else {
          const data = await declared.data['~standard'].validate(value.data);
          expect(data.issues, where).toBeUndefined();
        }
      }
    }
  });

  it('shows the body the server sends for a request that fails validation', async () => {
    let failures = 0;
    for (const { procedure, errors } of PUBLIC_API_OPERATION_EXAMPLES) {
      const operationId = String(getOpenAPIMeta(procedure)?.operationId);
      const [inputSchema] = procedure['~orpc'].inputSchemas ?? [];
      for (const { input, value } of Object.values(errors ?? {})) {
        if (value.code !== 'BAD_REQUEST') continue;
        failures += 1;
        expect(input, operationId).toBeDefined();
        const parsed = await inputSchema?.['~standard'].validate(input);
        expect(value, operationId).toEqual({
          code: 'BAD_REQUEST',
          message: 'Input validation failed',
          data: { issues: JSON.parse(JSON.stringify(parsed?.issues?.map(toPublicSchemaIssue))) },
        });
      }
    }
    expect(failures).toBeGreaterThan(0);
  });

  it('publishes every example where the document schema accepts it', async () => {
    const document = await freshPublicApiDocument();
    const base = 'https://openknowledge.invalid/public-api.v1.json';
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats.default(ajv);
    ajv.addSchema({ $id: base, components: document.components });
    const check = (schema: unknown, value: unknown, where: string) => {
      const absolute = JSON.parse(
        JSON.stringify(schema).replaceAll('"#/components/', `"${base}#/components/`),
      );
      const validate = ajv.compile(absolute);
      expect(validate(value) ? [] : validate.errors, where).toEqual([]);
    };
    type Media = { schema?: unknown; examples?: Record<string, { value: unknown }> };
    const checkContent = (content: Record<string, Media> | undefined, where: string) => {
      for (const [type, media] of Object.entries(content ?? {}))
        for (const [name, example] of Object.entries(media.examples ?? {}))
          check(media.schema, example.value, `${where} ${type} ${name}`);
    };
    let examples = 0;
    for (const operation of documentOperations(document)) {
      const { operationId, parameters, requestBody, responses } = operation as {
        operationId: string;
        parameters?: { name: string; schema: unknown; example?: unknown }[];
        requestBody?: { content?: Record<string, Media> };
        responses?: Record<string, { content?: Record<string, Media> }>;
      };
      for (const parameter of parameters ?? [])
        if (parameter.example !== undefined)
          check(parameter.schema, parameter.example, `${operationId} ${parameter.name}`);
      checkContent(requestBody?.content, `${operationId} request`);
      for (const [status, response] of Object.entries(responses ?? {})) {
        examples += Object.keys(response.content?.['application/json']?.examples ?? {}).length;
        checkContent(response.content, `${operationId} ${status}`);
      }
    }
    expect(examples).toBeGreaterThanOrEqual(PUBLIC_API_OPERATION_EXAMPLES.length);
  });

  it('publishes the connection-type refusal on every signed-in account route', async () => {
    const document = await freshPublicApiDocument();
    const base = 'https://openknowledge.invalid/public-api.v1.json';
    const ajv = new Ajv2020({ strict: false });
    addFormats.default(ajv);
    ajv.addFormat('starts_with', /^urn:openknowledge:error:/);
    ajv.addSchema({ $id: base, components: document.components });
    const brainIds = new Set<string>(BRAIN_PUBLIC_API_ROUTES.map(({ operationId }) => operationId));
    const accounts = new Set(
      PUBLISHED_PROCEDURES.filter(
        ({ route, meta }) => !brainIds.has(route.operationId) && meta.credentials !== 'none',
      ).map(({ route }) => route.operationId),
    );
    expect(accounts.size).toBeGreaterThan(0);
    for (const operation of documentOperations(document)) {
      const { operationId, responses } = operation as {
        operationId: string;
        responses: Record<string, { content: Record<string, { schema: unknown }> }>;
      };
      if (!accounts.delete(operationId)) continue;
      const schema = responses['400'].content['application/json'].schema;
      const validate = ajv.compile(
        JSON.parse(JSON.stringify(schema).replaceAll('"#/components/', `"${base}#/components/`)),
      );
      const refusal = {
        code: 'AGENT_HEADER_INVALID',
        message: 'Unlisted connection type',
        data: { field: 'openknowledge-connection-type' },
      };
      expect(validate(refusal) ? [] : validate.errors, operationId).toEqual([]);
    }
    expect([...accounts]).toEqual([]);
  });

  it('accepts the agent header refusal on every operation whose 400 lists it, beside the other refusals there', async () => {
    const document = await freshPublicApiDocument();
    const base = 'https://openknowledge.invalid/public-api.v1.json';
    const ajv = new Ajv2020({ strict: false });
    addFormats.default(ajv);
    ajv.addFormat('starts_with', /^urn:openknowledge:error:/);
    ajv.addSchema({ $id: base, components: document.components });
    const schemas = (document.components?.schemas ?? {}) as Record<string, unknown>;
    const listsAgentHeaderRefusal = (schema: unknown, seen: Set<string>): boolean =>
      [...JSON.stringify(schema ?? null).matchAll(/"#\/components\/schemas\/([^"]+)"/g)].some(
        ([, name = '']) => {
          if (name === 'AgentHeaderInvalid') return true;
          if (seen.has(name)) return false;
          seen.add(name);
          return listsAgentHeaderRefusal(schemas[name], seen);
        },
      );
    const refusal = {
      code: 'AGENT_HEADER_INVALID',
      message: 'Unlisted connection type',
      data: { field: 'openknowledge-connection-type' },
    };
    const refused: Record<string, unknown> = {};
    let listed = 0;
    for (const operation of documentOperations(document)) {
      const { operationId, responses } = operation as {
        operationId: string;
        responses: Record<string, { content?: Record<string, { schema: unknown }> }>;
      };
      const schema = responses['400']?.content?.['application/json']?.schema;
      if (!listsAgentHeaderRefusal(schema, new Set())) continue;
      listed += 1;
      const validate = ajv.compile(
        JSON.parse(JSON.stringify(schema).replaceAll('"#/components/', `"${base}#/components/`)),
      );
      if (!validate(refusal)) refused[operationId] = validate.errors;
    }
    expect(listed).toBeGreaterThan(0);
    expect(refused).toEqual({});
  });

  it('accepts a missing-brain NOT_FOUND on every brain operation, including asset downloads and imports, and no other NOT_FOUND data where the operation types it', async () => {
    const document = await freshPublicApiDocument();
    const base = 'https://openknowledge.invalid/public-api.v1.json';
    const ajv = new Ajv2020({ strict: false });
    addFormats.default(ajv);
    ajv.addFormat('starts_with', /^urn:openknowledge:error:/);
    ajv.addSchema({ $id: base, components: document.components });
    const refusal = {
      code: 'NOT_FOUND',
      message: 'Project not found',
      data: { resource: 'brain', type: 'urn:openknowledge:error:unknown-brain' },
    };
    const strays = [
      { code: 'NOT_FOUND', message: 'Project not found', data: 42 },
      { code: 'NOT_FOUND', message: 'Project not found', data: { resource: 'workspace' } },
      {
        code: 'NOT_FOUND',
        message: 'Project not found',
        data: { resource: 'brain', type: 'urn:openknowledge:error:not-found' },
      },
    ];
    const admitted: Record<string, unknown> = {};
    const refused: Record<string, unknown> = {};
    const checked = new Set<string>();
    for (const [path, item] of Object.entries(document.paths ?? {})) {
      for (const [method, value] of Object.entries(item ?? {})) {
        if (typeof value !== 'object' || value === null || !('operationId' in value)) continue;
        const operation = value as {
          operationId: string;
          responses: Record<string, { content?: Record<string, { schema: unknown }> }>;
        };
        if (
          !GUARD_REFUSALS['brain-not-found'].appliesTo({
            operationId: operation.operationId,
            method: method.toUpperCase(),
            path,
            effect: undefined,
          })
        )
          continue;
        checked.add(operation.operationId);
        const schema = operation.responses['404']?.content?.['application/json']?.schema;
        const validate = ajv.compile(
          JSON.parse(JSON.stringify(schema).replaceAll('"#/components/', `"${base}#/components/`)),
        );
        if (!validate(refusal)) refused[operation.operationId] = validate.errors;
        if (TYPED_NOT_FOUND_OPERATIONS.includes(operation.operationId))
          for (const stray of strays)
            if (validate(stray)) admitted[operation.operationId] = stray.data;
      }
    }
    expect(admitted).toEqual({});
    for (const operationId of [
      'brains_assets_path_download',
      'brains_assets_download',
      'brains_assets_versions_download',
      'brains_imports_register',
      'brains_imports_delete',
      'brains_imports_batches_submit',
      'brains_imports_asset_upload',
      'brains_imports_seal',
    ])
      expect(checked).toContain(operationId);
    expect(refused).toEqual({});
  });

  it('validates the client-outdated refusal against the 409 of every operation that lists it', async () => {
    const document = await freshPublicApiDocument();
    const base = 'https://openknowledge.invalid/public-api.v1.json';
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats.default(ajv);
    ajv.addSchema({ $id: base, components: document.components });
    const refusal = {
      code: 'CONFLICT',
      message: 'Update OpenKnowledge to restore Cloud actions.',
      data: {
        reason: 'client-outdated',
        minAppVersion: '1.2.0',
        appVersion: '1.1.0',
        type: 'urn:openknowledge:error:client-outdated',
      },
    };
    const listing = documentOperations(document).flatMap((operation) => {
      const { operationId, responses } = operation as {
        operationId: string;
        responses?: Record<string, { content?: Record<string, { schema?: unknown }> }>;
      };
      const schema = responses?.['409']?.content?.['application/json']?.schema;
      return JSON.stringify(schema ?? null).includes('"#/components/schemas/Conflict"')
        ? [{ operationId, schema }]
        : [];
    });
    expect(listing.length).toBeGreaterThan(0);
    for (const { operationId, schema } of listing) {
      const validate = ajv.compile(
        JSON.parse(JSON.stringify(schema).replaceAll('"#/components/', `"${base}#/components/`)),
      );
      expect(validate(refusal) ? [] : validate.errors, operationId).toEqual([]);
    }
  });

  it.each([
    ['PersonalWorkspace', ['documentStorage', 'assetStorage', 'brainCount']],
    ['TeamWorkspace', ['documentStorage', 'assetStorage', 'brainCount']],
    [
      'CloudBrain',
      [
        'documentStorage',
        'assetStorage',
        'databaseStorage',
        'retainedAssetStorage',
        'historyStorage',
        'trashStorage',
      ],
    ],
  ] as const)(
    'publishes %s usage keyed by measure ID, accepting measures it does not list',
    async (component, measures) => {
      const document = await freshPublicApiDocument();
      const base = 'https://openknowledge.invalid/public-api.v1.json';
      const ajv = new Ajv2020({ strict: false, allErrors: true });
      addFormats.default(ajv);
      ajv.addSchema({ $id: base, components: document.components });
      const validate = ajv.compile({
        $ref: `${base}#/components/schemas/${component}/properties/usage`,
      });
      const counted = { unit: 'bytes', used: 1_200, limit: null, status: 'within' };
      const usage = Object.fromEntries(measures.map((id) => [id, counted]));
      expect(validate(usage) ? [] : validate.errors).toEqual([]);
      expect(validate({ ...usage, uploadCount: { ...counted, unit: 'count' } })).toBe(true);
      expect(validate({ ...usage, documentStorage: { unit: 'bytes', limit: null } })).toBe(false);
      expect(validate(Object.values(usage))).toBe(false);
    },
  );

  it('links every guide from a description and resolves every tag link', async () => {
    const document = await freshPublicApiDocument();
    const tags = document.tags ?? [];
    for (const tag of tags) expect(tag.name).toMatch(/^([A-Z][A-Za-z ]+|[a-z_]+)$/);
    const slugs = new Set(tags.map((tag) => tagSlug(tag.name)));
    const linked = new Set(
      [document.info.description, ...tags.map((tag) => tag.description)].flatMap((text) =>
        [...(text ?? '').matchAll(/\]\(#tag\/([^)]+)\)/g)].map((match) => match[1] ?? ''),
      ),
    );
    for (const slug of linked) expect(slugs, slug).toContain(slug);
    for (const guide of GUIDES.tags) expect(linked, guide.name).toContain(tagSlug(guide.name));
  });

  it('classifies brain operations as described in Accounts and brains', () => {
    const brainApi = new Set(BRAIN_PUBLIC_API_ROUTES.map((route) => route.operationId));
    for (const { route } of listPublicApiProcedures(publicApiContract)) {
      const path = route.path ?? '';
      const underBrain = path.startsWith('/v1/brains/{brainId}');
      const segment = path.split('/')[4] ?? '';
      const described = underBrain && !BRAIN_LEVEL_MANAGEMENT_SEGMENTS.includes(segment);
      expect(brainApi.has(route.operationId), route.operationId).toBe(described);
    }
  });

  it('lists and creates brains at the workspace path, with no GET /v1/brains', async () => {
    const paths = (await freshPublicApiDocument()).paths ?? {};
    const brains = paths['/v1/workspaces/{workspaceId}/brains'];
    expect(brains?.get?.operationId).toBe('brains_list');
    expect(brains?.get?.parameters).toContainEqual(
      expect.objectContaining({ in: 'path', name: 'workspaceId', required: true }),
    );
    expect(brains?.get?.parameters).not.toContainEqual(
      expect.objectContaining({ in: 'query', name: 'workspaceId' }),
    );
    expect(brains?.post?.operationId).toBe('brains_create');
    expect(paths).not.toHaveProperty('/v1/brains');
  });

  it('publishes a Cloud brain as one CloudBrain record, and the reads and renames both hosts answer as the Brain union', async () => {
    const paths = (await freshPublicApiDocument()).paths ?? {};
    const reply = (operationId: string) => {
      for (const item of Object.values(paths))
        for (const operation of Object.values(item ?? {}))
          if (
            typeof operation === 'object' &&
            operation !== null &&
            'operationId' in operation &&
            operation.operationId === operationId
          )
            return (operation.responses?.['200'] ?? operation.responses?.['201'])?.content?.[
              'application/json'
            ]?.schema;
      return undefined;
    };
    const cloud = { $ref: '#/components/schemas/CloudBrain' };
    const either = { $ref: '#/components/schemas/Brain' };
    expect(reply('brains_list')?.properties?.items?.items).toEqual(cloud);
    expect(reply('workspaces_brains_get')).toEqual(cloud);
    expect(reply('brains_create')).toEqual(cloud);
    expect(reply('brains_transfer')).toEqual(cloud);
    expect(reply('brains_get')).toEqual(either);
    expect(reply('brains_update')).toEqual(either);
  });

  it('answers a file read by path in the same record, named by id, as a file read by its ID', async () => {
    const paths = (await freshPublicApiDocument()).paths ?? {};
    const reply = (path: string) =>
      paths[path]?.get?.responses?.['200']?.content?.['application/json']?.schema;
    expect(reply('/v1/brains/{brainId}/assets/lookup')).toEqual({
      $ref: '#/components/schemas/Asset',
    });
    expect(reply('/v1/brains/{brainId}/assets/{assetId}')).toEqual({
      $ref: '#/components/schemas/Asset',
    });
  });

  it('serves the actions Paths and methods names as POST actions', async () => {
    const entries = documentOperationEntries(await freshPublicApiDocument());
    const entry = (operationId: string) =>
      entries.find((candidate) => candidate.operationId === operationId);
    expect(entry('brains_members_add')).toMatchObject({
      method: 'post',
      path: '/v1/brains/{brainId}/members',
      effect: 'action',
    });
  });

  it('takes each document name, path and ID only where Paths and methods says', async () => {
    const entries = documentOperationEntries(await freshPublicApiDocument());
    const taking = (name: string) =>
      entries
        .filter(({ inputs }) => inputs.has(name))
        .map(({ operationId }) => operationId)
        .sort();
    expect(taking('docName')).toEqual([]);
    expect(taking('documentPath')).toEqual([]);
    expect(operationsWithInput('docName')).toEqual([]);
    expect(operationsWithInput('documentPath')).toEqual([]);
    for (const { operationId, method, inputs } of entries)
      if (inputs.has('docName'))
        expect(inputs.get('docName'), operationId).toBe(method === 'get' ? 'query' : 'body');
    expect(taking('path').filter((id) => taking('docName').includes(id))).toEqual([]);
    expect(taking('docId')).toEqual([]);
    expect(taking('path').filter((id) => taking('documentId').includes(id))).toEqual([
      'brains_assets_lookup',
      'brains_comments_create',
      'brains_comments_list',
      'brains_documents_move',
    ]);
    const commentsOperations = entries.filter(({ tags }) => tags.includes('comments'));
    expect(commentsOperations.map(({ operationId }) => operationId)).toEqual(
      expect.arrayContaining(['brains_comments_create', 'brains_comments_list']),
    );
    expect(
      commentsOperations
        .filter(
          ({ inputs }) =>
            ['docName', 'path'].some((name) => inputs.has(name)) && !inputs.has('documentId'),
        )
        .map(({ operationId }) => operationId),
    ).toEqual([]);
    expect(taking('documentId')).toEqual([
      'brains_assets_lookup',
      'brains_comments_create',
      'brains_comments_list',
      'brains_documents_access_add',
      'brains_documents_access_get',
      'brains_documents_access_list',
      'brains_documents_access_remove',
      'brains_documents_access_update',
      'brains_documents_content_findReplace',
      'brains_documents_content_frontmatter_patch',
      'brains_documents_content_get',
      'brains_documents_content_write',
      'brains_documents_delete',
      'brains_documents_duplicate',
      'brains_documents_get',
      'brains_documents_headings_list',
      'brains_documents_move',
      'brains_documents_undo',
      'brains_documents_versions_get',
      'brains_documents_versions_list',
      'brains_documents_versions_restore',
      'brains_site_pages_list',
      'brains_site_pages_publish',
      'workspaces_invitations_create',
      'workspaces_invitations_list',
    ]);
  });

  it('gives as action path examples only endings that action operations use', async () => {
    const endings = new Set(
      Object.entries((await freshPublicApiDocument()).paths ?? {}).flatMap(([path, item]) =>
        Object.values(item ?? {}).flatMap((operation) =>
          (operation as OpenApiOperation)['x-openknowledge']?.effect === 'action'
            ? [path.split('/').at(-1)]
            : [],
        ),
      ),
    );
    expect(ACTION_PATH_EXAMPLES.filter((ending) => !endings.has(ending))).toEqual([]);
  });

  it('tags every operation outside file_transfer with the tool its operationId falls under', async () => {
    const document = await freshPublicApiDocument();
    const mistagged = Object.values(document.paths ?? {})
      .flatMap((item) => Object.values(item ?? {}))
      .filter(
        (value): value is { operationId: string; tags?: string[] } =>
          typeof value === 'object' && value !== null && 'operationId' in value,
      )
      .filter((operation) => !operation.tags?.includes(fileTransferTag.name))
      .filter((operation) => operation.tags?.join() !== toolOfOperation(operation.operationId))
      .map((operation) => `${operation.operationId}: ${JSON.stringify(operation.tags)}`);
    expect(mistagged).toEqual([]);
  });

  it('places every operation tag in exactly one scope group, so no guide has operations', async () => {
    const grouped = TAG_GROUPS.flatMap((group) => group.tags.map((tag) => tag.name));
    for (const name of grouped) expect(name).toMatch(/^[a-z]+(?:_[a-z]+)*$/);
    expect(fileTransferTag).toMatchObject({
      name: 'file_transfer',
      'x-displayName': 'File transfer',
    });
    expect(new Set(grouped).size).toBe(grouped.length);
    expect([...operationTags(await freshPublicApiDocument())].sort()).toEqual([...grouped].sort());
  });

  it('publishes Cloud and current-host servers and bearer authentication, non-empty request bodies, stable storage imports and clean terminology', async () => {
    const document = await freshPublicApiDocument();
    expect(document.servers).toEqual([
      { url: 'https://app.openknowledge.com', description: 'OpenKnowledge Cloud' },
      { url: '/', description: 'Current host (local server or custom origin)' },
    ]);
    const bearer = document.components?.securitySchemes?.[PUBLIC_API_SECURITY_SCHEME];
    expect(bearer).toMatchObject({ type: 'http', scheme: 'bearer' });
    expect(bearer).not.toHaveProperty('flows');
    for (const [path, item] of Object.entries(document.paths ?? {})) {
      for (const [method, value] of Object.entries(item ?? {})) {
        if (typeof value !== 'object' || value === null || !('operationId' in value)) continue;
        const operation = value as OpenApiOperation & { 'x-stability-level'?: string };
        if (path.startsWith('/v1/brains/{brainId}/imports/'))
          expect(operation['x-stability-level'], `${method} ${path}`).toBe('stable');
        const schema = operation.requestBody?.content?.['application/json']?.schema as
          | {
              type?: string;
              properties?: Record<string, unknown>;
              anyOf?: unknown[];
              oneOf?: unknown[];
              allOf?: unknown[];
              $ref?: string;
            }
          | undefined;
        if (
          schema?.type === 'object' &&
          schema.$ref === undefined &&
          schema.anyOf === undefined &&
          schema.oneOf === undefined &&
          schema.allOf === undefined &&
          schema.properties !== undefined
        )
          expect(Object.keys(schema.properties).length, operation.operationId).toBeGreaterThan(0);
      }
    }
    expect(JSON.stringify({ ...document, servers: undefined })).not.toContain(
      'app.openknowledge.com',
    );
    const serialized = JSON.stringify(document);
    for (const forbidden of [
      'openfga_churn',
      'ProjectSpaceBreakdown',
      'ProjectSpaceItem',
      '/api/server-info',
      '/folders/config',
      'lint settings writes',
      'after the browser URL hash',
      'publish Worker',
      'This Worker streams directly to R2',
      'server-info `uploadLimits`',
    ])
      expect(serialized, forbidden).not.toContain(forbidden);
  });

  it('publishes EmailDomain with format hostname, examples and no raw regex, and documents InputValidationIssues on 400', async () => {
    const document = await freshPublicApiDocument();
    const schemas = (document.components?.schemas ?? {}) as Record<string, Record<string, unknown>>;
    expect(schemas.EmailDomain).toMatchObject({
      type: 'string',
      format: 'hostname',
      minLength: 3,
      maxLength: 253,
      examples: ['acme.com', 'eng.acme.co.uk'],
    });
    expect(schemas.EmailDomain).not.toHaveProperty('pattern');
    expect((schemas.Me?.properties as Record<string, unknown>)?.companyDomain).toMatchObject({
      anyOf: [{ $ref: '#/components/schemas/EmailDomain' }, { type: 'null' }],
    });
    expect((schemas.Me?.properties as Record<string, unknown>)?.email).toMatchObject({
      type: 'string',
      format: 'email',
    });
    expect((schemas.Me?.properties as Record<string, unknown>)?.email).not.toHaveProperty(
      'pattern',
    );
    const approve = document.paths?.['/v1/workspaces/{workspaceId}/company-domains/{domain}']?.put;
    expect(approve?.parameters).toContainEqual(
      expect.objectContaining({
        in: 'path',
        name: 'domain',
        schema: { $ref: '#/components/schemas/EmailDomain' },
      }),
    );
    expect(approve?.responses?.['400']).toMatchObject({
      content: {
        'application/json': {
          schema: {
            anyOf: [
              {
                allOf: [
                  { $ref: '#/components/schemas/BadRequest' },
                  {
                    type: 'object',
                    properties: {
                      data: {
                        type: 'object',
                        properties: {
                          issues: {
                            type: 'array',
                            items: { $ref: '#/components/schemas/InputValidationIssue' },
                          },
                        },
                      },
                    },
                  },
                ],
              },
              { $ref: '#/components/schemas/AgentHeaderInvalid' },
              {
                allOf: [
                  { $ref: '#/components/schemas/ErrorBody' },
                  {
                    not: {
                      required: ['code'],
                      properties: {
                        code: { enum: ['BAD_REQUEST', 'AGENT_HEADER_INVALID'] },
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    });
  });
});
