import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { inlineSharedComponents } from '../openapi-components.ts';
import { BRAIN_ID_HEADER } from '../public-api/brain-identity.ts';
import {
  INSTANCE_SECRET_SCHEME,
  LOCAL_API_PATH_PREFIX,
  LOCAL_ENDPOINT_SECURITY_SCHEME,
  renderOperationDescription,
} from '../public-api/define.ts';
import { BRAIN_ACCESS_CAUSE_CODES } from '../public-api/errors/causes/brain.ts';
import { ERROR_STATUSES } from '../public-api/errors/causes/index.ts';
import { guardRefusalsOf } from '../public-api/guard-refusals.ts';
import { guardedOperationAnswers } from '../public-api/openapi-document.ts';
import {
  documentOperations,
  openRefusalReasons,
  refusalCausesDeclaredTwice,
  shareRepeatedComponents,
} from '../public-api/openapi-document-builders.ts';
import { literalsIn } from '../public-api/openapi-response-evolution.ts';
import { listPublicApiProcedures } from '../public-api/procedures.ts';
import { KNOWN_REFUSAL_REASONS } from '../public-api/refusal-reasons.ts';
import { LOCAL_BRAIN_API_PERMISSION } from './admission.ts';
import { localEndpointContract, localServerContract } from './contract.ts';
import { LOCAL_DEVICE_BRAIN_SETTINGS_PATH } from './device-brain-settings.ts';
import { LOCAL_DEVICE_SETTINGS_PATH } from './device-settings.ts';
import { LOCAL_ME_SETTINGS_PATH } from './me-settings.ts';
import {
  buildLocalApiDocument,
  DOCUMENTED_CONTRACT,
  LOCAL_API_TAGS,
  LOCAL_FOLDER_SYNC_CONTRACT,
  LOCAL_FOLDER_SYNC_OPERATIONS,
} from './openapi-document.ts';

const SNAPSHOT = fileURLToPath(new URL('../../openapi/local-api.v1.json', import.meta.url));

interface ListedOperation {
  readonly operationId: string;
  readonly security?: unknown;
  readonly 'x-openknowledge': {
    readonly effect?: 'read' | 'create' | 'update' | 'delete' | 'action';
    readonly permission?: { readonly requires?: unknown };
  };
  readonly responses: Readonly<
    Record<
      string,
      | {
          readonly content?: {
            readonly 'application/json'?: {
              readonly schema?: {
                readonly oneOf?: readonly { readonly $ref?: string }[];
                readonly anyOf?: readonly { readonly $ref?: string }[];
              };
            };
          };
        }
      | undefined
    >
  >;
}

