import { oc } from '@orpc/contract';
import { OpenAPIGenerator } from '@orpc/openapi';
import { ZodToJsonSchemaConverter } from '@orpc/zod';
import { expect, test } from 'vitest';
import { z } from 'zod';
import {
  deprecatedUntil,
  getPublicApiDeprecation,
  getPublicApiMeta,
  procedure,
  publicApiDeprecation,
} from './define.ts';
import { deprecationHeaders } from './deprecation.ts';
import { skillRegistryContract } from './families/skills/registry.ts';

test('only registry get opts into preview streaming and the flag stays out of OpenAPI', async () => {
  const { get, search, list, discover } = skillRegistryContract;
  expect(getPublicApiMeta(get)?.streamPreviewJson).toBe(true);
  for (const route of [search, list, discover]) {
    const meta = getPublicApiMeta(route);
    expect(meta).toHaveProperty('effect', 'read');
    expect(meta).not.toHaveProperty('streamPreviewJson');
  }
  const document = await new OpenAPIGenerator({
    converters: [new ZodToJsonSchemaConverter()],
  }).generate({ skillRegistry: skillRegistryContract }, { version: '3.2.0' });
  const operation = document.paths?.['/v1/skill-registry/skill']?.get;
  expect(operation?.operationId).toBe('skillRegistry_get');
  expect(operation).toHaveProperty('x-openknowledge.effect', 'read');
  expect(operation).not.toHaveProperty('streamPreviewJson');
  expect(operation?.['x-openknowledge']).not.toHaveProperty('streamPreviewJson');
});

test('a deprecated route, its sunset date, its replacement and deprecated fields reach the OpenAPI document both checks read', async () => {
  const listThings = procedure(
    {
      method: 'GET',
      path: '/v1/things',
      operationId: 'brains_things_list',
      summary: 'List things',
      description: 'Lists the things.',
      deprecated: true,
      deprecatedAt: '2026-12-01',
      sunset: '2027-01-15',
      replacement: 'things_list',
    },
    {
      credentials: 'api-client',
      permission: {
        requires: { kind: 'authenticated-account' },
        text: 'An authenticated account.',
      },
      stability: 'beta',
      effect: 'read',
    },
  )
    .input(z.object({ legacy: z.string().meta(deprecatedUntil('2027-01-15')).optional() }))
    .output(z.object({ old: z.string().meta(deprecatedUntil('2027-01-15')) }));
  const document = await new OpenAPIGenerator({
    converters: [new ZodToJsonSchemaConverter()],
  }).generate({ listThings }, { version: '3.1.1' });
  const operation = document.paths?.['/v1/things']?.get;
  expect(operation?.deprecated).toBe(true);
  expect(operation).toHaveProperty('x-sunset', '2027-01-15');
  expect(operation).toHaveProperty('x-openknowledge-replacement', 'things_list');
  expect(operation).not.toHaveProperty('x-speakeasy-deprecation-replacement');
  expect(operation).not.toHaveProperty('deprecatedAt');
  expect(operation).not.toHaveProperty('replacement');
  expect(operation?.['x-openknowledge']).not.toHaveProperty('deprecatedAt');
  expect(getPublicApiDeprecation(listThings)).toEqual({
    deprecatedAt: '2026-12-01',
    sunset: '2027-01-15',
    replacement: 'things_list',
  });
  expect(operation?.parameters).toContainEqual(
    expect.objectContaining({
      in: 'query',
      name: 'legacy',
      deprecated: true,
      'x-sunset': '2027-01-15',
      schema: expect.objectContaining({ deprecated: true, 'x-sunset': '2027-01-15' }),
    }),
  );
  expect(operation?.responses?.['200']).toMatchObject({
    content: {
      'application/json': {
        schema: { properties: { old: { deprecated: true, 'x-sunset': '2027-01-15' } } },
      },
    },
  });
});

