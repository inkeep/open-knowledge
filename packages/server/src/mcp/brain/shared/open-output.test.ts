import { CLOSED_RESPONSE_ENUM, closedResponseEnum } from '@inkeep/openknowledge-core/public-api';
import type { JsonSchemaType } from '@modelcontextprotocol/sdk/validation';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { afterAll, describe, expect, test } from 'vitest';
import { z } from 'zod';
import { connectFetchMcpClient } from '../../client.test-helper.ts';
import { brainToolJsonSchemas, cloudMcpToolJsonSchemas } from '../definitions.ts';
import { createFederatedMcpFetch } from '../federated/http.ts';
import type { FederatedBrains } from '../federated/types.ts';
import {
  advertisedOutputJsonSchema,
  openedOutput,
  portableJsonSchema,
  withoutFields,
} from './open-output.ts';

function closedParts(node: unknown, path = 'output'): string[] {
  if (Array.isArray(node))
    return node.flatMap((item, index) => closedParts(item, `${path}[${index}]`));
  if (typeof node !== 'object' || node === null) return [];
  const record = node as Record<string, unknown>;
  return [
    ...(record.additionalProperties === false ? [`${path} closed`] : []),
    ...(Array.isArray(record.enum) ? [`${path} enum`] : []),
    ...Object.entries(record).flatMap(([key, value]) => closedParts(value, `${path}.${key}`)),
  ];
}

describe('an opened output schema', () => {
  const schema = z.object({
    kind: z.enum(['page', 'folder']),
    nested: z.object({ count: z.number() }),
  });

  test('advertises extra fields and unknown enum values as allowed', () => {
    expect(closedParts(advertisedOutputJsonSchema(schema))).toEqual([
      'output closed',
      'output.properties.kind enum',
      'output.properties.nested closed',
    ]);
    const advertised = advertisedOutputJsonSchema(openedOutput(schema));
    expect(closedParts(advertised)).toEqual([]);
    expect(advertised).toMatchObject({
      properties: { kind: { type: 'string', examples: ['page', 'folder'] } },
    });
  });

  test('keeps the strict Zod schema for the server', () => {
    const opened = openedOutput(schema);
    expect(opened.shape).toBe(schema.shape);
    expect(opened.safeParse({ kind: 'other', nested: { count: 1 } }).success).toBe(false);
  });
});

test('advertises a closed response enum as its examples, without the closed marker', () => {
  const advertised = advertisedOutputJsonSchema(
    openedOutput(z.object({ kind: closedResponseEnum(['document', 'folder']) })),
  );
  expect(advertised).toMatchObject({ properties: { kind: { examples: ['document', 'folder'] } } });
  expect(JSON.stringify(advertised)).not.toContain(CLOSED_RESPONSE_ENUM);
});

