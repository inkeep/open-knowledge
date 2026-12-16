import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { buildLocalApiDocument } from '../local-api/openapi-document.ts';
import { buildPublicApiDocument } from './openapi-document.ts';
import { documentOperations } from './openapi-document-builders.ts';
import { OPEN_UNION_KEY } from './response-union.ts';

type JsonRecord = Record<string, unknown>;

interface Media {
  readonly schema?: unknown;
  readonly examples?: Record<string, { readonly value: unknown }>;
}

interface Response {
  readonly content?: Record<string, Media>;
}

type Operation = {
  readonly operationId: string;
  readonly requestBody?: unknown;
  readonly parameters?: unknown;
  readonly responses?: Record<string, Response>;
};

interface Document {
  readonly paths?: object;
  readonly components?: { readonly schemas?: Record<string, unknown> };
}

const BASE = 'https://openknowledge.invalid/api.v1.json';

const DOCUMENTS = [
  ['public', buildPublicApiDocument, ['DocumentCommentTargetInput', 'FolderSyncItemInput']],
  ['local', buildLocalApiDocument, ['FolderSyncItemInput']],
] as const;

const LATER_CAUSE = {
  defined: true,
  code: 'A_LATER_CAUSE',
  message: 'Refused',
  data: { addedByALaterRelease: 'value' },
};

const CATCH_ALLS = ['UndefinedError', 'UnlistedError', 'UnlistedProblem', 'Unknown'];

const UNLISTED_ERROR = { defined: false, code: 'AN_UNLISTED_ERROR', message: 'Refused' };

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compiler(document: Document) {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats.default(ajv);
  ajv.addFormat('starts_with', /^urn:openknowledge:error:/);
  ajv.addSchema({ $id: BASE, components: document.components });
  return (schema: unknown) =>
    ajv.compile(
      JSON.parse(JSON.stringify(schema).replaceAll('"#/components/', `"${BASE}#/components/`)),
    );
}

function operationsOf(document: Document): Operation[] {
  return documentOperations(document).map((operation) => operation as Operation);
}

function resolved(node: unknown, schemas: Record<string, unknown>): unknown {
  return isRecord(node) && typeof node.$ref === 'string'
    ? resolved(schemas[node.$ref.split('/').pop() ?? ''], schemas)
    : node;
}

function errorMedia(document: Document, type: string): [string, unknown][] {
  return operationsOf(document).flatMap(({ operationId, responses }) =>
    Object.entries(responses ?? {}).flatMap(([status, response]) => {
      const schema = /^[45]\d\d$/.test(status) ? response.content?.[type]?.schema : undefined;
      return schema === undefined
        ? []
        : [[`${operationId} ${status}`, schema] as [string, unknown]];
    }),
  );
}

function listedBranches(schema: unknown, schemas: Record<string, unknown>): unknown[] {
  const union = resolved(schema, schemas);
  const branches = isRecord(union) ? (union.oneOf ?? union.anyOf) : undefined;
  return (Array.isArray(branches) ? branches : []).filter(
    (branch) => !CATCH_ALLS.some((name) => JSON.stringify(branch).includes(`/${name}`)),
  );
}

function literalsOf(branch: unknown, property: string, schemas: Record<string, unknown>) {
  const node = resolved(branch, schemas);
  const value = isRecord(node) && isRecord(node.properties) ? node.properties[property] : undefined;
  if (isRecord(value) && typeof value.const === 'string') return [value.const];
  return isRecord(value) && Array.isArray(value.enum) ? value.enum.map(String) : [];
}

function closedNodes(node: unknown, schemas: Record<string, unknown>, seen: Set<string>): number {
  if (Array.isArray(node))
    return node.reduce<number>((sum, item) => sum + closedNodes(item, schemas, seen), 0);
  if (!isRecord(node)) return 0;
  const properties = isRecord(node.properties) ? node.properties : {};
  const envelope = 'defined' in properties && 'code' in properties;
  let closed = node.additionalProperties === false && !envelope ? 1 : 0;
  if (typeof node.$ref === 'string') {
    const name = node.$ref.split('/').pop() ?? '';
    if (seen.has(name)) return closed;
    seen.add(name);
    closed += closedNodes(schemas[name], schemas, seen);
  }
  for (const [key, value] of Object.entries(node))
    if (key !== 'examples' && key !== 'example' && key !== '$ref')
      closed += closedNodes(value, schemas, seen);
  return closed;
}

function sampleOf(field: unknown, schemas: Readonly<Record<string, unknown>> = {}): unknown {
  if (!isRecord(field)) return 'value';
  if (typeof field.$ref === 'string')
    return sampleOf(schemas[field.$ref.split('/').at(-1) ?? ''], schemas);
  if (Array.isArray(field.anyOf)) return sampleOf(field.anyOf[0], schemas);
  if (Array.isArray(field.oneOf)) return sampleOf(field.oneOf[0], schemas);
  if ('const' in field) return field.const;
  if (Array.isArray(field.enum)) return field.enum[0];
  if (field.type === 'object' && isRecord(field.properties)) {
    const { properties } = field;
    const required = Array.isArray(field.required) ? field.required : [];
    return Object.fromEntries(
      required.map((key) => [String(key), sampleOf(properties[String(key)], schemas)]),
    );
  }
  if (field.type === 'array') return [];
  if (field.type === 'boolean') return false;
  if (field.type === 'null') return null;
  if (field.type === 'integer' || field.type === 'number') return 0;
  if (field.format === 'date-time') return '2026-12-14T00:00:00.000Z';
  if (field.format === 'email') return 'later@example.com';
  if (field.format === 'uri') return 'https://example.com/later';
  return 'value';
}