test('a deprecated route needs calendar dates for its Deprecation and Sunset headers, in order', () => {
  const route = {
    method: 'GET',
    path: '/v1/things',
    operationId: 'brains_things_list',
    summary: 'List things',
    description: 'Lists the things.',
  } as const;
  const meta = {
    credentials: 'api-client',
    permission: { requires: { kind: 'authenticated-account' }, text: 'An account.' },
    stability: 'beta',
    effect: 'read',
  } as const;
  const deprecated = { ...route, deprecated: true, deprecatedAt: '2027-01-01' } as const;
  for (const date of ['2027-1-15', '2027-13-01', '2027-02-30', '1e3-0-0'] as const) {
    expect(() => deprecatedUntil(date)).toThrow(/not a YYYY-MM-DD calendar date/);
    expect(() => procedure({ ...deprecated, sunset: date }, meta)).toThrow(
      /sunset .* is not a YYYY-MM-DD calendar date/,
    );
    expect(() =>
      procedure({ ...deprecated, deprecatedAt: date, sunset: '2027-12-31' }, meta),
    ).toThrow(/deprecatedAt .* is not a YYYY-MM-DD calendar date/);
  }
  expect(() => procedure({ ...route, sunset: '2027-01-15' }, meta)).toThrow(
    /sets a sunset date without deprecated: true/,
  );
  expect(() => procedure({ ...route, deprecatedAt: '2027-01-15' }, meta)).toThrow(
    /sets deprecatedAt without deprecated: true/,
  );
  expect(() => procedure({ ...route, replacement: 'things_list' }, meta)).toThrow(
    /sets replacement without deprecated: true/,
  );
  expect(() => procedure({ ...route, deprecated: true, sunset: '2027-01-15' }, meta)).toThrow(
    /without the deprecatedAt and sunset dates/,
  );
  expect(() => procedure(deprecated, meta)).toThrow(/without the deprecatedAt and sunset dates/);
  expect(() => procedure({ ...deprecated, sunset: '2026-12-31' }, meta)).toThrow(
    /sunset date earlier than its deprecatedAt date/,
  );
  expect(() =>
    procedure({ ...deprecated, sunset: '2027-01-01', replacement: 'brains_things_list' }, meta),
  ).toThrow(/names itself as its replacement/);
  expect(getPublicApiDeprecation(procedure({ ...deprecated, sunset: '2027-01-01' }, meta))).toEqual(
    { deprecatedAt: '2027-01-01', sunset: '2027-01-01' },
  );
  expect(getPublicApiDeprecation(procedure(route, meta))).toBeUndefined();
});

test('renders the RFC 9745 Deprecation date and the RFC 8594 Sunset date at midnight UTC', () => {
  expect(deprecationHeaders({ deprecatedAt: '2026-10-13', sunset: '2026-11-05' })).toEqual([
    ['Deprecation', '@1791849600'],
    ['Sunset', 'Thu, 05 Nov 2026 00:00:00 GMT'],
  ]);
});

test('the deprecation meta refuses a date its headers cannot carry wherever it is attached', () => {
  expect(() =>
    oc.meta(publicApiDeprecation({ deprecatedAt: '2027-02-30', sunset: '2027-03-01' })),
  ).toThrow(/deprecatedAt .* is not a YYYY-MM-DD calendar date/);
  expect(() =>
    oc.meta(publicApiDeprecation({ deprecatedAt: '2027-03-01', sunset: '2027-02-01' })),
  ).toThrow(/sunset date earlier than its deprecatedAt date/);
});

test('only a GET read can be exempt from authentication', () => {
  const route = {
    path: '/v1/things/{thingId}/preview',
    operationId: 'brains_things_preview',
    summary: 'Preview a thing',
    description: 'Previews a thing.',
  } as const;
  const permission = { exempt: 'The ID in the link is the secret.' };
  expect(() =>
    procedure(
      { ...route, method: 'GET' },
      { credentials: 'none', permission, stability: 'beta', effect: 'read' },
    ),
  ).not.toThrow();
  expect(() =>
    procedure(
      { ...route, method: 'POST' },
      { credentials: 'none', permission, stability: 'beta', effect: 'read' },
    ),
  ).toThrow(/exempt from authentication but is not a GET read/);
  expect(() =>
    procedure(
      { ...route, method: 'GET' },
      { credentials: 'none', permission, stability: 'beta', effect: 'action' },
    ),
  ).toThrow(/exempt from authentication but is not a GET read/);
});

