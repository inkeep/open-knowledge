import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod';
import { DescribedProblemDetailsSchema } from '../schemas/api/_envelope.ts';
import { RETRY_AFTER_HEADERS } from './guard-refusals.ts';
import { documentOperations } from './openapi-document-builders.ts';
import { OPEN_UNION_KEY } from './response-union.ts';

type JsonRecord = Record<string, unknown>;

const COMPONENT_REF = '#/components/schemas/';

const UNDEFINED_ERROR_REF = `${COMPONENT_REF}UndefinedError`;

const REQUEST_COPY_SUFFIX = 'Input';

const PROBLEM_MEDIA = 'application/problem+json';

const UNLISTED_PROBLEM = 'UnlistedProblem';

const UNLISTED_PROBLEM_REF = `${COMPONENT_REF}${UNLISTED_PROBLEM}`;

const UnlistedProblemSchema = DescribedProblemDetailsSchema.extend({
  type: DescribedProblemDetailsSchema.shape.type.meta({
    description: 'Error URN formed by appending the error name to `urn:openknowledge:error:`.',
  }),
}).meta({
  description:
    'A problem type this operation does not list, such as one a later release added. Use the HTTP status and `type` to handle it, and retry it only if the response includes `Retry-After`.',
});

const SCHEMA_MAPS: ReadonlySet<string> = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'dependentSchemas',
]);

const VALUE_KEYWORDS: ReadonlySet<string> = new Set([
  'const',
  'default',
  'enum',
  'example',
  'examples',
]);

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function eachNode(node: unknown, visit: (node: JsonRecord) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) eachNode(item, visit);
    return;
  }
  if (!isRecord(node)) return;
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (SCHEMA_MAPS.has(key) && isRecord(value)) {
      for (const child of Object.values(value)) eachNode(child, visit);
    } else if (!VALUE_KEYWORDS.has(key)) eachNode(value, visit);
  }
}

function componentNameOf(node: JsonRecord): string | undefined {
  const { $ref } = node;
  return typeof $ref === 'string' && $ref.startsWith(COMPONENT_REF)
    ? $ref.slice(COMPONENT_REF.length)
    : undefined;
}

function directReferences(node: unknown): Set<string> {
  const found = new Set<string>();
  eachNode(node, (child) => {
    const name = componentNameOf(child);
    if (name !== undefined) found.add(name);
  });
  return found;
}

function reachedComponents(
  roots: unknown,
  schemas: Readonly<Record<string, unknown>>,
): Set<string> {
  const reached = new Set<string>();
  const pending: unknown[] = [roots];
  while (pending.length > 0) {
    for (const name of directReferences(pending.pop())) {
      if (reached.has(name)) continue;
      if (!Object.hasOwn(schemas, name)) throw new Error(`No ${name} schema component`);
      reached.add(name);
      pending.push(schemas[name]);
    }
  }
  return reached;
}

function closesAnObject(node: unknown): boolean {
  let closed = false;
  eachNode(node, (child) => {
    if (child.additionalProperties === false) closed = true;
  });
  return closed;
}

function openObjects(node: unknown): void {
  eachNode(node, (child) => {
    if (child.additionalProperties === false) delete child.additionalProperties;
  });
}

function pointAtRequestCopies(node: unknown, copies: ReadonlyMap<string, string>): void {
  eachNode(node, (child) => {
    const name = componentNameOf(child);
    const copy = name === undefined ? undefined : copies.get(name);
    if (copy !== undefined) child.$ref = `${COMPONENT_REF}${copy}`;
  });
}

function sharedComponentsThatClose(
  shared: readonly string[],
  schemas: Readonly<Record<string, unknown>>,
): Set<string> {
  const closing = new Set(shared.filter((name) => closesAnObject(schemas[name])));
  for (let grew = true; grew; ) {
    grew = false;
    for (const name of shared)
      if (
        !closing.has(name) &&
        [...directReferences(schemas[name])].some((child) => closing.has(child))
      ) {
        closing.add(name);
        grew = true;
      }
  }
  return closing;
}

