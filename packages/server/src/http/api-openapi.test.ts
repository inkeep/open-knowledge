import type { OpenAPIV3_1 } from '@orpc/openapi';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import type { RouteConfig } from '../api-contract.ts';
import { documentSchemaCompiler, expectValidOpenApi31Document } from './api-openapi.test-helper.ts';
import { createApiOpenApiDocument } from './api-openapi.ts';
import { apiValidationResponses } from './fetch-request.ts';
import { API_PROBLEMS, apiProblemRef, problemResponse } from './fetch-response.ts';
import {
  createPipelineFixture,
  pipelineFixtureOperation,
} from './validated-operation.test-helper.ts';

type Document = OpenAPIV3_1.OpenAPIObject;
type Method = 'get' | 'post' | 'put' | 'delete' | 'head';

const ok = (schema: z.ZodType) => ({
  description: 'The fixture result.',
  content: { 'application/json': { schema } },
});

function echo(path: string, schema: z.ZodType, extra: Partial<RouteConfig> = {}): RouteConfig {
  return {
    method: 'post',
    path,
    request: { body: { required: true, content: { 'application/json': { schema } } } },
    responses: { 200: ok(schema) },
    ...extra,
  };
}

function documentOf(...operations: RouteConfig[]): Document {
  return createApiOpenApiDocument(operations, 'Generator fixture');
}

function operationOf(document: Document, path: string, method: Method = 'post') {
  const item = document.paths?.[path as `/${string}`];
  const operation = item?.[method];
  if (operation === undefined) throw new Error(`${method.toUpperCase()} ${path} is not documented`);
  return operation;
}

function responseOf(document: Document, path: string, status = '200', method: Method = 'post') {
  const response = operationOf(document, path, method).responses?.[status as '200'];
  if (response === undefined || '$ref' in response)
    throw new Error(`${status} of ${path} is not an inline response`);
  return response;
}

function responseSchema(
  document: Document,
  path: string,
  status = '200',
  type = 'application/json',
): unknown {
  return responseOf(document, path, status).content?.[type]?.schema;
}

function requestSchema(document: Document, path: string, type = 'application/json'): unknown {
  const body = operationOf(document, path).requestBody;
  if (body === undefined || '$ref' in body) throw new Error(`${path} has no inline request body`);
  return body.content[type]?.schema;
}

function bothDirections(document: Document, path: string) {
  const compile = documentSchemaCompiler(document);
  return [
    ['request', compile(requestSchema(document, path))],
    ['response', compile(responseSchema(document, path))],
  ] as const;
}