test('a procedure declares a local host permission exactly when it serves a /v1/local path', () => {
  const meta = { stability: 'beta', effect: 'read' } as const;
  const localOnly = {
    requires: { kind: 'local-server', admission: 'ingress' },
    text: 'Local admission.',
  } as const;
  const endpointOnly = {
    requires: { kind: 'local-endpoint', states: [] },
    text: 'Endpoint.',
  } as const;
  const account = { requires: { kind: 'authenticated-account' }, text: 'An account.' } as const;
  const route = {
    method: 'GET',
    operationId: 'readThing',
    summary: 'Read a thing',
    description: 'Returns a thing.',
    tags: ['Things'],
  } as const;
  const disagreement =
    /must declare the local-server or local-endpoint permission exactly when its path is under \/v1\/local\//;
  expect(() =>
    procedure({ ...route, path: '/v1/local/thing' }, { ...meta, permission: localOnly }),
  ).not.toThrow();
  expect(() =>
    procedure({ ...route, path: '/v1/local/thing' }, { ...meta, permission: endpointOnly }),
  ).not.toThrow();
  expect(() =>
    procedure({ ...route, path: '/v1/local/thing' }, { ...meta, permission: account }),
  ).toThrow(disagreement);
  expect(() =>
    procedure({ ...route, path: '/v1/thing' }, { ...meta, permission: localOnly }),
  ).toThrow(disagreement);
  expect(() =>
    procedure({ ...route, path: '/v1/thing' }, { ...meta, permission: endpointOnly }),
  ).toThrow(disagreement);
});

test('only a public contract operation can be left out of its OpenAPI document', () => {
  const route = {
    method: 'GET',
    operationId: 'readThing',
    summary: 'Read a thing',
    description: 'Returns a thing.',
  } as const;
  const meta = { stability: 'alpha', effect: 'read', unlisted: true } as const;
  expect(() =>
    procedure(
      { ...route, path: '/v1/local/thing', tags: ['Things'] },
      {
        ...meta,
        permission: {
          requires: { kind: 'local-server', admission: 'ingress' },
          text: 'Local admission.',
        },
      },
    ),
  ).toThrow(/only a public contract operation can be unlisted/);
  expect(() =>
    procedure(
      { ...route, operationId: 'me_things_get', path: '/v1/me/things' },
      {
        ...meta,
        credentials: 'api-client',
        permission: { requires: { kind: 'authenticated-account' }, text: 'An account.' },
      },
    ),
  ).not.toThrow();
});

test('a local-server procedure lists no credential and no 401, and keeps its 403', async () => {
  const readThing = procedure(
    {
      method: 'GET',
      path: '/v1/local/thing',
      operationId: 'readLocalThing',
      summary: 'Read a local thing',
      description: 'Returns a local thing.',
      tags: ['Things'],
    },
    {
      permission: { requires: { kind: 'local-server', admission: 'loopback' }, text: 'Loopback.' },
      stability: 'beta',
      effect: 'read',
    },
  ).output(z.object({ value: z.string() }));
  const document = await new OpenAPIGenerator({
    converters: [new ZodToJsonSchemaConverter()],
  }).generate({ readThing }, { version: '3.1.1' });
  const operation = document.paths?.['/v1/local/thing']?.get;
  expect(operation?.security).toEqual([]);
  expect(Object.keys(operation?.responses ?? {})).not.toContain('401');
  expect(Object.keys(operation?.responses ?? {})).toContain('403');
});

test('a procedure publishes the security its credential policy names', async () => {
  const route = {
    method: 'POST',
    summary: 'Open a thing',
    description: 'Opens a thing.',
  } as const;
  const meta = {
    permission: { requires: { kind: 'authenticated-account' }, text: 'An account.' },
    stability: 'beta',
    effect: 'action',
  } as const;
  const openInBrowser = procedure(
    { ...route, path: '/v1/browser-things', operationId: 'brains_browserThings_open' },
    { ...meta, credentials: 'browser-session' },
  ).output(z.object({ url: z.string() }));
  const openInApps = procedure(
    { ...route, path: '/v1/app-things', operationId: 'brains_appThings_open' },
    { ...meta, credentials: 'first-party-app' },
  ).output(z.object({ url: z.string() }));
  const openAnywhere = procedure(
    { ...route, path: '/v1/things', operationId: 'brains_things_open' },
    { ...meta, credentials: 'api-client' },
  ).output(z.object({ url: z.string() }));
  const document = await new OpenAPIGenerator({
    converters: [new ZodToJsonSchemaConverter()],
  }).generate({ openInBrowser, openInApps, openAnywhere }, { version: '3.2.0' });
  expect(document.paths?.['/v1/browser-things']?.post?.security).toEqual([
    { OkBrowserSession: [] },
  ]);
  expect(document.paths?.['/v1/app-things']?.post?.security).toEqual([{ OkFirstPartyOAuth: [] }]);
  expect(document.paths?.['/v1/things']?.post?.security).toEqual([{ OkOAuth: [] }]);
  expect(document.paths?.['/v1/things']?.post?.['x-openknowledge']).not.toHaveProperty(
    'credentials',
  );
});