interface OperationParts {
  readonly requestBody?: unknown;
  readonly parameters?: unknown;
  readonly responses?: unknown;
}

export function openResponseObjects(
  paths: Record<string, unknown>,
  schemas: Record<string, unknown>,
): void {
  const operations = documentOperations({ paths }) as OperationParts[];
  const requests = operations.flatMap(({ requestBody, parameters }) => [requestBody, parameters]);
  const responses = operations.map(({ responses }) => responses);
  const requested = reachedComponents(requests, schemas);
  const answered = reachedComponents(responses, schemas);
  const closing = sharedComponentsThatClose(
    [...requested].filter((name) => answered.has(name)),
    schemas,
  );
  const copies = new Map([...closing].map((name) => [name, `${name}${REQUEST_COPY_SUFFIX}`]));
  for (const [name, copy] of copies) {
    const schema = structuredClone(schemas[name]);
    pointAtRequestCopies(schema, copies);
    if (Object.hasOwn(schemas, copy) && !isDeepStrictEqual(schemas[copy], schema))
      throw new Error(`The request form of ${name} collides with a different ${copy}`);
    schemas[copy] = schema;
  }
  pointAtRequestCopies(requests, copies);
  const requestOnly = new Set([
    ...[...requested].filter((name) => !answered.has(name)),
    ...copies.values(),
  ]);
  for (const name of requestOnly) pointAtRequestCopies(schemas[name], copies);
  openObjects(responses);
  for (const [name, schema] of Object.entries(schemas))
    if (!requestOnly.has(name)) openObjects(schema);
}

function resolvedNode(node: unknown, schemas: Readonly<Record<string, unknown>>): unknown {
  let current = node;
  for (const seen = new Set<string>(); isRecord(current); ) {
    const name = componentNameOf(current);
    if (name === undefined || seen.has(name)) return current;
    seen.add(name);
    current = schemas[name];
  }
  return current;
}

function branchesOf(node: unknown): unknown[] | undefined {
  if (!isRecord(node)) return undefined;
  const branches = node.oneOf ?? node.anyOf;
  return Array.isArray(branches) ? branches : undefined;
}

function literalsOf(
  node: unknown,
  property: string,
  schemas: Readonly<Record<string, unknown>>,
  where: string,
): string[] {
  const schema = resolvedNode(node, schemas);
  const branches = branchesOf(schema);
  if (branches !== undefined)
    return branches.flatMap((branch) => literalsOf(branch, property, schemas, where));
  const value =
    isRecord(schema) && isRecord(schema.properties) ? schema.properties[property] : undefined;
  if (isRecord(value) && typeof value.const === 'string') return [value.const];
  if (
    isRecord(value) &&
    Array.isArray(value.enum) &&
    value.enum.every((item) => typeof item === 'string')
  )
    return value.enum;
  throw new Error(`${where} has a branch whose ${property} is not a set of literals`);
}

function excluding(ref: string, listed: JsonRecord, required: readonly string[]): JsonRecord {
  return { allOf: [{ $ref: ref }, { not: { required: [...required], properties: listed } }] };
}

function unlistedErrorBranch(listedCodes: readonly string[]): JsonRecord {
  return excluding(
    UNDEFINED_ERROR_REF,
    { defined: { const: true }, code: { enum: [...new Set(listedCodes)] } },
    ['defined', 'code'],
  );
}

const UNLISTED_ERROR_DESCRIPTION =
  'An error this operation does not list, such as a code a later release added. A code the operation lists always matches its own schema.';

const UNLISTED_PROBLEM_TYPE_DESCRIPTION =
  'A problem type this operation does not list, such as one a later release added. A type the operation lists always matches its own schema.';

const PROBLEM_CHOICE_DESCRIPTION =
  'Check `type` for the cause and `detail` for an explanation. A type this operation does not list is one a later release added.';