describe('value sets', () => {
  test('a multi-value literal documents every value it accepts', () => {
    const Mode = z.object({ mode: z.literal(['draft', 'published']) });
    const document = documentOf(echo('/modes', Mode));
    for (const [direction, validate] of bothDirections(document, '/modes')) {
      expect(validate({ mode: 'draft' }), direction).toBe(true);
      expect(validate({ mode: 'published' }), direction).toBe(true);
      expect(validate({ mode: 'archived' }), direction).toBe(false);
    }
  });

  test('an enum documents every member and nothing else', () => {
    const Outcome = z.object({ outcome: z.enum(['sender_refused', 'permanent']) });
    const document = documentOf(echo('/outcomes', Outcome));
    for (const [direction, validate] of bothDirections(document, '/outcomes')) {
      expect(validate({ outcome: 'sender_refused' }), direction).toBe(true);
      expect(validate({ outcome: 'permanent' }), direction).toBe(true);
      expect(validate({ outcome: 'sent' }), direction).toBe(false);
    }
  });

  test('a single literal is a JSON Schema const', () => {
    const Sent = z.object({ outcome: z.literal('sent') });
    const document = documentOf(echo('/sent', Sent));
    expect(responseSchema(document, '/sent')).toMatchObject({
      properties: { outcome: { type: 'string', const: 'sent' } },
    });
    for (const [direction, validate] of bothDirections(document, '/sent')) {
      expect(validate({ outcome: 'sent' }), direction).toBe(true);
      expect(validate({ outcome: 'skipped' }), direction).toBe(false);
    }
  });

  test('a union of literals keeps the title and description of each member', () => {
    const Level = z.union([
      z.literal('low').meta({ title: 'Low', description: 'Below the warning limit.' }),
      z.literal('high').meta({ title: 'High' }),
    ]);
    const document = documentOf(echo('/levels', z.object({ level: Level })));
    expect(responseSchema(document, '/levels')).toMatchObject({
      properties: {
        level: {
          anyOf: [
            { const: 'low', title: 'Low', description: 'Below the warning limit.' },
            { const: 'high', title: 'High' },
          ],
        },
      },
    });
    for (const [direction, validate] of bothDirections(document, '/levels')) {
      expect(validate({ level: 'high' }), direction).toBe(true);
      expect(validate({ level: 'medium' }), direction).toBe(false);
    }
  });

  test('a discriminated union accepts each branch only with the fields that branch requires', () => {
    const Handled = z.discriminatedUnion('outcome', [
      z.object({ outcome: z.literal('sent') }),
      z.object({ outcome: z.literal('skipped'), reason: z.string() }),
      z.object({ outcome: z.enum(['sender_refused', 'permanent']), error: z.string() }),
    ]);
    const document = documentOf(echo('/handled', Handled));
    const cases = [
      [{ outcome: 'sent' }, true],
      [{ outcome: 'skipped', reason: 'read' }, true],
      [{ outcome: 'permanent', error: 'bounced' }, true],
      [{ outcome: 'permanent' }, false],
      [{ outcome: 'skipped' }, false],
      [{ outcome: 'expired' }, false],
    ] as const;
    for (const [direction, validate] of bothDirections(document, '/handled'))
      for (const [value, expected] of cases) {
        expect(Handled.safeParse(value).success).toBe(expected);
        expect(validate(value), `${direction} ${JSON.stringify(value)}`).toBe(expected);
      }
  });
});

describe('optional, nullable and defaulted fields', () => {
  test('optional and nullable fields accept exactly what Zod accepts', () => {
    const Fields = z.object({
      name: z.string(),
      note: z.string().optional(),
      previous: z.string().nullable(),
    });
    const document = documentOf(echo('/fields', Fields));
    const cases = [
      [{ name: 'a', previous: null }, true],
      [{ name: 'a', previous: 'b', note: 'c' }, true],
      [{ name: 'a' }, false],
      [{ name: 'a', previous: null, note: null }, false],
      [{ name: null, previous: null }, false],
    ] as const;
    for (const [direction, validate] of bothDirections(document, '/fields'))
      for (const [value, expected] of cases) {
        expect(Fields.safeParse(value).success).toBe(expected);
        expect(validate(value), `${direction} ${JSON.stringify(value)}`).toBe(expected);
      }
  });

  test('a defaulted field may be omitted from a request and is present in every response', () => {
    const Page = z.object({ limit: z.number().int().default(50) });
    const document = documentOf(echo('/pages', Page));
    const [[, request], [, response]] = bothDirections(document, '/pages');
    expect(request({})).toBe(true);
    expect(response({})).toBe(false);
    expect(response({ limit: 50 })).toBe(true);
  });

  test('a named schema shared by nullable and plain fields keeps each use correct, in either order', () => {
    const Status = z.enum(['active', 'archived']).meta({ id: 'SharedStatus' });
    const plainFirst = echo(
      '/plain-first',
      z.object({ current: Status, previous: Status.nullable() }),
    );
    const nullableFirst = echo(
      '/nullable-first',
      z.object({ previous: Status.nullable(), current: Status }),
    );
    for (const operations of [
      [plainFirst, nullableFirst],
      [nullableFirst, plainFirst],
    ]) {
      const document = documentOf(...operations);
      const order = operations.map(({ path }) => path).join(' then ');
      for (const { path } of operations)
        for (const [direction, validate] of bothDirections(document, path)) {
          const where = `${order}: ${direction} of ${path}`;
          expect(validate({ current: 'active', previous: null }), where).toBe(true);
          expect(validate({ current: 'active', previous: 'archived' }), where).toBe(true);
          expect(validate({ current: null, previous: 'active' }), where).toBe(false);
        }
      const component = documentSchemaCompiler(document)({
        $ref: '#/components/schemas/SharedStatus',
      });
      expect(component('active'), order).toBe(true);
      expect(component(null), order).toBe(false);
    }
  });
});