test('a public procedure must declare its credential policy, none exactly when it is exempt, and a local one none at all', () => {
  const route = {
    method: 'GET',
    path: '/v1/things',
    operationId: 'brains_things_list',
    summary: 'List things',
    description: 'Lists the things.',
  } as const;
  const account = { requires: { kind: 'authenticated-account' }, text: 'An account.' } as const;
  const exempt = { exempt: 'The ID in the link is the secret.' } as const;
  const loopback = {
    requires: { kind: 'local-server', admission: 'loopback' },
    text: 'Loopback.',
  } as const;
  const meta = { stability: 'beta', effect: 'read' } as const;
  const undeclared = { ...meta, permission: account } as Parameters<typeof procedure>[1];
  expect(() => procedure(route, undeclared)).toThrow(/must declare `credentials`/);
  const exemptSignedIn = { ...meta, permission: exempt, credentials: 'api-client' } as Parameters<
    typeof procedure
  >[1];
  expect(() => procedure(route, exemptSignedIn)).toThrow(/`credentials: 'none'` exactly when/);
  const signedInNone = { ...meta, permission: account, credentials: 'none' } as Parameters<
    typeof procedure
  >[1];
  expect(() => procedure(route, signedInNone)).toThrow(/`credentials: 'none'` exactly when/);
  const localDeclared = { ...meta, permission: loopback, credentials: 'api-client' } as Parameters<
    typeof procedure
  >[1];
  expect(() =>
    procedure({ ...route, path: '/v1/local/things', tags: ['Things'] }, localDeclared),
  ).toThrow(/takes no Cloud credential policy/);
  expect(() =>
    procedure(route, { ...meta, permission: account, credentials: 'api-client' }),
  ).not.toThrow();
});

test('a local endpoint operation documents each state it declares with its answer, and its document is not generated when its errors leave one out', async () => {
  const route = {
    method: 'GET',
    path: '/v1/local/thing',
    operationId: 'readEndpointThing',
    summary: 'Read a thing the endpoint serves',
    description: 'Returns a thing.',
    tags: ['Things'],
  } as const;
  const meta = {
    permission: {
      requires: { kind: 'local-endpoint', states: ['outcome_unknown'] },
      text: 'Endpoint.',
    },
    stability: 'alpha',
    effect: 'read',
  } as const;
  const generator = new OpenAPIGenerator({ converters: [new ZodToJsonSchemaConverter()] });
  const output = z.object({ value: z.string() });

  await expect(
    generator.generate({ thing: procedure(route, meta).output(output) }, { version: '3.1.1' }),
  ).rejects.toThrow(
    'readEndpointThing declares the local endpoint state outcome_unknown but its errors define no GATEWAY_TIMEOUT answer',
  );
  const document = await generator.generate(
    { thing: procedure(route, meta).errors({ GATEWAY_TIMEOUT: {} }).output(output) },
    { version: '3.1.1' },
  );
  expect(document.paths?.['/v1/local/thing']?.get?.responses?.['504']).toMatchObject({
    headers: {
      'openknowledge-local-state': { schema: { type: 'string', const: 'outcome_unknown' } },
    },
  });
});

test('a local endpoint documents its own errors and the shared admission and shutdown responses', async () => {
  const thing = procedure(
    {
      method: 'PATCH',
      path: '/v1/local/thing',
      operationId: 'changeEndpointThing',
      summary: 'Change a thing the endpoint serves',
      description: 'Changes a thing.',
      tags: ['Things'],
    },
    {
      permission: { requires: { kind: 'local-endpoint', states: [] }, text: 'Endpoint.' },
      stability: 'alpha',
      effect: 'update',
    },
  )
    .errors({ CONFLICT: { data: z.object({ reason: z.string() }) } })
    .input(z.object({ value: z.string() }))
    .output(z.object({ value: z.string() }));
  const document = await new OpenAPIGenerator({
    converters: [new ZodToJsonSchemaConverter()],
  }).generate({ thing }, { version: '3.1.1' });
  const responses = document.paths?.['/v1/local/thing']?.patch?.responses;
  expect(Object.keys(responses ?? {}).sort()).toEqual(['200', '400', '403', '409', '421', '503']);
  expect(responses?.['503']).not.toHaveProperty('content');
  expect(responses?.['503']).not.toHaveProperty('headers');
});

