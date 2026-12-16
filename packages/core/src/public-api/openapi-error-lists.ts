import { COMPONENT_SCHEMA_REF, ERROR_BODY_MODEL, ERROR_BODY_REF } from './openapi-unlisted.ts';

type JsonRecord = Record<string, unknown>;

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

const LISTED_ERROR_DESCRIPTION =
  'An error this operation lists whose `data` has no fields of its own. `code` is one of the values below.';

const LISTED_DEFINED = {
  const: true,
  description: 'Always `true` for an error listed by this operation.',
};

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function eachSchemaNode(node: unknown, visit: (node: JsonRecord) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) eachSchemaNode(item, visit);
    return;
  }
  if (!isRecord(node)) return;
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (SCHEMA_MAPS.has(key) && isRecord(value)) {
      for (const child of Object.values(value)) eachSchemaNode(child, visit);
    } else if (!VALUE_KEYWORDS.has(key) && !key.startsWith('x-')) eachSchemaNode(value, visit);
  }
}

export function referencedName(node: unknown): string | undefined {
  return isRecord(node) &&
    typeof node.$ref === 'string' &&
    node.$ref.startsWith(COMPONENT_SCHEMA_REF) &&
    Object.keys(node).length === 1
    ? node.$ref.slice(COMPONENT_SCHEMA_REF.length)
    : undefined;
}

function hasNoFieldsOfItsOwn(data: unknown): boolean {
  return (
    data === undefined ||
    (isRecord(data) && Object.keys(data).every((key) => key === 'description'))
  );
}

function codeWithoutData(schema: unknown): string | undefined {
  if (!isRecord(schema) || !isRecord(schema.properties)) return undefined;
  const { defined, code, message, data, ...others } = schema.properties;
  const required = Array.isArray(schema.required) ? schema.required : [];
  const listed =
    isRecord(defined) &&
    defined.const === true &&
    isRecord(code) &&
    typeof code.const === 'string' &&
    isRecord(message) &&
    message.type === 'string' &&
    Object.keys(others).length === 0 &&
    hasNoFieldsOfItsOwn(data) &&
    !required.includes('data') &&
    schema.additionalProperties === false;
  return listed && typeof code.const === 'string' ? code.const : undefined;
}

function listedErrorBranch(codes: readonly (readonly [string, string])[]): JsonRecord {
  return {
    allOf: [
      { $ref: ERROR_BODY_REF },
      {
        type: 'object',
        properties: {
          defined: LISTED_DEFINED,
          code: {
            enum: codes.map(([code]) => code),
            'x-enumDescriptions': Object.fromEntries(codes),
          },
        },
      },
    ],
    description: LISTED_ERROR_DESCRIPTION,
  };
}

export function listCodesWithoutData(
  paths: Record<string, unknown>,
  schemas: Record<string, unknown>,
): void {
  const errorBody = schemas[ERROR_BODY_MODEL];
  if (!isRecord(errorBody) || errorBody.additionalProperties !== false)
    throw new Error(`No closed ${ERROR_BODY_MODEL} to list errors without data on`);
  const withoutData = new Map<string, readonly [string, string]>();
  for (const [name, schema] of Object.entries(schemas)) {
    const code = codeWithoutData(schema);
    if (code === undefined) continue;
    const description = isRecord(schema) ? schema.description : undefined;
    if (typeof description !== 'string') throw new Error(`${name} has no description`);
    withoutData.set(name, [code, description]);
  }
  const roots = [paths, schemas];
  eachSchemaNode(roots, (node) => {
    for (const keyword of ['oneOf', 'anyOf'] as const) {
      const branches = node[keyword];
      if (!Array.isArray(branches)) continue;
      const listed = branches.flatMap((branch, index) => {
        const name = referencedName(branch);
        const entry = name === undefined ? undefined : withoutData.get(name);
        return entry === undefined ? [] : [{ index, entry }];
      });
      const [first] = listed;
      if (first === undefined) continue;
      const merged = new Set(listed.map(({ index }) => index));
      node[keyword] = branches.flatMap((branch, index) => {
        if (index === first.index) return [listedErrorBranch(listed.map(({ entry }) => entry))];
        return merged.has(index) ? [] : [branch];
      });
    }
  });
  const referenced = new Set<string>();
  eachSchemaNode(roots, (node) => {
    if (typeof node.$ref === 'string' && node.$ref.startsWith(COMPONENT_SCHEMA_REF))
      referenced.add(node.$ref.slice(COMPONENT_SCHEMA_REF.length));
  });
  for (const name of withoutData.keys()) if (!referenced.has(name)) delete schemas[name];
}
