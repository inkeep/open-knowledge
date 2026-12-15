import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterAll, describe, expect, test } from 'vitest';
import { cloudMcpToolCatalog } from './brain/catalog.ts';
import { brainToolJsonSchemas } from './brain/definitions.ts';
import { deviceSettingsTool } from './brain/device-settings.ts';
import { buildFederatedMcpServer } from './brain/federated/server.ts';
import type { FederatedBrains } from './brain/federated/types.ts';
import { cloudApiToolJsonSchemas } from './brain/generated/definitions.ts';

const BOOLEAN_KEYWORDS = new Set(['additionalProperties']);
const SCHEMA_KEYWORDS = [
  'items',
  'contains',
  'not',
  'propertyNames',
  'if',
  'then',
  'else',
  'additionalProperties',
  'unevaluatedProperties',
  'additionalItems',
  'unevaluatedItems',
  'contentSchema',
];
const SCHEMA_ARRAY_KEYWORDS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];
const SCHEMA_MAP_KEYWORDS = [
  'properties',
  'patternProperties',
  'dependentSchemas',
  'dependencies',
  '$defs',
  'definitions',
];
const ANNOTATIONS = new Set([
  '$schema',
  '$id',
  '$comment',
  'title',
  'description',
  'default',
  'examples',
  'deprecated',
  'readOnly',
  'writeOnly',
]);

function portabilityOffenders(schema: unknown): string[] {
  const offenders: string[] = [];
  const walk = (node: unknown, path: string, keyword: string | undefined): void => {
    if (typeof node === 'boolean') {
      if (keyword === undefined || !BOOLEAN_KEYWORDS.has(keyword)) {
        offenders.push(`${path}: bare boolean schema`);
      }
      return;
    }
    if (typeof node !== 'object' || node === null || Array.isArray(node)) return;
    const record = node as Record<string, unknown>;
    for (const key of ['$ref', '$defs', 'definitions', '$dynamicRef']) {
      if (key in record) offenders.push(`${path}: ${key}`);
    }
    if (Array.isArray(record.type)) offenders.push(`${path}: type array`);
    const keys = Object.keys(record).filter((key) => !ANNOTATIONS.has(key));
    if (keys.length === 0 && keyword !== 'not') offenders.push(`${path}: empty schema`);
    for (const key of SCHEMA_KEYWORDS) {
      const value = record[key];
      if (Array.isArray(value))
        for (const [i, item] of value.entries()) walk(item, `${path}.${key}[${i}]`, key);
      else if (key in record) walk(value, `${path}.${key}`, key);
    }
    for (const key of SCHEMA_ARRAY_KEYWORDS) {
      const value = record[key];
      if (!Array.isArray(value)) continue;
      for (const [i, item] of value.entries()) walk(item, `${path}.${key}[${i}]`, key);
    }
    for (const key of SCHEMA_MAP_KEYWORDS) {
      const value = record[key];
      if (typeof value !== 'object' || value === null) continue;
      for (const [name, item] of Object.entries(value)) walk(item, `${path}.${key}.${name}`, key);
    }
  };
  walk(schema, '', undefined);
  return offenders;
}

interface ServedTool {
  name: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
}

const brains: FederatedBrains = {
  list: async () => [],
  call: async () => {
    throw new Error('Project tools are not called here');
  },
  callApi: async () => ({}),
};

async function cloudTools(): Promise<ServedTool[]> {
  const lifetime = new AbortController();
  const server = buildFederatedMcpServer('0.0.0', brains, lifetime.signal);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'portability-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => {
    lifetime.abort();
    await client.close();
    await server.close();
  });
  return (await client.listTools()).tools;
}

async function appTools(): Promise<ServedTool[]> {
  const lifetime = new AbortController();
  const server = buildFederatedMcpServer('0.0.0', brains, lifetime.signal, {
    deviceSettings: deviceSettingsTool(),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'portability-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => {
    lifetime.abort();
    await client.close();
    await server.close();
  });
  return (await client.listTools()).tools;
}