test('an operation states what it does before its required permissions', async () => {
  const route = {
    method: 'GET',
    path: '/v1/things/{thingId}',
    operationId: 'brains_things_get',
    summary: 'Read a thing',
  } as const;
  const meta = {
    credentials: 'api-client',
    permission: { requires: { kind: 'authenticated-account' }, text: 'An account.' },
    stability: 'beta',
    effect: 'read',
  } as const;
  for (const description of ['', ' \n '])
    expect(() => procedure({ ...route, description }, meta)).toThrow(
      /brains_things_get needs a description saying what the operation does/,
    );
  const getThing = procedure({ ...route, description: 'Returns one thing.' }, meta)
    .input(z.object({ thingId: z.string() }))
    .output(z.object({ value: z.string() }));
  const document = await new OpenAPIGenerator({
    converters: [new ZodToJsonSchemaConverter()],
  }).generate({ getThing }, { version: '3.1.1' });
  expect(document.paths?.['/v1/things/{thingId}']?.get?.description).toBe(
    'Returns one thing.\n\n### Required permissions\n\nAn account.',
  );
});

test('an operation summary names the action in at most 80 characters', () => {
  const route = {
    method: 'GET',
    path: '/v1/things/{thingId}',
    operationId: 'brains_things_get',
    description: 'Returns one thing.',
  } as const;
  const meta = {
    credentials: 'api-client',
    permission: { requires: { kind: 'authenticated-account' }, text: 'An account.' },
    stability: 'beta',
    effect: 'read',
  } as const;
  expect(() => procedure({ ...route, summary: 'x'.repeat(80) }, meta)).not.toThrow();
  expect(() => procedure({ ...route, summary: 'x'.repeat(81) }, meta)).toThrow(
    /brains_things_get has a summary of 81 characters/,
  );
  const localRoute = {
    ...route,
    path: '/v1/local/things/{thingId}',
    operationId: 'local_things_get',
    tags: ['Things'],
  } as const;
  const { credentials: _cloudOnly, ...localBase } = meta;
  const localMeta = {
    ...localBase,
    permission: { requires: { kind: 'local-server', admission: 'loopback' }, text: 'Loopback.' },
  } as const;
  expect(() => procedure({ ...localRoute, summary: 'x'.repeat(80) }, localMeta)).not.toThrow();
  expect(() => procedure({ ...localRoute, summary: 'x'.repeat(81) }, localMeta)).toThrow(
    /local_things_get has a summary of 81 characters/,
  );
});

test('a /v1 operation is tagged with its tool alone, and only a /v1/local operation names its own tags', async () => {
  const meta = {
    credentials: 'api-client',
    permission: { requires: { kind: 'authenticated-account' }, text: 'An account.' },
    stability: 'beta',
    effect: 'read',
  } as const;
  const route = {
    method: 'GET',
    path: '/v1/brains/comments/things',
    operationId: 'brains_comments_things_list',
    summary: 'List comment things',
    description: 'Lists the comment things.',
  } as const;
  const localRoute = {
    ...route,
    path: '/v1/local/things',
    operationId: 'local_things_list',
  } as const;
  const { credentials: _cloudOnly, ...localBase } = meta;
  const localMeta = {
    ...localBase,
    permission: { requires: { kind: 'local-server', admission: 'loopback' }, text: 'Loopback.' },
  } as const;
  const document = await new OpenAPIGenerator({
    converters: [new ZodToJsonSchemaConverter()],
  }).generate(
    {
      thing: procedure(route, meta).input(z.object({})),
      localThing: procedure({ ...localRoute, tags: ['Things'] }, localMeta).input(z.object({})),
    },
    { version: '3.1.1' },
  );
  expect(document.paths?.['/v1/brains/comments/things']?.get?.tags).toEqual(['comments']);
  expect(document.paths?.['/v1/local/things']?.get?.tags).toEqual(['Things']);
  expect(() => procedure({ ...route, operationId: 'things_list' }, meta)).toThrow(
    /things_list falls under no prefix in TOOL_CATALOG/,
  );
  // @ts-expect-error: a /v1 operation outside /v1/local takes its tag from its tool
  expect(() => procedure({ ...route, tags: ['Things'] }, meta)).toThrow(
    /must name its tags exactly when its path is under \/v1\/local\//,
  );
  expect(() => procedure(localRoute, localMeta)).toThrow(
    /must name its tags exactly when its path is under \/v1\/local\//,
  );
});