describe('custom metadata', () => {
  test('custom keys reach named and inline schemas unchanged', () => {
    const Tier = z
      .enum(['free', 'team'])
      .meta({ id: 'ExtensibleTier', 'x-extensible-enum': true, examples: ['team'] });
    const Door = z
      .enum(['open', 'closed'])
      .meta({ 'x-openknowledge-closed-enum': true, description: 'Door state.' });
    const document = documentOf(echo('/doors', z.object({ tier: Tier, door: Door })));
    expect(document.components?.schemas?.ExtensibleTier).toMatchObject({
      enum: ['free', 'team'],
      'x-extensible-enum': true,
      examples: ['team'],
    });
    expect(responseSchema(document, '/doors')).toMatchObject({
      properties: {
        tier: { $ref: '#/components/schemas/ExtensibleTier' },
        door: { 'x-openknowledge-closed-enum': true, description: 'Door state.' },
      },
    });
  });

  test('literal metadata shaped like a reference is published unchanged', () => {
    const Gadget = z.strictObject({ name: z.string() }).meta({ id: 'LiteralGadget' });
    const Holder = z.strictObject({ gadget: Gadget, examples: Gadget }).meta({
      examples: [{ $ref: '#/$defs/LiteralGadget' }],
      'x-source': { $ref: 'https://example.invalid/gadget.json' },
    });
    const document = documentOf(echo('/holders', Holder));
    expect(responseSchema(document, '/holders')).toMatchObject({
      examples: [{ $ref: '#/$defs/LiteralGadget' }],
      'x-source': { $ref: 'https://example.invalid/gadget.json' },
      properties: {
        gadget: { $ref: '#/components/schemas/LiteralGadget' },
        examples: { $ref: '#/components/schemas/LiteralGadget' },
      },
    });
    expectValidOpenApi31Document(document);
  });
});