function hoisted(
  schemas: Record<string, unknown>,
  prefix: string,
  schema: JsonRecord,
  description: string,
): JsonRecord {
  const digest = createHash('sha256').update(JSON.stringify(schema)).digest('hex').slice(0, 6);
  const name = `${prefix}_${digest}`;
  const component = { ...schema, description };
  if (Object.hasOwn(schemas, name) && !isDeepStrictEqual(schemas[name], component))
    throw new Error(`Two different fallbacks share the component name ${name}`);
  schemas[name] = component;
  return { $ref: `${COMPONENT_REF}${name}` };
}

function isPlainRef(node: unknown, ref: string): boolean {
  return isRecord(node) && node.$ref === ref && Object.keys(node).length === 1;
}

export function acceptUnlistedErrors(
  paths: Record<string, unknown>,
  schemas: Record<string, unknown>,
): void {
  const operations = documentOperations({ paths }) as OperationParts[];
  const roots = [operations.map(({ responses }) => responses), Object.values(schemas)];
  eachNode(roots, (node) => {
    const branches = branchesOf(node);
    if (branches === undefined || !isPlainRef(branches.at(-1), UNDEFINED_ERROR_REF)) return;
    const listed = branches.slice(0, -1);
    if (listed.length === 0) return;
    branches[branches.length - 1] = hoisted(
      schemas,
      'UnlistedError',
      unlistedErrorBranch(
        listed.flatMap((branch) => literalsOf(branch, 'code', schemas, 'An error response')),
      ),
      UNLISTED_ERROR_DESCRIPTION,
    );
  });
}

export function closeErrorEnvelopes(schemas: Record<string, unknown>): void {
  for (const schema of Object.values(schemas)) {
    const properties = isRecord(schema) && isRecord(schema.properties) ? schema.properties : {};
    if (isRecord(schema) && ['defined', 'code', 'message'].every((key) => key in properties))
      schema.additionalProperties = false;
  }
}

function unlistedProblemSchema(): unknown {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(UnlistedProblemSchema, { io: 'output' });
  return schema;
}

function problemMediaOf(response: unknown): JsonRecord | undefined {
  const media =
    isRecord(response) && isRecord(response.content) ? response.content[PROBLEM_MEDIA] : undefined;
  return isRecord(media) && isRecord(media.schema) ? media : undefined;
}

export function acceptUnlistedProblems(
  paths: Record<string, unknown>,
  schemas: Record<string, unknown>,
): void {
  let listed = false;
  const extended = new Set<string>();
  for (const { responses } of documentOperations({ paths }) as OperationParts[]) {
    if (!isRecord(responses)) continue;
    for (const [status, response] of Object.entries(responses)) {
      const media = problemMediaOf(response);
      if (!/^[45]\d\d$/.test(status) || media === undefined) continue;
      listed = true;
      const name = componentNameOf(media.schema as JsonRecord);
      const component = name === undefined ? media.schema : schemas[name];
      const branches = branchesOf(component);
      if (name !== undefined && branches !== undefined && extended.has(name)) continue;
      const types = literalsOf(component, 'type', schemas, `The ${status} problem response`);
      const unlisted = hoisted(
        schemas,
        'UnlistedProblem',
        excluding(UNLISTED_PROBLEM_REF, { type: { enum: [...new Set(types)] } }, ['type']),
        UNLISTED_PROBLEM_TYPE_DESCRIPTION,
      );
      if (branches !== undefined) {
        branches.push(unlisted);
        if (name !== undefined) extended.add(name);
      } else if (name === undefined) media.schema = { anyOf: [media.schema, unlisted] };
      else {
        const wrapper = `${name}OrUnlistedProblem`;
        schemas[wrapper] = {
          anyOf: [{ $ref: `${COMPONENT_REF}${name}` }, unlisted],
          description: PROBLEM_CHOICE_DESCRIPTION,
        };
        media.schema = { $ref: `${COMPONENT_REF}${wrapper}` };
      }
    }
  }
  if (listed) schemas[UNLISTED_PROBLEM] = unlistedProblemSchema();
}