test('a portable schema accepts exactly what the converted schema accepts', () => {
  const target = z.object({ path: z.string() }).meta({ id: 'PortableTarget' });
  const schema = z.object({
    name: z.string().nullable(),
    code: z.string().min(2).nullable(),
    point: z.object({ x: z.number() }).nullable(),
    level: z.enum(['low', 'high']).nullable(),
    target,
    again: target.optional(),
    fields: z.record(z.string(), z.unknown()),
    list: z.array(z.unknown()),
    loose: z.looseObject({ kind: z.literal('a') }),
  });
  const { $schema: _schema, ...converted } = z.toJSONSchema(schema, { target: 'draft-2020-12' });
  for (const shape of [/"\$ref"/, /"type":\[/, /:\{\}/])
    expect(JSON.stringify(converted)).toMatch(shape);
  const portable = portableJsonSchema(converted);
  expect(JSON.stringify(portable)).not.toMatch(/"\$ref"|"\$defs"|"type":\[|:\{\}/);
  const validator = new AjvJsonSchemaValidator();
  const before = validator.getValidator(converted as JsonSchemaType);
  const after = validator.getValidator(portable as JsonSchemaType);
  const base = {
    name: 'ab',
    code: 'ok',
    point: { x: 1 },
    level: 'low',
    target: { path: 'x' },
    fields: { a: 1 },
    list: [1, 'x', null, {}, []],
    loose: { kind: 'a', extra: [1] },
  };
  for (const value of [
    base,
    { ...base, name: null, level: null, code: null, point: null },
    { ...base, code: 'a' },
    { ...base, point: {} },
    { ...base, name: 'a' },
    { ...base, name: 3 },
    { ...base, level: 'mid' },
    { ...base, target: { path: 1 } },
    { ...base, again: {} },
    { ...base, fields: { a: null, b: { c: [] } } },
    { ...base, loose: { kind: 'b' } },
    { ...base, extra: true },
  ])
    expect(after(value).valid, JSON.stringify(value)).toBe(before(value).valid);
  expect(after({ ...base, code: 'a' }).valid).toBe(false);
  expect(after({ ...base, point: {} }).valid).toBe(false);
});

test('recursive schemas keep the allowed item and map value types without references', () => {
  type Value = string | Value[] | { [key: string]: Value };
  const value: z.ZodType<Value> = z
    .lazy(() => z.union([z.string(), z.array(value), z.record(z.string(), value)]))
    .meta({ id: 'RecursiveValue' });
  const schema = z.object({ values: z.record(z.string(), z.union([value, z.null()])) });
  const { $schema: _schema, ...converted } = z.toJSONSchema(schema, { target: 'draft-2020-12' });
  expect(JSON.stringify(converted)).toMatch(/"\$ref"/);
  const portable = portableJsonSchema(converted);
  expect(JSON.stringify(portable)).not.toMatch(/"\$ref"|"\$defs"/);
  const validator = new AjvJsonSchemaValidator();
  const before = validator.getValidator(converted as JsonSchemaType);
  const after = validator.getValidator(portable as JsonSchemaType);
  const accepted = [
    { values: { a: 'x', b: null } },
    { values: { a: ['x', ['y']], b: { c: { d: 'e' } } } },
  ];
  for (const sample of accepted) {
    expect(before(sample).valid, JSON.stringify(sample)).toBe(true);
    expect(after(sample).valid, JSON.stringify(sample)).toBe(true);
  }
  for (const sample of [
    { values: { a: 1 } },
    { values: { a: true } },
    { values: 'x' },
    { values: { a: [null] } },
    { values: { a: { b: null } } },
  ]) {
    expect(before(sample).valid, JSON.stringify(sample)).toBe(false);
    expect(after(sample).valid, JSON.stringify(sample)).toBe(false);
  }
});

test('splitting a nullable type keeps its type-specific constraints on the non-null branch', () => {
  const converted = {
    type: 'object',
    properties: {
      code: { type: ['string', 'null'], minLength: 2 },
      point: { type: ['object', 'null'], properties: { x: { type: 'number' } }, required: ['x'] },
    },
  };
  const portable = portableJsonSchema(converted);
  expect(JSON.stringify(portable)).not.toMatch(/"type":\[/);
  const validate = new AjvJsonSchemaValidator().getValidator(portable as JsonSchemaType);
  expect(validate({ code: 'ok', point: { x: 1 } }).valid).toBe(true);
  expect(validate({ code: null, point: null }).valid).toBe(true);
  expect(validate({ code: 'a' }).valid).toBe(false);
  expect(validate({ point: {} }).valid).toBe(false);
});

const brains: FederatedBrains = {
  list: async () => [],
  call: async () => {
    throw new Error('no project call is made while listing tools');
  },
  callApi: async () => ({}),
};
const serve = createFederatedMcpFetch('0.0.0');
const client = await connectFetchMcpClient(
  'https://open-output.invalid/mcp',
  async (url, init) => {
    const request = new Request(String(url), init as RequestInit);
    return serve(request, await request.clone().json(), brains);
  },
  { era: 'modern' },
);
afterAll(() => client.close());

test('leaving a field out drops it, its required mark and each alternative that requires it', () => {
  const page = {
    type: 'object',
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          required: ['name', 'plugin'],
          properties: { name: { type: 'string' }, plugin: { type: 'string' } },
        },
      },
    },
  };
  expect(
    withoutFields(
      {
        anyOf: [page, { type: 'object', required: ['plugin'], properties: { plugin: {} } }],
      },
      new Set(['plugin']),
    ),
  ).toEqual({
    anyOf: [
      {
        ...page,
        properties: {
          items: {
            type: 'array',
            items: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
          },
        },
      },
    ],
  });
  expect(() =>
    withoutFields({ anyOf: [{ type: 'object', required: ['plugin'] }] }, new Set(['plugin'])),
  ).toThrow(/no member/);
});

test.each([
  ['brains', 'folder'],
  ['upload', 'localPath'],
  ['skills', 'plugin'],
])(
  'the hosted %s output leaves out %s, which only a brain on this computer sends',
  (tool, field) => {
    const mentions = (schemas: ReturnType<typeof brainToolJsonSchemas>) =>
      JSON.stringify(schemas.find(({ name }) => name === tool)?.outputSchema).includes(
        `"${field}"`,
      );
    expect(mentions(brainToolJsonSchemas())).toBe(true);
    expect(mentions(cloudMcpToolJsonSchemas())).toBe(false);
  },
);

test('every tool the federated MCP lists advertises an open output schema', async () => {
  const { tools } = await client.listTools();
  const withOutput = tools.filter((tool) => tool.outputSchema !== undefined);
  expect(withOutput.map((tool) => tool.name)).toContain('exec');
  expect(withOutput.flatMap((tool) => closedParts(tool.outputSchema, tool.name))).toEqual([]);
});