describe('named components', () => {
  test('a schema with an id becomes one component that every use references', () => {
    const Widget = z.strictObject({ name: z.string() }).meta({ id: 'Widget' });
    const Shelf = z.strictObject({ widgets: z.array(Widget) }).meta({ id: 'Shelf' });
    const document = documentOf(
      echo('/widgets', Widget),
      echo('/shelves', Shelf),
      echo('/both', z.strictObject({ widget: Widget, shelf: Shelf })),
    );
    expect(requestSchema(document, '/widgets')).toEqual({ $ref: '#/components/schemas/Widget' });
    expect(responseSchema(document, '/shelves')).toEqual({ $ref: '#/components/schemas/Shelf' });
    expect(document.components?.schemas?.Shelf).toMatchObject({
      properties: { widgets: { items: { $ref: '#/components/schemas/Widget' } } },
    });
    expect(Object.keys(document.components?.schemas ?? {})).toEqual(
      expect.arrayContaining(['Widget', 'Shelf']),
    );
    expect(JSON.stringify(document)).not.toMatch(/\$defs|#\/\$defs/);
    const [, [, response]] = bothDirections(document, '/both');
    expect(response({ widget: { name: 'w' }, shelf: { widgets: [{ name: 'x' }] } })).toBe(true);
    expect(response({ widget: { name: 'w' }, shelf: { widgets: [{ title: 'x' }] } })).toBe(false);
    expectValidOpenApi31Document(document);
  });

  test('a named schema whose request and response forms differ gets one component per direction', () => {
    const Profile = z
      .object({ name: z.string(), plan: z.string().default('free') })
      .meta({ id: 'Profile' });
    const document = documentOf(echo('/profiles', Profile));
    expect(requestSchema(document, '/profiles')).toEqual({
      $ref: '#/components/schemas/Profile',
    });
    expect(responseSchema(document, '/profiles')).toEqual({
      $ref: '#/components/schemas/ProfileOutput',
    });
    const [[, request], [, response]] = bothDirections(document, '/profiles');
    expect(request({ name: 'a' })).toBe(true);
    expect(response({ name: 'a' })).toBe(false);
    expect(response({ name: 'a', plan: 'free' })).toBe(true);
  });

  test('a named schema containing a direction-dependent schema takes the same direction', () => {
    const Limits = z.object({ pages: z.number().default(10) }).meta({ id: 'Limits' });
    const Plan = z.strictObject({ limits: Limits }).meta({ id: 'Plan' });
    const document = documentOf(echo('/plans', Plan));
    expect(document.components?.schemas?.Plan).toMatchObject({
      properties: { limits: { $ref: '#/components/schemas/Limits' } },
    });
    expect(document.components?.schemas?.PlanOutput).toMatchObject({
      properties: { limits: { $ref: '#/components/schemas/LimitsOutput' } },
    });
    const [[, request], [, response]] = bothDirections(document, '/plans');
    expect(request({ limits: {} })).toBe(true);
    expect(response({ limits: {} })).toBe(false);
  });

  test('a named schema that reads the same in both directions keeps one component', () => {
    const Label = z.strictObject({ text: z.string() }).meta({ id: 'Label' });
    const document = documentOf(echo('/labels', Label));
    expect(requestSchema(document, '/labels')).toEqual({ $ref: '#/components/schemas/Label' });
    expect(responseSchema(document, '/labels')).toEqual({ $ref: '#/components/schemas/Label' });
  });

  test('two different schemas cannot share one id', () => {
    const first = z.object({ a: z.string() }).meta({ id: 'Clash' });
    const second = z.object({ b: z.number() }).meta({ id: 'Clash' });
    expect(() => documentOf(echo('/first', first), echo('/second', second))).toThrow(/Clash/);
  });

  test('a request schema and a different response schema cannot share one id', () => {
    const requested = z.string().meta({ id: 'Crossed' });
    const returned = z.number().meta({ id: 'Crossed' });
    expect(() =>
      documentOf({
        method: 'post',
        path: '/crossed',
        request: { body: { content: { 'application/json': { schema: requested } } } },
        responses: { 200: ok(returned) },
      }),
    ).toThrow(
      'paths > /crossed > post > responses > 200 > content > application/json > schema: two different schemas use the id "Crossed"; the other is in paths > /crossed > post > content > application/json > schema.',
    );
  });

  test('a route schema cannot take the id of the built-in ProblemDetails component', () => {
    const impostor = z.object({ message: z.string() }).meta({ id: 'ProblemDetails' });
    expect(() => documentOf(echo('/impostor', impostor))).toThrow(
      'Component "ProblemDetails" is already registered as a component in the registry',
    );
  });

  test('an id that is not a valid OpenAPI component name is refused', () => {
    const spaced = z.string().meta({ id: 'Spaced Name' });
    expect(() => documentOf(echo('/spaced', spaced))).toThrow(
      'Schema id "Spaced Name" is not a valid OpenAPI component name.',
    );
  });

  test('a recursive named schema references its own component', () => {
    type Folder = { name: string; children: Folder[] };
    const FolderSchema: z.ZodType<Folder> = z
      .lazy(() => z.strictObject({ name: z.string(), children: z.array(FolderSchema) }))
      .meta({ id: 'Folder' });
    const document = documentOf(echo('/folders', z.strictObject({ root: FolderSchema })));
    expect(document.components?.schemas?.Folder).toMatchObject({
      properties: { children: { items: { $ref: '#/components/schemas/Folder' } } },
    });
    const [, [, response]] = bothDirections(document, '/folders');
    const leaf = { name: 'leaf', children: [] };
    expect(response({ root: { name: 'root', children: [leaf] } })).toBe(true);
    expect(response({ root: { name: 'root', children: [{ name: 'bad' }] } })).toBe(false);
  });

  test('a recursive schema without an id is documented instead of refused', () => {
    type Folder = { name: string; children: Folder[] };
    const FolderSchema: z.ZodType<Folder> = z.lazy(() =>
      z.strictObject({ name: z.string(), children: z.array(FolderSchema) }),
    );
    const document = documentOf(echo('/folders', z.strictObject({ root: FolderSchema })));
    const leaf = { name: 'leaf', children: [] };
    for (const [direction, validate] of bothDirections(document, '/folders')) {
      expect(validate({ root: { name: 'root', children: [leaf] } }), direction).toBe(true);
      expect(validate({ root: { name: 'root', children: [{ name: 'bad' }] } }), direction).toBe(
        false,
      );
    }
    expectValidOpenApi31Document(document);
  });

  test('an id is refused when the response form of another id would take its name', () => {
    const Foo = z.object({ count: z.number().default(1) }).meta({ id: 'Foo' });
    const FooOutput = z.object({ label: z.string() }).meta({ id: 'FooOutput' });
    expect(() =>
      documentOf(echo('/foo', Foo), {
        method: 'get',
        path: '/foo-output',
        responses: { 200: ok(FooOutput) },
      }),
    ).toThrow('Schema id "FooOutput" is taken by the response form of the id "Foo".');
  });
});

describe('parameters', () => {
  const listing = {
    method: 'get',
    path: '/projects/{projectId}/items',
    request: {
      params: z.object({ projectId: z.string().min(1) }),
      query: z.object({
        limit: z.coerce.number().int().positive().default(20).describe('Page size.'),
        cursor: z.string().optional(),
        state: z.enum(['open', 'closed']),
      }),
      headers: z.object({ 'x-client': z.literal('fixture'), 'x-trace': z.string().optional() }),
    },
    responses: { 200: ok(z.object({})) },
  } as const satisfies RouteConfig;

  test('path, query and header fields become parameters with their location and requiredness', () => {
    const operation = operationOf(documentOf(listing), '/projects/{projectId}/items', 'get');
    expect(
      operation.parameters?.map((parameter) =>
        'in' in parameter
          ? [parameter.name, parameter.in, parameter.required === true, parameter.description]
          : parameter,
      ),
    ).toEqual([
      ['projectId', 'path', true, undefined],
      ['limit', 'query', false, 'Page size.'],
      ['cursor', 'query', false, undefined],
      ['state', 'query', true, undefined],
      ['x-client', 'header', true, undefined],
      ['x-trace', 'header', false, undefined],
    ]);
  });

  test('a parameter schema describes the values the request schema accepts', () => {
    const document = documentOf(listing);
    const compile = documentSchemaCompiler(document);
    const parameter = (name: string) => {
      const found = operationOf(document, '/projects/{projectId}/items', 'get').parameters?.find(
        (candidate) => 'name' in candidate && candidate.name === name,
      );
      if (found === undefined || !('schema' in found)) throw new Error(`${name} is missing`);
      return compile(found.schema);
    };
    expect(parameter('limit')(20)).toBe(true);
    expect(parameter('limit')(0)).toBe(false);
    expect(parameter('state')('open')).toBe(true);
    expect(parameter('state')('merged')).toBe(false);
    expect(parameter('x-client')('fixture')).toBe(true);
    expect(parameter('x-client')('other')).toBe(false);
  });

  test('a path template parameter must be declared as a path field', () => {
    expect(() =>
      documentOf({ ...listing, request: { ...listing.request, params: z.object({}) } }),
    ).toThrow(/projectId/);
  });

  test('a declared path field must appear in the path template', () => {
    expect(() =>
      documentOf({
        ...listing,
        request: {
          ...listing.request,
          params: z.object({ projectId: z.string(), itemId: z.string() }),
        },
      }),
    ).toThrow(/itemId/);
  });

  test('a path field cannot be optional', () => {
    expect(() =>
      documentOf({
        ...listing,
        request: { ...listing.request, params: z.object({ projectId: z.string().optional() }) },
      }),
    ).toThrow(/projectId/);
  });

  test('a named parameter group is documented field by field', () => {
    const query = z.object({ cursor: z.string().optional() }).meta({ id: 'NamedListingQuery' });
    const document = documentOf({ ...listing, request: { ...listing.request, query } });
    expect(operationOf(document, '/projects/{projectId}/items', 'get').parameters).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'cursor', in: 'query' })]),
    );
    expect(document.components?.schemas).not.toHaveProperty('NamedListingQuery');
  });
});