const UNLISTED_STATUS_DESCRIPTION =
  'An error at a status this operation does not list, such as one a later release added. Handle it by its HTTP status and retry only after `Retry-After`.';

export function acceptUnlistedStatuses(paths: Record<string, unknown>): void {
  for (const operation of documentOperations({ paths }) as OperationParts[]) {
    const { responses } = operation;
    if (!isRecord(responses)) continue;
    const media = new Set<string>();
    for (const [status, response] of Object.entries(responses))
      if (/^[45]\d\d$/.test(status) && isRecord(response) && isRecord(response.content))
        for (const type of Object.keys(response.content)) media.add(type);
    const content: JsonRecord = {};
    if (media.has('application/json'))
      content['application/json'] = { schema: { $ref: UNDEFINED_ERROR_REF } };
    if (media.has(PROBLEM_MEDIA))
      content[PROBLEM_MEDIA] = { schema: { $ref: UNLISTED_PROBLEM_REF } };
    if (Object.keys(content).length === 0) continue;
    for (const range of ['4XX', '5XX'])
      if (!Object.hasOwn(responses, range))
        responses[range] = {
          description: UNLISTED_STATUS_DESCRIPTION,
          headers: structuredClone(RETRY_AFTER_HEADERS),
          content: structuredClone(content),
        };
  }
}

const UNKNOWN_KIND_DESCRIPTION =
  'An object of a kind this document does not list yet, with the fields every listed kind carries. Keep it, and handle it as unknown.';

function leafObjects(node: unknown, schemas: Readonly<Record<string, unknown>>): JsonRecord[] {
  const schema = resolvedNode(node, schemas);
  const branches = branchesOf(schema);
  if (branches !== undefined) return branches.flatMap((branch) => leafObjects(branch, schemas));
  return isRecord(schema) ? [schema] : [];
}

function unknownKindSchema(
  name: string,
  union: JsonRecord,
  schemas: Readonly<Record<string, unknown>>,
): JsonRecord {
  const leaves = leafObjects(union, schemas);
  const kinds = [...new Set(literalsOf(union, 'kind', schemas, `The open union ${name}`))];
  const propertiesOf = (leaf: JsonRecord) => (isRecord(leaf.properties) ? leaf.properties : {});
  const requiredOf = (leaf: JsonRecord) => (Array.isArray(leaf.required) ? leaf.required : []);
  const [first, ...rest] = leaves;
  const common = Object.entries(first === undefined ? {} : propertiesOf(first)).filter(
    ([key, value]) =>
      key !== 'kind' && rest.every((leaf) => isDeepStrictEqual(propertiesOf(leaf)[key], value)),
  );
  const shared = new Set(common.map(([key]) => key));
  const required = (first === undefined ? [] : requiredOf(first)).filter(
    (key) => shared.has(key) && rest.every((leaf) => requiredOf(leaf).includes(key)),
  );
  return {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        not: { enum: kinds },
        description: 'A kind a later release added.',
      },
      ...Object.fromEntries(common),
    },
    required: ['kind', ...required],
    description: UNKNOWN_KIND_DESCRIPTION,
  };
}

export function acceptUnknownKinds(
  paths: Record<string, unknown>,
  schemas: Record<string, unknown>,
): void {
  const operations = documentOperations({ paths }) as OperationParts[];
  const requested = reachedComponents(
    operations.flatMap(({ requestBody, parameters }) => [requestBody, parameters]),
    schemas,
  );
  for (const [name, schema] of Object.entries(schemas)) {
    const branches = branchesOf(schema);
    if (!isRecord(schema) || schema[OPEN_UNION_KEY] !== true || branches === undefined) continue;
    if (requested.has(name)) throw new Error(`The open union ${name} is part of a request`);
    const unknown = `Unknown${name}`;
    if (Object.hasOwn(schemas, unknown)) throw new Error(`${unknown} is already a component`);
    schemas[unknown] = unknownKindSchema(name, schema, schemas);
    branches.push({ $ref: `${COMPONENT_REF}${unknown}` });
  }
}