function catchAllsIn(node: unknown): JsonRecord[] {
  if (Array.isArray(node)) return node.flatMap(catchAllsIn);
  if (!isRecord(node)) return [];
  const excludesListed =
    Array.isArray(node.allOf) && node.allOf.some((member) => isRecord(member) && 'not' in member);
  return [...(excludesListed ? [node] : []), ...Object.values(node).flatMap(catchAllsIn)];
}

function withLaterField(value: unknown): unknown {
  if (!isRecord(value)) return value;
  if ('defined' in value && 'code' in value)
    return isRecord(value.data)
      ? { ...value, data: { ...value.data, addedByALaterRelease: 'value' } }
      : value;
  return { ...value, addedByALaterRelease: 'value' };
}

describe.each(DOCUMENTS)(
  'the %s OpenAPI document after a later release',
  (_name, build, copies) => {
    it('accepts a code the operation does not list yet, at a status it lists or at another', async () => {
      const document = await build();
      const compile = compiler(document);
      const refused: string[] = [];
      let checked = 0;
      for (const { operationId, responses = {} } of operationsOf(document)) {
        const unlisted = ['418', '422', '502', '507'].find((status) => !(status in responses));
        const listed = Object.keys(responses).filter((status) => /^[45]\d\d$/.test(status));
        const answersJson = listed.some(
          (status) => responses[status]?.content?.['application/json'] !== undefined,
        );
        for (const status of unlisted === undefined ? listed : [...listed, unlisted]) {
          const response = responses[status] ?? responses[`${status.charAt(0)}XX`];
          const schema = response?.content?.['application/json']?.schema;
          if (schema === undefined) {
            if (status === unlisted && answersJson) refused.push(`${operationId} ${status}`);
            continue;
          }
          checked += 1;
          const validate = compile(schema);
          for (const answer of [LATER_CAUSE, UNLISTED_ERROR])
            if (!validate(answer)) refused.push(`${operationId} ${status} ${answer.code}`);
        }
      }
      expect(checked).toBeGreaterThan(100);
      expect(refused).toEqual([]);
    });

    it('holds a code the operation lists to its own branch', async () => {
      const document = await build();
      const schemas = document.components?.schemas ?? {};
      const compile = compiler(document);
      const differing: string[] = [];
      let heldToData = 0;
      for (const [where, schema] of errorMedia(document, 'application/json')) {
        const listed = listedBranches(schema, schemas);
        if (listed.length === 0) continue;
        const union = compile(schema);
        const own = compile({ anyOf: listed });
        for (const code of listed.flatMap((branch) => literalsOf(branch, 'code', schemas)))
          for (const answer of [
            { defined: true, code, message: 'Refused' },
            { defined: true, code, message: 'Refused', data: {} },
          ]) {
            if (!own(answer)) heldToData += 1;
            if (union(answer) !== own(answer)) differing.push(`${where} ${code}`);
          }
      }
      expect(heldToData).toBeGreaterThan(0);
      expect(differing).toEqual([]);
    });

    it('writes each unlisted catch-all into the union it extends, untitled, instead of publishing it as a model', async () => {
      const document = await build();
      const schemas = document.components?.schemas ?? {};
      const catchAlls = catchAllsIn([
        operationsOf(document).map(({ responses }) => responses),
        Object.values(schemas),
      ]);
      expect(catchAlls.length).toBeGreaterThan(0);
      expect(catchAlls.filter((catchAll) => 'title' in catchAll)).toEqual([]);
      expect(
        Object.entries(schemas).flatMap(([name, schema]) =>
          catchAllsIn(schema)[0] === schema ? [name] : [],
        ),
      ).toEqual([]);
      expect(
        Object.entries(schemas).flatMap(([name, schema]) => {
          const branches = isRecord(schema) ? (schema.anyOf ?? schema.oneOf) : undefined;
          const wraps =
            Array.isArray(branches) &&
            branches.length === 2 &&
            branches.some((branch) => isRecord(branch) && typeof branch.$ref === 'string') &&
            branches.some((branch) => catchAllsIn(branch)[0] === branch);
          return wraps ? [name] : [];
        }),
      ).toEqual([]);
    });

    it('keeps the error envelope to the four fields oRPC clients read', async () => {
      const document = await build();
      const compile = compiler(document);
      const accepted = errorMedia(document, 'application/json').flatMap(([where, schema]) =>
        compile(schema)({ ...LATER_CAUSE, addedByALaterRelease: 'value' }) ? [where] : [],
      );
      expect(accepted).toEqual([]);
    });

    it('closes no object a reply can carry beyond the error envelope, and keeps request forms closed', async () => {
      const document = await build();
      const schemas = document.components?.schemas ?? {};
      const operations = operationsOf(document);
      const answered = new Set<string>();
      const closedInResponses = operations.flatMap(({ operationId, responses }) =>
        Object.entries(responses ?? {}).flatMap(([status, response]) =>
          closedNodes(response, schemas, answered) > 0 ? [`${operationId} ${status}`] : [],
        ),
      );
      const requested = new Set<string>();
      for (const { requestBody, parameters } of operations)
        closedNodes([requestBody, parameters], schemas, requested);
      expect(closedInResponses).toEqual([]);
      expect(
        [...requested].filter(
          (name) => answered.has(name) && closedNodes(schemas[name], schemas, new Set()) > 0,
        ),
      ).toEqual([]);
      for (const copy of copies) {
        expect(requested.has(copy), copy).toBe(true);
        expect(closedNodes(schemas[copy], schemas, new Set()), copy).toBeGreaterThan(0);
        expect(closedNodes(schemas[copy.replace(/Input$/, '')], schemas, new Set()), copy).toBe(0);
      }
    });
  },
);

