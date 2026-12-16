export const SHARED_COMPONENT_KINDS = ['parameters', 'headers', 'responses'] as const;

export type SharedComponentKind = (typeof SHARED_COMPONENT_KINDS)[number];

export const SHARED_COMPONENT_MIN_BYTES = 128;

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  return `{${Object.keys(value)
    .sort()
    .map(
      (key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
    )
    .join(',')}}`;
}

export function isWorthSharing(canonical: string): boolean {
  return new TextEncoder().encode(canonical).length >= SHARED_COMPONENT_MIN_BYTES;
}

const SINGLE_VALUE_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null']);

export function isSingleValueSchema(schema: unknown): boolean {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) return false;
  const record = schema as Record<string, unknown>;
  if (record.$ref !== undefined || record.properties !== undefined) return false;
  if (record.items !== undefined) return isSingleValueSchema(record.items);
  const branches = record.anyOf ?? record.oneOf;
  if (Array.isArray(branches)) return branches.every(isSingleValueSchema);
  const types = Array.isArray(record.type) ? record.type : [record.type];
  return types.length > 0 && types.every((type) => SINGLE_VALUE_TYPES.has(String(type)));
}

const ANNOTATION_KEYS = new Set([
  'description',
  'title',
  'deprecated',
  'examples',
  'example',
  'x-openknowledge-omitted-when',
]);

function isBareReference(schema: unknown): boolean {
  return (
    typeof schema === 'object' &&
    schema !== null &&
    typeof (schema as Record<string, unknown>).$ref === 'string' &&
    Object.keys(schema).length === 1
  );
}

function isNullSchema(schema: unknown): boolean {
  return (
    typeof schema === 'object' &&
    schema !== null &&
    (schema as Record<string, unknown>).type === 'null' &&
    Object.keys(schema).length === 1
  );
}

function isNullableReference(branches: unknown): boolean {
  return (
    Array.isArray(branches) &&
    branches.length === 2 &&
    branches.some(isBareReference) &&
    branches.some(isNullSchema)
  );
}

export function isReferenceAlias(schema: unknown): boolean {
  if (typeof schema !== 'object' || schema === null) return false;
  const record = schema as Record<string, unknown>;
  const shape = Object.keys(record).filter((key) => !ANNOTATION_KEYS.has(key));
  if (shape.length !== 1) return false;
  const [key] = shape;
  if (key === '$ref') return typeof record.$ref === 'string';
  return (key === 'anyOf' || key === 'oneOf') && isNullableReference(record[key]);
}

const SHARED_REF = /^#\/components\/(parameters|headers|responses)\/([^/]+)$/;

type Components = Partial<Record<SharedComponentKind, Record<string, unknown>>>;

function expand(node: unknown, components: Components, seen: readonly string[]): unknown {
  if (Array.isArray(node)) return node.map((item) => expand(item, components, seen));
  if (typeof node !== 'object' || node === null) return node;
  const record = node as Record<string, unknown>;
  const match = typeof record.$ref === 'string' ? SHARED_REF.exec(record.$ref) : null;
  if (match !== null) {
    const [ref, kind, name] = match;
    const target = components[kind as SharedComponentKind]?.[name as string];
    if (target === undefined) throw new Error(`${ref} names no component`);
    if (seen.includes(ref)) throw new Error(`${ref} refers to itself`);
    return expand(target, components, [...seen, ref]);
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, expand(value, components, seen)]),
  );
}

interface OpenApiDocumentParts {
  readonly components?: object;
  readonly paths?: unknown;
  readonly webhooks?: unknown;
}

export function inlineSharedComponents<T>(document: T): T {
  const { components: declared, paths, webhooks, ...rest } = document as OpenApiDocumentParts;
  const components = (declared ?? {}) as Components;
  const { parameters: _p, headers: _h, responses: _r, ...otherComponents } = components;
  return {
    ...rest,
    ...(paths === undefined ? {} : { paths: expand(paths, components, []) }),
    ...(webhooks === undefined ? {} : { webhooks: expand(webhooks, components, []) }),
    components: expand(otherComponents, components, []),
  } as T;
}