describe('request bodies', () => {
  test('a request body keeps its media type, requiredness and description and reads as input', () => {
    const document = documentOf({
      method: 'put',
      path: '/notes',
      request: {
        body: {
          description: 'The note to store.',
          required: true,
          content: { 'application/json': { schema: z.object({ text: z.string() }) } },
        },
      },
      responses: { 204: { description: 'Stored.' } },
    });
    const body = operationOf(document, '/notes', 'put').requestBody;
    expect(body).toMatchObject({ description: 'The note to store.', required: true });
    const validate = documentSchemaCompiler(document)(
      body !== undefined && 'content' in body
        ? body.content['application/json']?.schema
        : undefined,
    );
    expect(validate({ text: 'a', ignored: true })).toBe(true);
    expect(validate({})).toBe(false);
  });

  test('a request body without required may be omitted', () => {
    const document = documentOf({
      method: 'post',
      path: '/optional',
      request: { body: { content: { 'application/json': { schema: z.object({}) } } } },
      responses: { 200: ok(z.object({})) },
    });
    expect(operationOf(document, '/optional').requestBody).not.toHaveProperty('required', true);
  });
});

describe('responses', () => {
  test('each status keeps its own media types and schemas', () => {
    const document = documentOf({
      method: 'get',
      path: '/files/{id}',
      request: { params: z.object({ id: z.string() }) },
      responses: {
        200: ok(z.object({ id: z.string() })),
        202: { description: 'Still being prepared.' },
        404: {
          description: 'JSON for an absent file; text when the route is unavailable.',
          content: {
            'application/json': { schema: z.strictObject({ code: z.literal('FILE_NOT_FOUND') }) },
            'text/plain': { schema: z.string() },
          },
        },
      },
    });
    const responses = operationOf(document, '/files/{id}', 'get').responses ?? {};
    expect(Object.keys(responses)).toEqual(['200', '202', '404']);
    expect(responses['202']).toEqual({ description: 'Still being prepared.' });
    const compile = documentSchemaCompiler(document);
    const absent = responses['404'];
    if (absent === undefined || '$ref' in absent) throw new Error('404 is not inline');
    const json = compile(absent.content?.['application/json']?.schema);
    const text = compile(absent.content?.['text/plain']?.schema);
    expect(json({ code: 'FILE_NOT_FOUND' })).toBe(true);
    expect(json({ code: 'FILE_NOT_FOUND', path: 'a' })).toBe(false);
    expect(text('Not found')).toBe(true);
    expect(text({ code: 'FILE_NOT_FOUND' })).toBe(false);
  });

  test('response headers are documented as declared', () => {
    const headers: Record<string, OpenAPIV3_1.HeaderObject> = {
      'x-ok-authorization': {
        description: 'Project-role authorization is required.',
        schema: { type: 'string', enum: ['roles-v1'] },
      },
      'Retry-After': {
        schema: { type: 'integer' },
        examples: { literal: { value: { $ref: '#/components/schemas/NotAComponent' } } },
      },
    };
    const document = documentOf({
      method: 'post',
      path: '/access',
      responses: { 200: { ...ok(z.object({ allowed: z.boolean() })), headers } },
    });
    expect(responseOf(document, '/access').headers).toEqual(headers);
  });

  test('a reference in a response header is resolved whatever the header is called', () => {
    expect(() =>
      documentOf({
        method: 'get',
        path: '/traced',
        responses: {
          200: {
            ...ok(z.object({})),
            headers: { 'x-request-id': { schema: { $ref: '#/components/schemas/Missing' } } },
          },
        },
      }),
    ).toThrow('Unresolved reference #/components/schemas/Missing.');
  });

  test('a content schema given as a reference is kept as that reference', () => {
    const document = documentOf({
      method: 'post',
      path: '/refused',
      responses: {
        200: ok(z.object({})),
        401: {
          description: 'The credential was absent.',
          content: {
            'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } },
          },
        },
      },
    });
    expect(responseSchema(document, '/refused', '401', 'application/problem+json')).toEqual({
      $ref: '#/components/schemas/ProblemDetails',
    });
    expect(document.components?.schemas).toHaveProperty('ProblemDetails');
  });

  test('shared problem responses are components that exist only when an operation references them', () => {
    const document = documentOf({
      method: 'head',
      path: '/config',
      request: { query: z.object({}) },
      responses: {
        200: { description: 'Configuration headers.' },
        ...apiValidationResponses({ query: z.object({}) }, true),
        405: apiProblemRef('MethodNotAllowed'),
      },
    });
    expect(operationOf(document, '/config', 'head').responses?.['400']).toEqual({
      $ref: '#/components/responses/InvalidRequestHeaders',
    });
    expect(Object.keys(document.components?.responses ?? {}).sort()).toEqual([
      'InternalServerErrorHeaders',
      'InvalidRequestHeaders',
      'MethodNotAllowed',
    ]);
    expect(document.components?.responses?.InvalidRequestHeaders).toEqual({
      description: API_PROBLEMS.InvalidRequest.title,
    });
    expect(document.components?.responses?.MethodNotAllowed).toEqual({
      description: API_PROBLEMS.MethodNotAllowed.title,
      content: {
        'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } },
      },
    });
  });

  test('a problem response uses its own description when it has one', () => {
    const document = documentOf({
      method: 'get',
      path: '/admitted',
      responses: { 200: ok(z.object({})), 403: apiProblemRef('Forbidden') },
    });
    expect(document.components?.responses?.Forbidden).toMatchObject({
      description: API_PROBLEMS.Forbidden.description,
    });
  });

  test('the ProblemDetails component accepts the problem bodies the server sends', async () => {
    const document = documentOf({
      method: 'get',
      path: '/problem',
      responses: { 200: ok(z.object({})), 400: apiProblemRef('InvalidRequest') },
    });
    const validate = documentSchemaCompiler(document)({
      $ref: '#/components/schemas/ProblemDetails',
    });
    const { status, type, title } = API_PROBLEMS.InvalidRequest;
    const body = await problemResponse(status, type, title, { detail: 'Bad field.' }).json();
    expect(validate(body)).toBe(true);
    expect(validate({ ...body, type: 'about:blank' })).toBe(false);
    expect(validate({ ...body, status: 200 })).toBe(false);
  });

  test('a reference to something the document does not define is refused', () => {
    expect(() =>
      documentOf({
        method: 'get',
        path: '/dangling',
        responses: { 200: ok(z.object({})), 401: { $ref: '#/components/responses/Missing' } },
      }),
    ).toThrow(/#\/components\/responses\/Missing/);
  });

  test('a response content schema referencing a component the document does not define is refused', () => {
    expect(() =>
      documentOf({
        method: 'get',
        path: '/dangling-schema',
        responses: {
          200: {
            description: 'The fixture result.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Missing' } } },
          },
        },
      }),
    ).toThrow('Unresolved reference #/components/schemas/Missing.');
  });

  test('a response schema the document cannot represent is refused with its operation named', () => {
    expect(() =>
      documentOf({
        method: 'post',
        path: '/lengths',
        responses: { 200: ok(z.string().transform((value) => value.length)) },
      }),
    ).toThrow(/\/lengths > post > responses > 200/);
  });
});

