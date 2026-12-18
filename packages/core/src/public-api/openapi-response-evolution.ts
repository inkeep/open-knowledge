import { isDeepStrictEqual } from 'node:util';
import { canonicalJson } from '../openapi-components.ts';
import { PUBLIC_API_ERROR_STATUS_MAP } from './error-codes.ts';
import { RETRY_AFTER_HEADERS } from './guard-refusals.ts';
import { documentOperations } from './openapi-document-builders.ts';
import { eachSchemaNode as eachNode, isRecord } from './openapi-error-lists.ts';
import {
  COMPONENT_SCHEMA_REF,
  ERROR_BODY_REF,
  UNLISTED_ERROR_DESCRIPTION,
  UNLISTED_STATUS_DESCRIPTION,
  UNLISTED_STATUS_RANGES,
} from './openapi-unlisted.ts';
import { OPEN_ENUM_KEY } from './response-enum.ts';
import { OPEN_UNION_KEY } from './response-union.ts';

type JsonRecord = Record<string, unknown>;

function componentNameOf(node: JsonRecord): string | undefined {
  const { $ref } = node;
  return typeof $ref === 'string' && $ref.startsWith(COMPONENT_SCHEMA_REF)
    ? $ref.slice(COMPONENT_SCHEMA_REF.length)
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

export function reachedComponents(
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

function openObjects(node: unknown): void {
  eachNode(node, (child) => {
    if (child.additionalProperties === false) delete child.additionalProperties;
  });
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
  openObjects(responses);
  for (const [name, schema] of Object.entries(schemas))
    if (answered.has(name) || !requested.has(name)) openObjects(schema);
  foldIdenticalDirectionTwins(paths, schemas);
}

const DIRECTION_SUFFIXES = ['Input', 'Output'] as const;

function referencesTo(roots: unknown, name: string): JsonRecord[] {
  const found: JsonRecord[] = [];
  eachNode(roots, (node) => {
    if (componentNameOf(node) === name) found.push(node);
  });
  return found;
}

function twinBaseOf(name: string, schemas: Readonly<Record<string, unknown>>): string | undefined {
  const suffix = DIRECTION_SUFFIXES.find((candidate) => name.endsWith(candidate));
  const base = suffix === undefined ? undefined : name.slice(0, -suffix.length);
  return base !== undefined && Object.hasOwn(schemas, base) ? base : undefined;
}

function foldIdenticalDirectionTwins(
  paths: Record<string, unknown>,
  schemas: Record<string, unknown>,
): void {
  for (const name of Object.keys(schemas)) {
    const base = twinBaseOf(name, schemas);
    if (base === undefined || !isDeepStrictEqual(schemas[name], schemas[base])) continue;
    for (const node of referencesTo([paths, schemas], name))
      node.$ref = `${COMPONENT_SCHEMA_REF}${base}`;
    delete schemas[name];
  }
}

interface AddedProperty {
  readonly key: string;
  readonly schema: unknown;
}

function addedProperty(extended: unknown, plain: unknown): AddedProperty | undefined {
  if (!isRecord(extended) || !isRecord(plain)) return undefined;
  const { properties } = extended;
  if (!isRecord(properties) || !isRecord(plain.properties)) return undefined;
  const plainKeys = plain.properties;
  const added = Object.keys(properties).filter((key) => !Object.hasOwn(plainKeys, key));
  const [key] = added;
  if (key === undefined || added.length > 1) return undefined;
  if (Array.isArray(extended.required) && extended.required.includes(key)) return undefined;
  const { [key]: schema, ...rest } = properties;
  return isDeepStrictEqual({ ...extended, properties: rest }, plain) ? { key, schema } : undefined;
}

function addedToEveryBranch(
  extended: unknown,
  plain: unknown,
  schemas: Readonly<Record<string, unknown>>,
): AddedProperty | undefined {
  const extendedBranches = branchesOf(extended);
  const plainBranches = branchesOf(plain);
  if (!isRecord(extended) || !isRecord(plain) || extendedBranches === undefined) return undefined;
  if (plainBranches?.length !== extendedBranches.length) return undefined;
  const keyword = Array.isArray(extended.oneOf) ? 'oneOf' : 'anyOf';
  const { [keyword]: _extendedBranches, ...extendedRest } = extended;
  const { [keyword]: _plainBranches, ...plainRest } = plain;
  if (!isDeepStrictEqual(extendedRest, plainRest)) return undefined;
  const added = extendedBranches.map((branch, index) => {
    const twin = isRecord(branch) ? componentNameOf(branch) : undefined;
    const member = plainBranches[index];
    const base = isRecord(member) ? componentNameOf(member) : undefined;
    return twin === `${base}Output` && base !== undefined
      ? addedProperty(schemas[twin], schemas[base])
      : undefined;
  });
  const [first] = added;
  return first !== undefined && added.every((each) => isDeepStrictEqual(each, first))
    ? first
    : undefined;
}

function extendReferences(
  roots: unknown,
  name: string,
  base: string,
  { key, schema }: AddedProperty,
): void {
  for (const node of referencesTo(roots, name)) {
    delete node.$ref;
    node.allOf = [
      { $ref: `${COMPONENT_SCHEMA_REF}${base}` },
      { type: 'object', properties: { [key]: schema } },
    ];
  }
}

export function composeOutputTwins(
  paths: Record<string, unknown>,
  schemas: Record<string, unknown>,
): void {
  const roots = [paths, schemas];
  const twins = Object.keys(schemas).flatMap((name) => {
    const base = name.endsWith('Output') ? twinBaseOf(name, schemas) : undefined;
    if (base === undefined) return [];
    const extendsBase =
      addedProperty(schemas[name], schemas[base]) ??
      addedToEveryBranch(schemas[name], schemas[base], schemas);
    if (extendsBase !== undefined) return [{ name, base, added: extendsBase, inverse: false }];
    const extendsTwin = addedProperty(schemas[base], schemas[name]);
    if (extendsTwin !== undefined) return [{ name, base, added: extendsTwin, inverse: true }];
    throw new Error(`${name} differs from ${base} by more than one optional property`);
  });
  for (const { name, base, added, inverse } of twins) {
    if (inverse) {
      extendReferences(roots, base, base, added);
      schemas[base] = schemas[name];
      for (const node of referencesTo(roots, name)) node.$ref = `${COMPONENT_SCHEMA_REF}${base}`;
    } else extendReferences(roots, name, base, added);
    delete schemas[name];
  }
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

export function literalsIn(
  node: unknown,
  property: string,
  schemas: Readonly<Record<string, unknown>>,
): string[] | undefined {
  const schema = resolvedNode(node, schemas);
  const branches = branchesOf(schema);
  if (branches !== undefined) {
    const sets = branches.map((branch) => literalsIn(branch, property, schemas));
    return sets.some((set) => set === undefined) ? undefined : sets.flatMap((set) => set ?? []);
  }
  if (isRecord(schema) && Array.isArray(schema.allOf)) {
    const sets = schema.allOf.flatMap((member) => {
      const set = literalsIn(member, property, schemas);
      return set === undefined ? [] : [set];
    });
    const [first, ...rest] = sets;
    return first?.filter((literal) => rest.every((set) => set.includes(literal)));
  }
  const value =
    isRecord(schema) && isRecord(schema.properties) ? schema.properties[property] : undefined;
  if (isRecord(value) && typeof value.const === 'string') return [value.const];
  if (
    isRecord(value) &&
    Array.isArray(value.enum) &&
    value.enum.every((item) => typeof item === 'string')
  )
    return value.enum;
  return undefined;
}

function literalsOf(
  node: unknown,
  property: string,
  schemas: Readonly<Record<string, unknown>>,
  where: string,
): string[] {
  const literals = literalsIn(node, property, schemas);
  if (literals === undefined)
    throw new Error(`${where} has a branch whose ${property} is not a set of literals`);
  return literals;
}

function unlistedErrorBranch(listedCodes: readonly string[]): JsonRecord {
  return {
    allOf: [
      { $ref: ERROR_BODY_REF },
      {
        not: {
          required: ['defined', 'code'],
          properties: { defined: { const: true }, code: { enum: [...new Set(listedCodes)] } },
        },
      },
    ],
    description: UNLISTED_ERROR_DESCRIPTION,
  };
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
    if (branches === undefined || !isPlainRef(branches.at(-1), ERROR_BODY_REF)) return;
    if (branches.length === 1) return;
    const listed = branches.slice(0, -1).map((branch) => {
      const codes = literalsOf(branch, 'code', schemas, 'An error response');
      const httpKind = codes.some((code) => Object.hasOwn(PUBLIC_API_ERROR_STATUS_MAP, code));
      return { branch, codes, key: canonicalJson([httpKind ? 0 : 1, codes, branch]) };
    });
    listed.sort(({ key: a }, { key: b }) => (a < b ? -1 : a > b ? 1 : 0));
    branches.splice(
      0,
      branches.length,
      ...listed.map(({ branch }) => branch),
      unlistedErrorBranch(listed.flatMap(({ codes }) => codes)),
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
      content['application/json'] = { schema: { $ref: ERROR_BODY_REF } };
    if (Object.keys(content).length === 0) continue;
    for (const range of UNLISTED_STATUS_RANGES)
      if (!Object.hasOwn(responses, range))
        responses[range] = {
          description: UNLISTED_STATUS_DESCRIPTION,
          headers: structuredClone(RETRY_AFTER_HEADERS),
          content: structuredClone(content),
        };
  }
}

const UNKNOWN_KIND_DESCRIPTION =
  'An object whose kind this version does not recognize. Keep it and rely only on the fields this schema requires.';

function leafObjects(node: unknown, schemas: Readonly<Record<string, unknown>>): JsonRecord[] {
  const schema = resolvedNode(node, schemas);
  const branches = branchesOf(schema);
  if (branches !== undefined) return branches.flatMap((branch) => leafObjects(branch, schemas));
  return isRecord(schema) ? [schema] : [];
}

function commonField(fields: unknown[]): unknown {
  if (fields.length < 2) return undefined;
  const [first] = fields;
  if (fields.every((field) => isDeepStrictEqual(field, first))) return first;
  if (!fields.every(isRecord)) return undefined;
  const values = new Set<string>();
  const shapes: JsonRecord[] = [];
  for (const field of fields) {
    const { [OPEN_ENUM_KEY]: known, examples, ...shape } = field;
    if (!Array.isArray(known) || !isDeepStrictEqual(known, examples)) return undefined;
    shapes.push(shape);
    for (const value of known) values.add(value);
  }
  if (!shapes.every((shape) => isDeepStrictEqual(shape, shapes[0]))) return undefined;
  return { ...shapes[0], [OPEN_ENUM_KEY]: [...values], examples: [...values] };
}

function unknownKindSchema(
  name: string,
  union: JsonRecord,
  schemas: Readonly<Record<string, unknown>>,
): JsonRecord {
  const leaves = leafObjects(union, schemas);
  const kinds = [...new Set(literalsOf(union, 'kind', schemas, `The open union ${name}`))];
  if (name === 'UploadExisting') kinds.push('upload');
  const propertiesOf = (leaf: JsonRecord) => (isRecord(leaf.properties) ? leaf.properties : {});
  const requiredOf = (leaf: JsonRecord) => (Array.isArray(leaf.required) ? leaf.required : []);
  const [first, ...rest] = leaves;
  const common: [string, unknown][] = [];
  for (const key of Object.keys(first === undefined ? {} : propertiesOf(first))) {
    if (key === 'kind') continue;
    const field = commonField(leaves.map((leaf) => propertiesOf(leaf)[key]));
    if (field !== undefined) common.push([key, field]);
  }
  if (name === 'Brain' && !common.some(([key]) => key === 'id')) {
    common.push(['id', { type: 'string', description: 'Unique ID of the resource.' }]);
  }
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
        description: 'A kind outside the listed variants.',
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
  const unknowns = new Map<string, string>();
  const unions = Object.entries(schemas)
    .filter(([, schema]) => isRecord(schema) && schema[OPEN_UNION_KEY] === true)
    .sort(([a], [b]) => a.length - b.length || a.localeCompare(b, 'en'));
  for (const [name, schema] of unions) {
    const branches = branchesOf(schema);
    if (!isRecord(schema) || branches === undefined) continue;
    if (requested.has(name)) throw new Error(`The open union ${name} is part of a request`);
    const fallback = unknownKindSchema(name, schema, schemas);
    const key = JSON.stringify(fallback);
    let unknown = unknowns.get(key);
    if (unknown === undefined) {
      unknown = `Unknown${name}`;
      if (Object.hasOwn(schemas, unknown)) throw new Error(`${unknown} is already a component`);
      schemas[unknown] = fallback;
      unknowns.set(key, unknown);
    }
    branches.push({ $ref: `${COMPONENT_SCHEMA_REF}${unknown}` });
  }
}