describe('the public OpenAPI document after a later release', () => {
  it('accepts a field a later release adds to every published example reply and its error data', async () => {
    const document = await buildPublicApiDocument();
    const compile = compiler(document);
    const examples = operationsOf(document).flatMap(({ operationId, responses }) =>
      Object.entries(responses ?? {}).flatMap(([status, response]) =>
        Object.entries(response.content ?? {}).flatMap(([type, media]) =>
          Object.entries(media.examples ?? {}).map(
            ([name, example]) =>
              [`${operationId} ${status} ${type} ${name}`, media.schema, example.value] as const,
          ),
        ),
      ),
    );
    const refused = examples.flatMap(([where, schema, value]) =>
      compile(schema)(withLaterField(value)) ? [] : [where],
    );
    expect(examples.filter(([where]) => / [45]\d\d /.test(where)).length).toBeGreaterThan(0);
    expect(refused).toEqual([]);
  });

  it('accepts on every problem details response a type the operation does not list yet, and holds a listed type to its own branch', async () => {
    const document = await buildPublicApiDocument();
    const schemas = document.components?.schemas ?? {};
    const compile = compiler(document);
    const checked = errorMedia(document, 'application/problem+json');
    const refused: string[] = [];
    const differing: string[] = [];
    for (const [where, schema] of checked) {
      const status = Number(where.split(' ').pop());
      const union = compile(schema);
      if (!union({ type: 'urn:openknowledge:error:a-later-problem', title: 'Refused', status }))
        refused.push(where);
      const listed = listedBranches(schema, schemas);
      const own = compile({ anyOf: listed });
      for (const type of listed.flatMap((branch) => literalsOf(branch, 'type', schemas))) {
        const answer = { type, title: 'Refused', status };
        if (union(answer) !== own(answer)) differing.push(`${where} ${type}`);
      }
    }
    for (const { operationId, responses = {} } of operationsOf(document)) {
      const problems = Object.values(responses).some(
        (response) => response.content?.['application/problem+json'] !== undefined,
      );
      const status = ['418', '422', '502', '507'].find((code) => !(code in responses));
      if (!problems || status === undefined) continue;
      const schema =
        responses[`${status.charAt(0)}XX`]?.content?.['application/problem+json']?.schema;
      const later = { type: 'urn:openknowledge:error:a-later-problem', title: 'Refused' };
      if (schema === undefined || !compile(schema)({ ...later, status: Number(status) }))
        refused.push(`${operationId} ${status}`);
    }
    expect(checked.length).toBeGreaterThan(50);
    expect(refused).toEqual([]);
    expect(differing).toEqual([]);
  });

  it('accepts in every open reply union a kind a later release adds, and holds a listed kind to its branch', async () => {
    const document = await buildPublicApiDocument();
    const schemas = document.components?.schemas ?? {};
    const compile = compiler(document);
    const unions = Object.entries(schemas).filter(
      ([, schema]) => isRecord(schema) && schema[OPEN_UNION_KEY] === true,
    );
    const refused: string[] = [];
    const differing: string[] = [];
    for (const [name, schema] of unions) {
      const union = compile(schema);
      const listed = listedBranches(schema, schemas);
      const own = compile({ anyOf: listed });
      const kinds = listed.flatMap((branch) => literalsOf(branch, 'kind', schemas));
      const shared = isRecord(schemas[`Unknown${name}`]) ? schemas[`Unknown${name}`] : {};
      const later = Object.fromEntries(
        Object.entries(isRecord(shared.properties) ? shared.properties : {}).map(([key, field]) => [
          key,
          sampleOf(field, schemas),
        ]),
      );
      if (!union({ ...later, kind: 'a_later_kind' })) refused.push(name);
      for (const kind of kinds)
        if (union({ kind }) !== own({ kind })) differing.push(`${name} ${kind}`);
    }
    expect(unions.map(([name]) => name)).toContain('NotificationSubject');
    expect(refused).toEqual([]);
    expect(differing).toEqual([]);
  });
});