describe('security', () => {
  test('security schemes are components and each operation keeps its own requirements', () => {
    const schemes = {
      Bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      Session: { type: 'apiKey', in: 'cookie', name: 'session' },
    } as const;
    const document = createApiOpenApiDocument(
      [
        {
          method: 'get',
          path: '/secured',
          security: [{ Bearer: [] }, { Session: [] }],
          responses: { 200: ok(z.object({})) },
        },
        { method: 'get', path: '/open', responses: { 200: ok(z.object({})) } },
      ],
      'Secured fixture',
      schemes,
    );
    expect(document.components?.securitySchemes).toEqual(schemes);
    expect(operationOf(document, '/secured', 'get').security).toEqual([
      { Bearer: [] },
      { Session: [] },
    ]);
    expect(operationOf(document, '/open', 'get')).not.toHaveProperty('security');
  });
});

describe('operations', () => {
  test('operation metadata is copied as declared', () => {
    const document = documentOf({
      method: 'post',
      path: '/rename',
      operationId: 'renameThing',
      description: 'Renames a thing.',
      tags: ['Things'],
      deprecated: true,
      responses: { 200: ok(z.object({})) },
    });
    expect(operationOf(document, '/rename')).toMatchObject({
      operationId: 'renameThing',
      description: 'Renames a thing.',
      tags: ['Things'],
      deprecated: true,
    });
  });

  test('operation IDs are unique within a document', () => {
    expect(() =>
      documentOf(
        { method: 'get', path: '/a', operationId: 'read', responses: { 200: ok(z.object({})) } },
        { method: 'get', path: '/b', operationId: 'read', responses: { 200: ok(z.object({})) } },
      ),
    ).toThrow(/read/);
  });

  test('a method and path are declared once', () => {
    expect(() =>
      documentOf(
        { method: 'get', path: '/a', responses: { 200: ok(z.object({})) } },
        { method: 'get', path: '/a', responses: { 200: ok(z.string()) } },
      ),
    ).toThrow(/GET \/a/);
  });
});

