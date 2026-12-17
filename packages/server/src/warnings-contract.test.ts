import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WARNING_CODES } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';

type Json = unknown;

interface WarningsProperty {
  readonly location: string;
  readonly schema: Json;
  readonly required: boolean;
}

function readJson(relative: string): Json {
  return JSON.parse(readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8'));
}

function isRecord(value: Json): value is Record<string, Json> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function warningsProperties(
  node: Json,
  location: string,
  resolve: (ref: string) => Json,
  seen = new Set<Json>(),
): WarningsProperty[] {
  if (Array.isArray(node)) {
    return node.flatMap((item, index) =>
      warningsProperties(item, `${location}/${index}`, resolve, seen),
    );
  }
  if (!isRecord(node) || seen.has(node)) return [];
  seen.add(node);
  if (typeof node.$ref === 'string') {
    return warningsProperties(resolve(node.$ref), node.$ref, resolve, seen);
  }
  const found: WarningsProperty[] = [];
  const { properties, required } = node;
  if (isRecord(properties) && 'warnings' in properties) {
    found.push({
      location,
      schema: properties.warnings,
      required: Array.isArray(required) && required.includes('warnings'),
    });
  }
  for (const [key, child] of Object.entries(node)) {
    if (key === 'properties' && isRecord(child)) {
      for (const [name, property] of Object.entries(child)) {
        if (name !== 'warnings') {
          found.push(...warningsProperties(property, `${location}/${name}`, resolve, seen));
        }
      }
    } else {
      found.push(...warningsProperties(child, `${location}/${key}`, resolve, seen));
    }
  }
  return found;
}

function successReplyWarnings(document: Json): WarningsProperty[] {
  if (!isRecord(document) || !isRecord(document.paths)) throw new Error('not an OpenAPI document');
  const resolve = (ref: string): Json =>
    ref
      .replace(/^#\//, '')
      .split('/')
      .reduce<Json>((node, key) => (isRecord(node) ? node[key] : undefined), document);
  const found: WarningsProperty[] = [];
  for (const [path, item] of Object.entries(document.paths)) {
    if (!isRecord(item)) continue;
    for (const [method, operation] of Object.entries(item)) {
      if (!isRecord(operation) || !isRecord(operation.responses)) continue;
      for (const [status, response] of Object.entries(operation.responses)) {
        if (!status.startsWith('2')) continue;
        found.push(...warningsProperties(response, `${method} ${path} ${status}`, resolve));
      }
    }
  }
  return found;
}

describe.each([
  ['public-api.v1.json', '../../core/openapi/public-api.v1.json'],
  ['local-api.v1.json', '../../core/openapi/local-api.v1.json'],
])('every success reply in %s', (_name, relative) => {
  const document = readJson(relative);
  const found = successReplyWarnings(document);

  test('declares warnings only as an optional non-empty array of Warning references', () => {
    expect(found.length).toBeGreaterThan(0);
    for (const { schema, required, location } of found) {
      expect(required, location).toBe(false);
      expect(schema, location).toEqual({
        type: 'array',
        minItems: 1,
        items: { $ref: '#/components/schemas/Warning' },
        description: expect.any(String),
      });
    }
  });
});

describe('every Cloud MCP tool output', () => {
  const contract = readJson('../cloud-tool-contract.json');
  const tools = isRecord(contract) && isRecord(contract.tools) ? contract.tools : {};
  const found = Object.entries(tools).flatMap(([name, tool]) =>
    isRecord(tool) ? warningsProperties(tool.outputSchema, name, () => undefined) : [],
  );

  test('declares warnings only as an optional, non-empty list of code and detail entries from the shared code list', () => {
    expect(found.length).toBeGreaterThan(0);
    const departures = found.filter(({ schema, required }) => {
      if (required || !isRecord(schema) || !isRecord(schema.items)) return true;
      const { items } = schema;
      const code = isRecord(items.properties) ? items.properties.code : undefined;
      return !(
        schema.type === 'array' &&
        schema.minItems === 1 &&
        items.type === 'object' &&
        JSON.stringify(items.required) === JSON.stringify(['code', 'detail']) &&
        isRecord(code) &&
        JSON.stringify(code['x-extensible-enum']) === JSON.stringify(WARNING_CODES)
      );
    });
    expect(departures.map(({ location }) => location)).toEqual([]);
  });
});
