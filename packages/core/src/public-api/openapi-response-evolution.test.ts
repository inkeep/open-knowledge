import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { CommentTargetSchema } from '../comments/v1-contract.ts';
import { buildLocalApiDocument } from '../local-api/openapi-document.ts';
import { FolderSyncGuardResourceSchema } from './families/folder-sync.ts';
import { buildPublicApiDocument } from './openapi-document.ts';
import { documentOperations, shareRepeatedComponents } from './openapi-document-builders.ts';
import { acceptUnknownKinds, acceptUnlistedErrors } from './openapi-response-evolution.ts';
import { OPEN_UNION_KEY } from './response-union.ts';

type JsonRecord = Record<string, unknown>;

it.each(['oneOf', 'anyOf'])(
  'shares %s error responses even when the listed codes arrive in reverse order',
  (keyword) => {
    const operation = (operationId: string, ...models: string[]) => ({
      operationId,
      responses: {
        503: {
          description: 'Service unavailable',
          content: {
            'application/json': {
              schema: {
                [keyword]: [...models, 'ErrorBody'].map((model) => ({
                  $ref: `#/components/schemas/${model}`,
                })),
              },
            },
          },
        },
      },
    });
    const paths = {
      '/a': { get: operation('a', 'MembershipPending', 'BrainActionStale') },
      '/b': { get: operation('b', 'BrainActionStale', 'MembershipPending') },
    };
    acceptUnlistedErrors(paths, {
      MembershipPending: { properties: { code: { const: 'MEMBERSHIP_PENDING' } } },
      BrainActionStale: { properties: { code: { const: 'BRAIN_ACTION_STALE' } } },
    });
    const shared = shareRepeatedComponents({ paths });
    const ref = { $ref: '#/components/responses/BrainActionStaleOrMembershipPending' };
    expect(shared.paths['/a'].get.responses[503]).toEqual(ref);
    expect(shared.paths['/b'].get.responses[503]).toEqual(ref);
  },
);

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

let publishedDocument: ReturnType<typeof buildPublicApiDocument> | undefined;

async function freshPublicApiDocument() {
  publishedDocument ??= buildPublicApiDocument();
  return structuredClone(await publishedDocument);
}

const DOCUMENTS = [
  ['public', freshPublicApiDocument, ['TextCommentTargetInput', 'PropertyCommentTargetInput']],
  ['local', buildLocalApiDocument, []],
] as const;

const INLINE_WARNINGS = {
  type: 'object',
  properties: {
    warnings: {
      type: 'array',
      minItems: 1,
      items: { $ref: '#/components/schemas/Warning' },
      description: expect.any(String),
    },
  },
};

const LATER_CAUSE = {
  code: 'A_LATER_CAUSE',
  message: 'Refused',
  data: { addedByALaterRelease: 'value' },
};

const UNLISTED_ERROR = { code: 'AN_UNLISTED_ERROR', message: 'Refused' };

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

function openUnionsIn(document: Document): [string, JsonRecord][] {
  const found: [string, JsonRecord][] = [];
  const visit = (node: unknown, at: string): void => {
    if (Array.isArray(node)) {
      for (const [index, item] of node.entries()) visit(item, `${at}/${index}`);
      return;
    }
    if (!isRecord(node)) return;
    if (node[OPEN_UNION_KEY] === true) found.push([at, node]);
    for (const [key, value] of Object.entries(node)) visit(value, `${at}/${key}`);
  };
  visit(document.paths, '#/paths');
  visit(document.components?.schemas, '#/components/schemas');
  return found;
}

function listedBranches(schema: unknown, schemas: Record<string, unknown>): unknown[] {
  const union = resolved(schema, schemas);
  const branches = isRecord(union) ? (union.oneOf ?? union.anyOf) : undefined;
  return (Array.isArray(branches) ? branches : []).filter((branch) => !isCatchAll(branch));
}