describe('local API OpenAPI snapshot', () => {
  it.each([
    [LOCAL_DEVICE_SETTINGS_PATH, 'LocalDeviceSettings'],
    [LOCAL_DEVICE_BRAIN_SETTINGS_PATH, 'LocalDeviceBrainSettings'],
    [LOCAL_ME_SETTINGS_PATH, 'LocalMySettings'],
  ])('documents read-only settings problems only on GET %s', async (path, name) => {
    const document = await buildLocalApiDocument();
    const route = document.paths?.[path];
    const response = 'responses.200.content.application/json.schema.$ref';
    expect(route?.get).toHaveProperty(response, `#/components/schemas/${name}`);
    expect(route?.patch).toHaveProperty(response, `#/components/schemas/Updated${name}`);
    const read = document.components?.schemas?.[name];
    const updated = document.components?.schemas?.[`Updated${name}`];
    expect(read).toHaveProperty('properties.unreadable');
    expect(updated).toHaveProperty('properties.settings');
    expect(updated).not.toHaveProperty('properties.unreadable');
    if (path === LOCAL_ME_SETTINGS_PATH) {
      expect(read).toHaveProperty('properties.cloudUnreachable');
      expect(updated).toHaveProperty('properties.savedThemesInUse');
      expect(updated).not.toHaveProperty('properties.cloudUnreachable');
    }
  });

  it('marks a conditional theme replacement idempotent even if a retry returns 412', async () => {
    const document = await buildLocalApiDocument();
    const theme = document.paths?.['/v1/local/me/settings/themes/{themeId}'];
    expect(theme?.put?.['x-openknowledge']).toMatchObject({ idempotent: true });
    expect(theme?.put?.responses).toHaveProperty('412');
  });

  it('matches the committed document', async () => {
    expect(
      shareRepeatedComponents(await buildLocalApiDocument()),
      'The published local API document is stale; run `pnpm --dir packages/core run api:snapshot` and commit the result.',
    ).toEqual(JSON.parse(readFileSync(SNAPSHOT, 'utf8')));
  });

  it('shares parameters and responses without changing what the document says', async () => {
    const document = await buildLocalApiDocument();
    const shared = shareRepeatedComponents(await buildLocalApiDocument());
    expect(Object.keys(shared.components ?? {})).toEqual(
      expect.arrayContaining(['parameters', 'responses']),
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

  it('publishes each refusal cause once, and each operation refusal as a union of causes', async () => {
    const schemas = (await buildLocalApiDocument()).components?.schemas ?? {};
    expect(openRefusalReasons(schemas, KNOWN_REFUSAL_REASONS)).toEqual([]);
    expect(refusalCausesDeclaredTwice(schemas, {})).toEqual([]);
    for (const legacy of [
      'AccountSettingsRefusal',
      'LocalDeviceSettingsRefusal',
      'LocalDeviceBrainSettingsRefusal',
    ])
      expect(Object.keys(schemas), legacy).not.toContain(legacy);
  });

  it('lists the brain ID header on exactly the operations that check it', async () => {
    const operations = documentOperations(await buildLocalApiDocument());
    const listing = operations.filter((operation) =>
      ((operation.parameters ?? []) as { name?: string }[]).some(
        ({ name }) => name === BRAIN_ID_HEADER,
      ),
    );
    const served = operations.filter((operation) => {
      const { requires } = (
        operation['x-openknowledge'] as {
          permission: { requires: { kind: string; admission?: string } };
        }
      ).permission;
      return requires.kind === 'local-server' && requires.admission !== 'managed-instance';
    });
    expect(served.length).toBeGreaterThan(0);
    expect(listing.map(({ operationId }) => operationId)).toEqual(
      served.map(({ operationId }) => operationId),
    );
  });

  it('documents every local operation and the folder sync capabilities check with its permission, stability and effect', async () => {
    const document = await buildLocalApiDocument();
    const procedures = listPublicApiProcedures(DOCUMENTED_CONTRACT);
    const operations = documentOperations(document);
    expect(operations).toHaveLength(procedures.length);
    expect(
      Object.keys(document.paths ?? {})
        .filter((path) => !path.startsWith(LOCAL_API_PATH_PREFIX))
        .sort(),
    ).toEqual(
      [
        ...new Set(
          listPublicApiProcedures(LOCAL_FOLDER_SYNC_CONTRACT).map(({ route }) => route.path),
        ),
      ].sort(),
    );
    for (const { route, meta } of procedures) {
      const operation = operations.find((entry) => entry.operationId === route.operationId);
      const folderSync = LOCAL_FOLDER_SYNC_OPERATIONS.has(route.operationId);
      const permission = folderSync ? LOCAL_BRAIN_API_PERMISSION : meta.permission;
      if (!folderSync)
        expect(operation?.description, route.operationId).toBe(
          renderOperationDescription(route.description, permission, meta.defaultOrder),
        );
      expect(operation?.['x-stability-level'], route.operationId).toBe(meta.stability);
      expect(['draft', 'alpha', 'beta', 'stable'], route.operationId).toContain(
        operation?.['x-stability-level'],
      );
      expect(operation?.['x-openknowledge'], route.operationId).toMatchObject({
        effect: meta.effect,
        permission,
      });
    }
  });

  it('requires the instance secret only on the operations that manage the running server', async () => {
    const operations = documentOperations(await buildLocalApiDocument());
    for (const { route } of listPublicApiProcedures(localServerContract)) {
      const operation = operations.find((entry) => entry.operationId === route.operationId);
      expect(operation?.security, route.operationId).toEqual(
        ['local_server_diagnostics_replace', 'local_server_retire'].includes(route.operationId)
          ? [{ [INSTANCE_SECRET_SCHEME]: [] }]
          : [],
      );
      expect(Object.keys(operation?.responses ?? {}), route.operationId).not.toContain('401');
    }
  });

  it('lists the folder sync capabilities check with no credential and with each refusal a local server makes before it runs', async () => {
    const document = await buildLocalApiDocument();
    const schemas = (document.components?.schemas ?? {}) as Record<
      string,
      { readonly properties?: { readonly code?: { readonly const?: unknown } } }
    >;
    const operations = Object.entries(document.paths ?? {}).flatMap(([path, item]) =>
      Object.entries(item ?? {}).flatMap(([method, value]) =>
        typeof value === 'object' &&
        value !== null &&
        'operationId' in value &&
        LOCAL_FOLDER_SYNC_OPERATIONS.has(String(value.operationId))
          ? [{ path, method: method.toUpperCase(), operation: value as ListedOperation }]
          : [],
      ),
    );
    expect(operations).toHaveLength(LOCAL_FOLDER_SYNC_OPERATIONS.size);
    for (const { path, method, operation } of operations) {
      expect(operation.security, operation.operationId).toEqual([]);
      expect(Object.keys(operation.responses), operation.operationId).not.toContain('401');
      expect(operation['x-openknowledge'].permission?.requires, operation.operationId).toEqual({
        kind: 'local-server',
        admission: 'ingress',
      });
      for (const refusal of guardRefusalsOf('local')) {
        if (
          !refusal.appliesTo({
            operationId: operation.operationId,
            method,
            path,
            effect: operation['x-openknowledge'].effect,
          })
        )
          continue;
        const schema =
          operation.responses[String(ERROR_STATUSES[refusal.code])]?.content?.['application/json']
            ?.schema;
        const listed = (schema?.oneOf ?? schema?.anyOf ?? []).flatMap(
          (branch) => literalsIn(branch, 'code', schemas) ?? [],
        );
        expect(listed, `${operation.operationId} ${refusal.code}`).toContain(refusal.code);
      }
    }
  });

  it('lists BRAIN_BUSY on every operation a folder server holds while Import again copies the brain, and not on those it answers meanwhile', async () => {
    const document = await buildLocalApiDocument();
    const answers = guardedOperationAnswers(document);
    const unlisted = listPublicApiProcedures(localServerContract)
      .map(({ route }) => route.operationId)
      .filter((id) => !answers[id]?.['429']?.includes('BRAIN_BUSY'));
    expect(unlisted.toSorted()).toEqual([
      'local_server_diagnostics_replace',
      'local_server_retire',
    ]);
  });

  it('lists on no operation a cause that only a Cloud brain or Cloud membership answers', async () => {
    const document = await buildLocalApiDocument();
    const schemas = document.components?.schemas ?? {};
    const listed = documentOperations(document).flatMap((value) => {
      const operation = value as unknown as ListedOperation;
      return Object.values(operation.responses).flatMap((response) => {
        const schema = response?.content?.['application/json']?.schema;
        return (schema?.oneOf ?? schema?.anyOf ?? []).flatMap((branch) =>
          (literalsIn(branch, 'code', schemas) ?? []).map((code) => ({
            operationId: operation.operationId,
            code,
          })),
        );
      });
    });
    const cloudOnly = new Set<string>([...BRAIN_ACCESS_CAUSE_CODES, 'MEMBERSHIP_PENDING']);
    expect(listed).toContainEqual({
      operationId: 'brains_folderSync_capabilities_get',
      code: 'LOOPBACK_REQUIRED',
    });
    expect(listed.filter(({ code }) => cloudOnly.has(code))).toEqual([]);
  });

  it('lists the 500 error for each brain operation and the empty shutdown response', async () => {
    const document = await buildLocalApiDocument();
    const schemas = document.components?.schemas ?? {};
    const operations = documentOperations(document);
    for (const [id, failure] of [
      ['local_brains_list', 'INTERNAL_SERVER_ERROR'],
      ['local_brains_get', 'INTERNAL_SERVER_ERROR'],
      ['local_brains_delete', 'BRAIN_NOT_DELETED'],
    ] as const) {
      const operation = operations.find(({ operationId }) => operationId === id);
      const unavailable = operation?.responses?.['503'];
      expect(unavailable, id).toHaveProperty('description');
      expect(unavailable, id).not.toHaveProperty('content');
      const failed = operation?.responses?.['500'];
      const schema = failed?.content?.['application/json']?.schema;
      const branches = schema !== undefined && Array.isArray(schema.anyOf) ? schema.anyOf : [];
      expect(
        branches.flatMap((branch) => literalsIn(branch, 'code', schemas) ?? []),
        id,
      ).toContain(failure);
    }
  });

  it('lists registry outages only on device skills operations that fetch a source', async () => {
    const document = await buildLocalApiDocument();
    const schemas = document.components?.schemas ?? {};
    const operations = documentOperations(document) as unknown as ListedOperation[];
    const listed = operations.filter((operation) => {
      const response = operation.responses['503'];
      const schema = response?.content?.['application/json']?.schema;
      return schema?.anyOf?.some((branch) =>
        literalsIn(branch, 'code', schemas)?.includes('REGISTRY_UNREACHABLE'),
      );
    });
    expect(listed.map(({ operationId }) => operationId).sort()).toEqual([
      'local_device_skills_import',
      'local_device_skills_reimport',
      'local_device_skills_upstream_get',
    ]);
    for (const operation of listed)
      expect(operation.responses['503']).toHaveProperty('headers.Retry-After');
  });

  it('asks the background process’s operations for the capability header and lists only what the endpoint answers', async () => {
    const document = await buildLocalApiDocument();
    expect(document.components?.securitySchemes).toEqual({
      [INSTANCE_SECRET_SCHEME]: expect.objectContaining({
        type: 'apiKey',
        in: 'header',
        name: 'openknowledge-retire-secret',
      }),
      [LOCAL_ENDPOINT_SECURITY_SCHEME]: expect.objectContaining({
        type: 'apiKey',
        in: 'header',
        name: 'openknowledge-local-capability',
      }),
    });
    const operations = documentOperations(document);
    for (const { route } of listPublicApiProcedures(localEndpointContract)) {
      const operation = operations.find((entry) => entry.operationId === route.operationId);
      expect(operation?.security, route.operationId).toEqual([
        { [LOCAL_ENDPOINT_SECURITY_SCHEME]: [] },
      ]);
      expect(operation?.responses?.['404'], route.operationId).toHaveProperty(
        'content.application/json',
      );
      for (const refusal of ['403', '421'])
        expect(
          operation?.responses?.[refusal],
          `${route.operationId} ${refusal}`,
        ).not.toHaveProperty('content');
    }
    const account = operations.find((entry) => entry.operationId === 'local_account_get');
    expect(
      Object.keys(account?.responses ?? {})
        .filter((status) => !status.endsWith('XX'))
        .sort(),
    ).toEqual(['200', '403', '404', '412', '421', '503']);
    expect(account?.responses?.['503']).toMatchObject({
      headers: { 'openknowledge-local-state': { schema: { const: 'cloud_unreachable' } } },
    });
  });

  it('describes every tag an operation uses, and no other', async () => {
    const used = new Set(
      documentOperations(await buildLocalApiDocument()).flatMap(
        (operation) => operation.tags as string[],
      ),
    );
    expect([...used].sort()).toEqual(LOCAL_API_TAGS.map((tag) => tag.name).sort());
  });
});