const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const close of closers.splice(0)) await close();
});

const registries: Record<string, () => ServedTool[] | Promise<ServedTool[]>> = {
  'Cloud /mcp tools/list': cloudTools,
  'app /mcp tools/list': appTools,
  projectToolJsonSchemas: () => [...brainToolJsonSchemas()],
  cloudApiToolJsonSchemas: () => [...cloudApiToolJsonSchemas()],
  '/v1/mcp-tools catalog': () => [...cloudMcpToolCatalog()],
};

describe('MCP tool schemas are portable: no $ref/$defs, type arrays, empty or bare boolean subschemas', () => {
  test.each(Object.keys(registries))('%s', async (registry) => {
    const tools = await registries[registry]?.();
    expect(tools?.length).toBeGreaterThanOrEqual(2);
    const offenders = Object.fromEntries(
      (tools ?? []).flatMap(({ name, inputSchema, outputSchema }) => {
        const found = [
          ...portabilityOffenders(inputSchema).map((path) => `inputSchema${path}`),
          ...portabilityOffenders(outputSchema).map((path) => `outputSchema${path}`),
        ];
        return found.length > 0 ? [[name, found]] : [];
      }),
    );
    expect(offenders).toEqual({});
  });
});

const INSPECTOR_SUBSCHEMA_POSITIONS: readonly (readonly [string, (planted: unknown) => unknown])[] =
  [
    ...[
      'items',
      'contains',
      'not',
      'propertyNames',
      'if',
      'then',
      'else',
      'additionalProperties',
      'unevaluatedProperties',
      'additionalItems',
      'unevaluatedItems',
      'contentSchema',
    ].map(
      (keyword) =>
        [`.${keyword}`, (planted: unknown) => ({ type: 'object', [keyword]: planted })] as const,
    ),
    ['.items[0]', (planted: unknown) => ({ type: 'array', items: [planted] })],
    ...['allOf', 'anyOf', 'oneOf', 'prefixItems'].map(
      (keyword) =>
        [
          `.${keyword}[1]`,
          (planted: unknown) => ({ [keyword]: [{ type: 'string' }, planted] }),
        ] as const,
    ),
    ...[
      'properties',
      'patternProperties',
      'dependentSchemas',
      'dependencies',
      '$defs',
      'definitions',
    ].map(
      (keyword) =>
        [
          `.${keyword}.planted`,
          (planted: unknown) => ({ type: 'object', [keyword]: { planted } }),
        ] as const,
    ),
  ];

const PLANTED_OFFENDERS: readonly (readonly [string, unknown])[] = [
  ['$ref', { $ref: '#/$defs/shared' }],
  ['type array', { type: ['string', 'null'] }],
  ['empty schema', {}],
  ['bare boolean schema', true],
];

describe('the portability walker reports an offender planted at every subschema position the MCP Inspector descends into', () => {
  test.each(
    INSPECTOR_SUBSCHEMA_POSITIONS.flatMap(([at, plant]) =>
      PLANTED_OFFENDERS.map(([label, offender]) => [at, label, plant(offender)] as const),
    ),
  )('%s holding a %s', (at, label, schema) => {
    const container = at.match(/^\.([$\w]+)/)?.[1] ?? '';
    const allowed =
      (label === 'bare boolean schema' && at === '.additionalProperties') ||
      (label === 'empty schema' && at === '.not');
    expect(portabilityOffenders(schema)).toEqual([
      ...(container === '$defs' || container === 'definitions' ? [`: ${container}`] : []),
      ...(allowed ? [] : [`${at}: ${label}`]),
    ]);
  });

  test('a clean nested schema reports nothing', () => {
    expect(
      portabilityOffenders({
        type: 'object',
        description: 'clean',
        properties: {
          name: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: false,
        not: {},
      }),
    ).toEqual([]);
  });
});