function isCatchAll(branch: unknown): boolean {
  if (catchAllsIn(branch)[0] === branch) return true;
  const name =
    isRecord(branch) && typeof branch.$ref === 'string' ? (branch.$ref.split('/').pop() ?? '') : '';
  return name === 'ErrorBody' || name.startsWith('Unknown');
}

function literalsOf(branch: unknown, property: string, schemas: Record<string, unknown>): string[] {
  const node = resolved(branch, schemas);
  if (isRecord(node) && Array.isArray(node.allOf)) {
    const [first = [], ...rest] = node.allOf
      .map((member) => literalsOf(member, property, schemas))
      .filter((literals) => literals.length > 0);
    return first.filter((literal) => rest.every((literals) => literals.includes(literal)));
  }
  const value = isRecord(node) && isRecord(node.properties) ? node.properties[property] : undefined;
  if (isRecord(value) && typeof value.const === 'string') return [value.const];
  return isRecord(value) && Array.isArray(value.enum) ? value.enum.map(String) : [];
}

function closedNodes(node: unknown, schemas: Record<string, unknown>, seen: Set<string>): number {
  if (Array.isArray(node))
    return node.reduce<number>((sum, item) => sum + closedNodes(item, schemas, seen), 0);
  if (!isRecord(node)) return 0;
  const properties = isRecord(node.properties) ? node.properties : {};
  const envelope = 'code' in properties && 'message' in properties;
  let closed =
    (node.additionalProperties === false || node.unevaluatedProperties === false) && !envelope
      ? 1
      : 0;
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
  if (field.type === 'array')
    return Array.from({ length: typeof field.minItems === 'number' ? field.minItems : 0 }, () =>
      sampleOf(field.items, schemas),
    );
  if (field.type === 'boolean') return false;
  if (field.type === 'null') return null;
  if (field.type === 'integer' || field.type === 'number')
    return typeof field.minimum === 'number' ? field.minimum : 0;
  if (field.pattern === '^[^:.]+[.:][0-9]+$') return 'revision:1';
  if (typeof field.pattern === 'string' && field.pattern.startsWith('^saved-'))
    return 'saved-notes';
  if (field.format === 'uuid') return 'a6cc36e2-99b5-4a5b-8acc-886b857d3a57';
  if (field.pattern === '^sha256:[0-9a-f]{64}$') return `sha256:${'0'.repeat(64)}`;
  if (typeof field.pattern === 'string' && field.pattern.startsWith('^"')) return '"revision"';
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
  if ('code' in value && 'message' in value)
    return isRecord(value.data)
      ? { ...value, data: { ...value.data, addedByALaterRelease: 'value' } }
      : value;
  return { ...value, addedByALaterRelease: 'value' };
}

it.each(DOCUMENTS)(
  'publishes the %s API as 1.0.0 without a pre-release disclaimer',
  async (_, build) => {
    const { info, tags } = await build();
    expect.soft(info.version).toBe('1.0.0');
    const overview = [info.description, ...(tags ?? []).map((tag) => tag.description)].join('\n');
    expect(overview).not.toMatch(
      /change without notice|after general release|reaches general availability/i,
    );
  },
);

it('documents the Cloud notice periods and when the guarantees start', async () => {
  const { tags } = await freshPublicApiDocument();
  const guide = tags?.find((tag) => tag.name === 'Stability')?.description;
  expect(guide).toContain('first stable release of OpenKnowledge 1.x');
  expect(guide).toContain('14 days for beta and 90 days for stable');
});

