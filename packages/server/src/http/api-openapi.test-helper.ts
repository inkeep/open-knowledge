import type { OpenAPIV3_1 } from '@orpc/openapi';
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { expect } from 'vitest';

const DOCUMENT_ID = 'https://openknowledge.invalid/openapi.json';
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
const COMPONENT_KEY = /^[a-zA-Z0-9._-]+$/;
const SUBSCHEMA_KEYWORDS = new Set([
  'additionalItems',
  'additionalProperties',
  'allOf',
  'anyOf',
  'contains',
  'contentSchema',
  'else',
  'if',
  'items',
  'not',
  'oneOf',
  'prefixItems',
  'propertyNames',
  'then',
  'unevaluatedItems',
  'unevaluatedProperties',
]);
const SUBSCHEMA_MAP_KEYWORDS = new Set([
  '$defs',
  'definitions',
  'dependentSchemas',
  'patternProperties',
  'properties',
]);

type PathKey = `/${string}`;
type StatusKey = `${1 | 2 | 3 | 4 | 5}${string}` | 'default';

function isPathKey(key: string): key is PathKey {
  return key.startsWith('/');
}

function isStatusKey(key: string): key is StatusKey {
  return key === 'default' || /^[1-5](?:\d\d|XX)$/.test(key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function eachSubschema(schema: unknown, visit: (subschema: Record<string, unknown>) => void) {
  if (Array.isArray(schema)) {
    for (const item of schema) eachSubschema(item, visit);
    return;
  }
  if (!isRecord(schema)) return;
  visit(schema);
  for (const [key, value] of Object.entries(schema)) {
    if (SUBSCHEMA_KEYWORDS.has(key)) eachSubschema(value, visit);
    else if (SUBSCHEMA_MAP_KEYWORDS.has(key) && isRecord(value))
      for (const child of Object.values(value)) eachSubschema(child, visit);
  }
}

function anchored(schema: unknown): unknown {
  const copy: unknown = structuredClone(schema);
  eachSubschema(copy, (subschema) => {
    if (typeof subschema.$ref === 'string' && subschema.$ref.startsWith('#/components/'))
      subschema.$ref = `${DOCUMENT_ID}${subschema.$ref}`;
  });
  return copy;
}

export function documentSchemaCompiler(
  document: OpenAPIV3_1.OpenAPIObject,
): (schema: unknown) => ValidateFunction {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats.default(ajv);
  ajv.addSchema({ $id: DOCUMENT_ID, components: document.components ?? {} });
  return (schema) => ajv.compile(anchored(schema) as object);
}

export function expectDeclaredAnswer(
  document: OpenAPIV3_1.OpenAPIObject,
  operation: { readonly path: PathKey; readonly method: (typeof HTTP_METHODS)[number] },
  answer: { readonly status: number; readonly contentType: string | null; readonly body: unknown },
  where: string,
): void {
  const status = String(answer.status);
  const declared = isStatusKey(status)
    ? document.paths?.[operation.path]?.[operation.method]?.responses?.[status]
    : undefined;
  expect(declared, `${where}: declared status`).toBeDefined();
  const response =
    declared !== undefined && isReference(declared)
      ? (resolvePointer(document, declared.$ref.slice(1)) as OpenAPIV3_1.ResponseObject | undefined)
      : declared;
  const content = response?.content ?? {};
  const mediaType = answer.contentType?.split(';')[0]?.trim() ?? '';
  expect(Object.keys(content), `${where}: declared media types`).toContain(mediaType);
  const validate = documentSchemaCompiler(document)(content[mediaType]?.schema);
  expect(validate(answer.body) ? [] : validate.errors, `${where}: declared body`).toEqual([]);
}

function resolvePointer(document: unknown, pointer: string): unknown {
  return pointer
    .split('/')
    .slice(1)
    .map((segment) => decodeURIComponent(segment).replaceAll('~1', '/').replaceAll('~0', '~'))
    .reduce<unknown>(
      (value, key) =>
        value !== null && typeof value === 'object' ? Reflect.get(value, key) : undefined,
      document,
    );
}

function isReference(value: object): value is OpenAPIV3_1.ReferenceObject {
  return '$ref' in value;
}

export function expectValidOpenApi31Document(document: OpenAPIV3_1.OpenAPIObject): void {
  expect(document.openapi).toMatch(/^3\.1\.\d+$/);
  expect(document.info).toEqual(
    expect.objectContaining({ title: expect.any(String), version: expect.any(String) }),
  );
  expect(document.info.title).not.toBe('');

  const referenced = (where: string, reference: object, group: string): unknown => {
    const ref: unknown = Reflect.get(reference, '$ref');
    expect(typeof ref, `${where} $ref`).toBe('string');
    if (typeof ref !== 'string') return undefined;
    expect(ref, where).toMatch(new RegExp(`^#/components/${group}/[^/]+$`));
    const target = resolvePointer(document, ref.slice(1));
    expect(target, where).toBeDefined();
    return target;
  };
  const responseReference = (where: string, reference: object) =>
    expect(referenced(where, reference, 'responses'), where).toEqual(
      expect.objectContaining({ description: expect.any(String) }),
    );

  for (const [group, components] of Object.entries(document.components ?? {}))
    for (const name of Object.keys(components ?? {}))
      expect(name, `components.${group}`).toMatch(COMPONENT_KEY);

  const compile = documentSchemaCompiler(document);
  const schemas: Array<[string, unknown]> = Object.entries(document.components?.schemas ?? {}).map(
    ([name, schema]) => [`#/components/schemas/${name}`, schema],
  );
  const operationIds = new Set<string>();
  const checkResponse = (where: string, response: OpenAPIV3_1.ResponseObject) => {
    expect(typeof response.description, where).toBe('string');
    for (const [type, media] of Object.entries(response.content ?? {}))
      schemas.push([`${where} ${type}`, media.schema]);
    for (const [name, header] of Object.entries(response.headers ?? {}))
      if (isReference(header)) referenced(`${where} header ${name}`, header, 'headers');
      else schemas.push([`${where} header ${name}`, header.schema]);
  };
  for (const [name, response] of Object.entries(document.components?.responses ?? {}))
    if (isReference(response)) responseReference(`#/components/responses/${name}`, response);
    else checkResponse(`#/components/responses/${name}`, response);

  const paths = document.paths ?? {};
  for (const path of Object.keys(paths)) {
    expect(isPathKey(path), path).toBe(true);
    if (!isPathKey(path)) continue;
    const item = paths[path];
    const templated = [...path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => name);
    expect(new Set(templated).size, path).toBe(templated.length);
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (operation === undefined) continue;
      const where = `${method.toUpperCase()} ${path}`;
      if (operation.operationId !== undefined) {
        expect(operationIds.has(operation.operationId), where).toBe(false);
        operationIds.add(operation.operationId);
      }
      const parameters: OpenAPIV3_1.ParameterObject[] = [];
      for (const parameter of operation.parameters ?? [])
        if (isReference(parameter)) referenced(`${where} parameter`, parameter, 'parameters');
        else parameters.push(parameter);
      const seen = parameters.map(({ name, in: location }) => `${location}:${name}`);
      expect(new Set(seen).size, where).toBe(seen.length);
      expect(
        parameters
          .filter(({ in: location }) => location === 'path')
          .map(({ name }) => name)
          .sort(),
        where,
      ).toEqual([...templated].sort());
      for (const parameter of parameters) {
        if (parameter.in === 'path') expect(parameter.required, where).toBe(true);
        expect(['path', 'query', 'header', 'cookie'], where).toContain(parameter.in);
        schemas.push([`${where} parameter ${parameter.name}`, parameter.schema]);
      }
      if (operation.requestBody !== undefined && isReference(operation.requestBody))
        referenced(`${where} request`, operation.requestBody, 'requestBodies');
      else if (operation.requestBody !== undefined)
        for (const [type, media] of Object.entries(operation.requestBody.content))
          schemas.push([`${where} request ${type}`, media.schema]);
      const responses = operation.responses ?? {};
      const statuses = Object.keys(responses);
      expect(statuses.length, where).toBeGreaterThan(0);
      for (const status of statuses) {
        expect(isStatusKey(status), `${where} ${status}`).toBe(true);
        if (!isStatusKey(status)) continue;
        const response = responses[status];
        if (response === undefined) continue;
        if (isReference(response)) responseReference(`${where} ${status}`, response);
        else checkResponse(`${where} ${status}`, response);
      }
    }
  }

  for (const [where, schema] of schemas) {
    expect(schema, where).toBeDefined();
    eachSubschema(schema, (subschema) => {
      for (const leaked of ['$defs', '$schema'])
        expect(subschema, where).not.toHaveProperty(leaked);
      if ('$ref' in subschema) {
        expect(typeof subschema.$ref, `${where} $ref`).toBe('string');
        const ref = String(subschema.$ref);
        expect(ref, where).toMatch(/^#\//);
        expect(resolvePointer(document, ref.slice(1)), ref).toBeDefined();
      }
    });
    expect(() => compile(schema), where).not.toThrow();
  }
}