describe('documents', () => {
  test('the document is OpenAPI 3.1.0 with the given title', () => {
    const document = createApiOpenApiDocument(
      [{ method: 'get', path: '/a', responses: { 200: ok(z.object({})) } }],
      'Titled fixture',
    );
    expect(document.openapi).toBe('3.1.0');
    expect(document.info).toEqual({ title: 'Titled fixture', version: '1.0.0' });
  });

  test('uses the same request models, success status and shared validation errors as the runtime', () => {
    const document = createApiOpenApiDocument([pipelineFixtureOperation], 'Pipeline fixture');
    const operation = document.paths?.['/items/{id}']?.post;
    expect(operation?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ in: 'path', name: 'id', required: true }),
        expect.objectContaining({ in: 'query', name: 'multiplier' }),
        expect.objectContaining({ in: 'header', name: 'x-client', required: true }),
      ]),
    );
    expect(operation?.requestBody).toMatchObject({
      required: true,
      content: { 'application/json': { schema: { $ref: '#/components/schemas/FixtureInput' } } },
    });
    expect(operation?.responses?.['201']).toMatchObject({
      content: { 'application/json': { schema: { $ref: '#/components/schemas/FixtureOutput' } } },
    });
    expect(Object.keys(operation?.responses ?? {})).toEqual([
      '201',
      '400',
      '408',
      '413',
      '415',
      '500',
    ]);
    expect(Object.keys(document.components?.responses ?? {})).toHaveLength(5);
    expectValidOpenApi31Document(document);
  });

  test('what the runtime pipeline sends and refuses agrees with its document', async () => {
    const document = createApiOpenApiDocument([pipelineFixtureOperation], 'Pipeline fixture');
    const compile = documentSchemaCompiler(document);
    const app = createPipelineFixture();
    const send = (body: unknown) =>
      app.request('/items/7?multiplier=3', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-client': 'pipeline-test' },
        body: JSON.stringify(body),
      });

    const created = await send({ name: 'n', count: 2 });
    expect(created.status).toBe(201);
    expect(compile(responseSchema(document, '/items/{id}', '201'))(await created.json())).toBe(
      true,
    );
    expect(compile(requestSchema(document, '/items/{id}'))({ name: 'n', count: 2 })).toBe(true);

    const refused = await send({ name: '', count: 0 });
    expect(refused.status).toBe(400);
    expect(compile(requestSchema(document, '/items/{id}'))({ name: '', count: 0 })).toBe(false);
    const declared = operationOf(document, '/items/{id}').responses?.['400'];
    const invalid =
      declared !== undefined && '$ref' in declared
        ? document.components?.responses?.[declared.$ref.replace('#/components/responses/', '')]
        : declared;
    const problem =
      invalid !== undefined && 'content' in invalid
        ? invalid.content?.['application/problem+json']?.schema
        : undefined;
    expect(problem).toBeDefined();
    expect(compile(problem)(await refused.json())).toBe(true);
  });
});