describe.each(DOCUMENTS)(
  'the %s OpenAPI document after a later release',
  (_name, build, distinctInputs) => {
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
            { code, message: 'Refused' },
            { code, message: 'Refused', data: {} },
          ]) {
            if (!own(answer)) heldToData += 1;
            if (union(answer) !== own(answer)) differing.push(`${where} ${code}`);
          }
      }
      expect(heldToData).toBeGreaterThan(0);
      expect(differing).toEqual([]);
    });

    it('leaves every error branch that narrows a shared model untitled', async () => {
      const document = await build();
      const schemas = document.components?.schemas ?? {};
      let narrowing = 0;
      const titled: string[] = [];
      for (const type of ['application/json', 'application/problem+json'])
        for (const [where, schema] of errorMedia(document, type))
          for (const branch of listedBranches(schema, schemas)) {
            const [model] = isRecord(branch) && Array.isArray(branch.allOf) ? branch.allOf : [];
            if (!isRecord(model) || typeof model.$ref !== 'string') continue;
            narrowing += 1;
            if (isRecord(branch) && 'title' in branch) titled.push(where);
          }
      expect(narrowing).toBeGreaterThan(0);
      expect(titled).toEqual([]);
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

    it('publishes only distinct input models and composes warnings inline', async () => {
      const document = await build();
      const schemas = document.components?.schemas ?? {};
      expect(
        Object.keys(schemas).filter(
          (name) =>
            /(?:Input|Output)$/.test(name) &&
            Object.hasOwn(schemas, name.replace(/(?:Input|Output)$/, '')),
        ),
      ).toEqual(distinctInputs);
      expect(schemas).toHaveProperty('Warning');
      expect(schemas).not.toHaveProperty('Warnings');
      expect(schemas).not.toHaveProperty('WithWarnings');
      const composed = operationsOf(document).flatMap(({ operationId, responses }) =>
        Object.entries(responses ?? {}).flatMap(([status, response]) => {
          const schema = response.content?.['application/json']?.schema;
          const extra =
            isRecord(schema) && Array.isArray(schema.allOf) ? schema.allOf[1] : undefined;
          return isRecord(extra) && isRecord(extra.properties) && 'warnings' in extra.properties
            ? [[`${operationId} ${status}`, schema] as const]
            : [];
        }),
      );
      expect(composed.length).toBeGreaterThan(0);
      for (const [where, schema] of composed)
        expect(schema, where).toEqual({
          allOf: [
            { $ref: expect.stringMatching(/^#\/components\/schemas\/\w+$/) },
            INLINE_WARNINGS,
          ],
        });
    });

    it('lists the codes an error reply carries without fields in `data` on one untitled ErrorBody branch, each with its description', async () => {
      const document = await build();
      const schemas = document.components?.schemas ?? {};
      const withoutData = (schema: unknown) => {
        const properties = isRecord(schema) && isRecord(schema.properties) ? schema.properties : {};
        const { code, data } = properties;
        return (
          isRecord(code) &&
          typeof code.const === 'string' &&
          (data === undefined ||
            (isRecord(data) && Object.keys(data).every((key) => key === 'description')))
        );
      };
      expect(Object.keys(schemas).filter((name) => withoutData(schemas[name]))).toEqual([]);
      expect(schemas.ErrorBody).toMatchObject({ properties: { code: { type: 'string' } } });
      expect(schemas).not.toHaveProperty('UndefinedError');
      let listedCodes = 0;
      for (const [where, schema] of errorMedia(document, 'application/json')) {
        const union = resolved(schema, schemas);
        const branches = isRecord(union) ? (union.oneOf ?? union.anyOf) : undefined;
        const listed = (Array.isArray(branches) ? branches : []).filter((branch) => {
          const [model, narrowing] =
            isRecord(branch) && Array.isArray(branch.allOf) ? branch.allOf : [];
          return (
            isRecord(model) &&
            model.$ref === '#/components/schemas/ErrorBody' &&
            isRecord(narrowing) &&
            isRecord(narrowing.properties) &&
            isRecord(narrowing.properties.code) &&
            Array.isArray(narrowing.properties.code.enum)
          );
        });
        expect(listed.length, where).toBeLessThanOrEqual(1);
        for (const branch of listed) {
          expect(branch, where).not.toHaveProperty('title');
          const codes = literalsOf(branch, 'code', schemas);
          const narrowing = isRecord(branch) && Array.isArray(branch.allOf) ? branch.allOf[1] : {};
          const code =
            isRecord(narrowing) && isRecord(narrowing.properties) ? narrowing.properties.code : {};
          const descriptions = isRecord(code) ? code['x-enumDescriptions'] : undefined;
          expect(codes.length, where).toBeGreaterThan(0);
          expect(Object.keys(isRecord(descriptions) ? descriptions : {}), where).toEqual(codes);
          expect(
            Object.values(isRecord(descriptions) ? descriptions : {}).every(
              (text) => typeof text === 'string' && text.length > 0,
            ),
            where,
          ).toBe(true);
          listedCodes += codes.length;
        }
      }
      expect(listedCodes).toBeGreaterThan(50);
    });

    it('keeps the error envelope to the three fields clients read', async () => {
      const document = await build();
      const compile = compiler(document);
      const accepted = errorMedia(document, 'application/json').flatMap(([where, schema]) =>
        compile(schema)({ ...LATER_CAUSE, addedByALaterRelease: 'value' }) ? [where] : [],
      );
      expect(accepted).toEqual([]);
    });

    it('closes no object a reply can carry beyond the error envelope, and keeps request-only objects closed', async () => {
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
      for (const copy of distinctInputs) {
        expect(requested.has(copy), copy).toBe(true);
        expect(closedNodes(schemas[copy], schemas, new Set()), copy).toBeGreaterThan(0);
        expect(closedNodes(schemas[copy.replace(/Input$/, '')], schemas, new Set()), copy).toBe(0);
      }
    });
  },
);

it('names a shared unknown kind after the shortest union regardless of registration order', () => {
  const union = () => ({
    [OPEN_UNION_KEY]: true,
    oneOf: [{ type: 'object', properties: { kind: { const: 'known' } } }],
  });
  for (const names of [
    ['AcceptedInvite', 'Invite'],
    ['Invite', 'AcceptedInvite'],
  ]) {
    const schemas = Object.fromEntries(names.map((name) => [name, union()]));
    acceptUnknownKinds({}, schemas);
    expect(schemas).not.toHaveProperty('UnknownAcceptedInvite');
    for (const name of names)
      expect(schemas[name]?.oneOf.at(-1)).toEqual({ $ref: '#/components/schemas/UnknownInvite' });
  }
});

it('keeps runtime inputs strict where requests share open response models', async () => {
  const document = await freshPublicApiDocument();
  const compile = compiler(document);
  const schemas = document.components?.schemas ?? {};
  expect(schemas.FolderSyncGuard).toMatchObject({
    additionalProperties: false,
    properties: { resource: { $ref: '#/components/schemas/FolderSyncGuardResource' } },
  });
  const parent = { kind: 'root' };
  const path = { kind: 'path', path: 'notes.md', parent };
  const extra = { ...path, parent: withLaterField(parent) };
  expect(FolderSyncGuardResourceSchema.safeParse(path).success).toBe(true);
  expect(FolderSyncGuardResourceSchema.safeParse(extra).success).toBe(false);
  expect(compile(schemas.FolderSyncGuardResource)(extra)).toBe(true);
  const target = { kind: 'document', extra: true };
  expect(CommentTargetSchema.safeParse(target).success).toBe(false);
  expect(compile(schemas.DocumentCommentTarget)(target)).toBe(true);
});

describe('the public OpenAPI document’s HTTP error codes', () => {
  it('narrow NOT_FOUND per operation to the resources it can miss, keep `data` required where it was and accept details that carry only the type', async () => {
    const document = await freshPublicApiDocument();
    const compile = compiler(document);
    const notFound = (operationId: string) => {
      const operation = operationsOf(document).find((each) => each.operationId === operationId);
      const schema = operation?.responses?.['404']?.content?.['application/json']?.schema;
      if (schema === undefined) throw new Error(`${operationId} has no 404 JSON reply`);
      return Object.assign(compile(schema), { declared: JSON.stringify(schema) });
    };
    const refusal = (data?: unknown) => ({
      code: 'NOT_FOUND',
      message: 'Not found',
      ...(data === undefined ? {} : { data }),
    });
    const type = 'urn:openknowledge:error:folder-not-found';
    const folder = notFound('brains_folders_get');
    expect(folder(refusal({ resource: 'folder', type }))).toBe(true);
    expect(folder(refusal({ type }))).toBe(true);
    expect(folder(refusal())).toBe(false);
    expect(folder.declared).toContain('"x-extensible-enum":["folder","brain"]');
    const workspace = notFound('workspaces_get');
    expect(workspace(refusal({ resource: 'workspace' }))).toBe(true);
    expect(workspace(refusal())).toBe(true);
    expect(workspace.declared).toContain('"x-extensible-enum":["workspace"]');
  });
});

describe('the public OpenAPI document’s replies that carry warnings', () => {
  it('publishes future matches on upload creation while keeping 201 for reservations', async () => {
    const document = await freshPublicApiDocument();
    const create = operationsOf(document).find(
      (entry) => entry.operationId === 'brains_uploads_create',
    );
    expect(create?.responses?.['200']?.content?.['application/json']?.schema).toEqual({
      $ref: '#/components/schemas/UploadExisting',
    });
    const existing = compiler(document)({ $ref: '#/components/schemas/UploadExisting' });
    const fields = { requestId: null, pageUrl: null };
    expect(existing({ ...fields, kind: 'upload' })).toBe(false);
    expect(existing({ ...fields, kind: 'existing_video' })).toBe(true);
    expect(document.components?.schemas?.UploadExisting).toMatchObject({
      [OPEN_UNION_KEY]: true,
      oneOf: ['UploadExistingAsset', 'UploadExistingDocument', 'UnknownUploadExisting'].map(
        (model) => ({ $ref: `#/components/schemas/${model}` }),
      ),
    });
    expect(create?.responses?.['201']?.content?.['application/json']?.schema).toEqual({
      $ref: '#/components/schemas/UploadCreated',
    });
  });

  it('composes execution warnings with the applied and refused outcomes only', async () => {
    const document = await freshPublicApiDocument();
    expect(document.components?.schemas?.FolderSyncOperationResult).toEqual({
      description: expect.any(String),
      [OPEN_UNION_KEY]: true,
      oneOf: [
        ...['FolderSyncAppliedOperationOutcome', 'FolderSyncRefusedOperationOutcome'].map(
          (model) => ({ allOf: [{ $ref: `#/components/schemas/${model}` }, INLINE_WARNINGS] }),
        ),
        { $ref: '#/components/schemas/UnknownFolderSyncOperationResult' },
      ],
    });
  });

  it('composes optional warnings with both import branches', async () => {
    const document = await freshPublicApiDocument();
    expect(document.components?.schemas?.ImportedFileItem).toMatchObject({
      [OPEN_UNION_KEY]: true,
      oneOf: ['Document', 'UploadedAsset', 'UnknownImportedFileItem'].map((model) => ({
        $ref: `#/components/schemas/${model}`,
      })),
    });
    expect(document.components?.schemas?.ImportedFile).toEqual({
      description: expect.any(String),
      allOf: [{ $ref: '#/components/schemas/ImportedFileItem' }, INLINE_WARNINGS],
    });
  });

  it('holds `warnings` to its model only on a reply that carries them, not where the same record is read', async () => {
    const document = await freshPublicApiDocument();
    const compile = compiler(document);
    const operations = new Map(
      operationsOf(document).map((operation) => [operation.operationId, operation]),
    );
    const media = (operationId: string, status: string) => {
      const found = operations.get(operationId)?.responses?.[status]?.content?.['application/json'];
      if (found === undefined) throw new Error(`No ${operationId} ${status} JSON reply`);
      return found;
    };
    const created = media('brains_comments_create', '201');
    const thread = created.examples?.default?.value;
    if (!isRecord(thread)) throw new Error('brains_comments_create has no example thread');
    const writeReply = compile(created.schema);
    const readReply = compile(media('brains_comments_get', '200').schema);
    const warned = {
      ...thread,
      warnings: [{ code: 'capacity_near_full', detail: 'Nearly full.' }],
    };
    const malformed = { ...thread, warnings: 'nearly full' };
    expect(writeReply(thread)).toBe(true);
    expect(writeReply(warned)).toBe(true);
    expect(writeReply(malformed)).toBe(false);
    expect(readReply(thread)).toBe(true);
    expect(readReply(malformed)).toBe(true);
  });
});

describe('the public OpenAPI document after a later release', () => {
  it('accepts a field a later release adds to every published example reply and its error data', async () => {
    const document = await freshPublicApiDocument();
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

  it('keeps orphan fields specific to orphan hints when a later document edit hint appears', async () => {
    const hint = compiler(await buildPublicApiDocument())({
      $ref: '#/components/schemas/DocumentEditHint',
    });
    expect(hint({ kind: 'redirect', target: 'notes.md' })).toBe(true);
    expect(hint({ kind: 'orphan' })).toBe(false);
    expect(hint({ kind: 'orphan', message: 'Add a link', candidates: [] })).toBe(true);
  });

  it('requires an ID for a later brain kind even when local and cloud IDs have different limits', async () => {
    const brain = compiler(await freshPublicApiDocument())({ $ref: '#/components/schemas/Brain' });
    const later = { kind: 'a_later_kind', name: 'Notes' };
    expect(brain({ ...later, id: 'brain_1' })).toBe(true);
    expect(brain(later)).toBe(false);
  });

  it.each([
    ['DeletedSettingsTheme', freshPublicApiDocument],
    ['LocalSettingsThemeDeleted', buildLocalApiDocument],
  ] as const)('requires the deleted theme ID for a later kind of %s', async (name, build) => {
    const accepts = compiler(await build())({ $ref: `#/components/schemas/${name}` });
    const receipt = { kind: 'archived', createdAt: '2026-12-14T00:00:00.000Z' };
    expect(accepts({ ...receipt, id: 'saved-notes' })).toBe(true);
    expect(accepts(receipt)).toBe(false);
  });

  it('requires the ID, path and creation time of a file of a later kind', async () => {
    const document = await freshPublicApiDocument();
    const file = compiler(document)({ $ref: '#/components/schemas/FileEntry' });
    const kind = 'a_later_kind';
    const id = 'entry_1';
    const path = 'guides/setup';
    const createdAt = '2026-12-14T00:00:00.000Z';
    expect(file({ kind, id, path, createdAt })).toBe(true);
    expect(file({ kind, path, createdAt })).toBe(false);
    expect(file({ kind, id, createdAt })).toBe(false);
    expect(file({ kind, id, path })).toBe(false);
  });

  it('accepts in every open reply union a kind a later release adds, and holds a listed kind to its branch', async () => {
    const document = await freshPublicApiDocument();
    const schemas = document.components?.schemas ?? {};
    expect(schemas.UnknownSearchItem?.required).not.toContain('id');
    expect(schemas.UnknownBrain?.required).toContain('id');
    const compile = compiler(document);
    const unions = openUnionsIn(document);
    const refused: string[] = [];
    const listedKindsAcceptedByCatchAll: string[] = [];
    for (const [name, schema] of unions) {
      const union = compile(schema);
      const listed = listedBranches(schema, schemas);
      const kinds = listed.flatMap((branch) => literalsOf(branch, 'kind', schemas));
      const branches = schema.oneOf ?? schema.anyOf;
      const fallback = resolved(
        (Array.isArray(branches) ? branches : []).find(isCatchAll),
        schemas,
      );
      const shared = isRecord(fallback) ? fallback : {};
      const later = Object.fromEntries(
        Object.entries(isRecord(shared.properties) ? shared.properties : {}).map(([key, field]) => [
          key,
          sampleOf(field, schemas),
        ]),
      );
      const acceptsUnknown = compile(shared);
      if (!union({ ...later, kind: 'a_later_kind' })) refused.push(name);
      for (const kind of kinds)
        if (acceptsUnknown({ ...later, kind }))
          listedKindsAcceptedByCatchAll.push(`${name} ${kind}`);
    }
    expect(unions.map(([name]) => name)).toContain('#/components/schemas/NotificationSubject');
    expect(refused).toEqual([]);
    expect(listedKindsAcceptedByCatchAll).toEqual([]);
  });
});
