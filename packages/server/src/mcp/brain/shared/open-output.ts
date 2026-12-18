import { CLOSED_RESPONSE_ENUM } from '@inkeep/openknowledge-core/public-api';
import { z } from 'zod';
import { toolErrorSchema } from './schemas.ts';

type Json = z.core.JSONSchema.JSONSchema;
type Node = Record<string, unknown>;

const SCHEMA_VALUES = new Set([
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
]);
const SCHEMA_LISTS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const ALTERNATIVES = new Set(['anyOf', 'oneOf']);
const SCHEMA_MAPS = new Set(['properties', 'patternProperties', 'dependentSchemas']);
const BOOLEAN_SLOTS = new Set(['additionalProperties', 'unevaluatedProperties']);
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
const ANY_TYPE = ['string', 'number', 'boolean', 'object', 'array', 'null'];
const TYPE_AGNOSTIC = new Set([
  'enum',
  'const',
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
]);
const LOCAL_REF = /^#\/(?:\$defs|definitions)\/(.+)$/;

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function splitTypes(node: Node, types: readonly unknown[]): Node {
  const outer: Node = {};
  const specific: Node = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type') continue;
    if (ANNOTATIONS.has(key) || TYPE_AGNOSTIC.has(key)) outer[key] = value;
    else specific[key] = value;
  }
  const branches = types.map((type) => (type === 'null' ? { type } : { type, ...specific }));
  if (outer.anyOf === undefined) return { ...outer, anyOf: branches };
  return {
    ...outer,
    allOf: [...(Array.isArray(outer.allOf) ? outer.allOf : []), { anyOf: branches }],
  };
}

function portableNode(
  value: unknown,
  keyword: string | undefined,
  defs: Node,
  inlining: readonly string[],
): unknown {
  if (Array.isArray(value)) return value.map((item) => portableNode(item, keyword, defs, inlining));
  if (!isNode(value)) return value;
  if (typeof value.$ref === 'string') {
    const name = LOCAL_REF.exec(value.$ref)?.[1];
    const target = name === undefined ? undefined : defs[name];
    if (name === undefined || !isNode(target))
      throw new Error(`Cannot inline the JSON Schema reference ${value.$ref}.`);
    const { $ref: _ref, ...siblings } = value;
    if (inlining.includes(name)) {
      const choices = target.anyOf;
      if (
        Array.isArray(choices) &&
        choices.every((choice) => isNode(choice) && typeof choice.type === 'string')
      )
        return portableNode(
          { anyOf: choices.map(({ type }) => ({ type })), ...siblings },
          keyword,
          defs,
          inlining,
        );
      return portableNode(siblings, keyword, defs, inlining);
    }
    return portableNode({ ...target, ...siblings }, keyword, defs, [...inlining, name]);
  }
  const node: Node = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === '$defs' || key === 'definitions') continue;
    if (SCHEMA_VALUES.has(key) || SCHEMA_LISTS.has(key))
      node[key] = portableNode(child, key, defs, inlining);
    else if (SCHEMA_MAPS.has(key) && isNode(child))
      node[key] = Object.fromEntries(
        Object.entries(child).map(([name, entry]) => [
          name,
          portableNode(entry, key, defs, inlining),
        ]),
      );
    else node[key] = child;
  }
  if (Array.isArray(node.type)) return splitTypes(node, node.type);
  if (keyword === 'not' || Object.keys(node).some((key) => !ANNOTATIONS.has(key))) return node;
  if (keyword !== undefined && BOOLEAN_SLOTS.has(keyword)) return true;
  return { ...node, anyOf: ANY_TYPE.map((type) => ({ type })) };
}

export function portableJsonSchema(schema: object): Json {
  if (!isNode(schema)) return schema as Json;
  const defs = {
    ...(isNode(schema.definitions) ? schema.definitions : {}),
    ...(isNode(schema.$defs) ? schema.$defs : {}),
  };
  return portableNode(schema, undefined, defs, []) as Json;
}

export function openJsonSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(openJsonSchema);
  if (typeof node !== 'object' || node === null) return node;
  const opened: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === CLOSED_RESPONSE_ENUM) continue;
    if (key === 'additionalProperties' && value === false) continue;
    if (key === 'enum' && Array.isArray(value) && value.every((item) => typeof item === 'string')) {
      opened.type ??= 'string';
      opened.examples = value;
      continue;
    }
    opened[key] = openJsonSchema(value);
  }
  return opened;
}

function requiresAny(member: unknown, fields: ReadonlySet<string>): boolean {
  return (
    isNode(member) &&
    Array.isArray(member.required) &&
    member.required.some((name) => fields.has(name))
  );
}

export function withoutFields(node: unknown, fields: ReadonlySet<string>): unknown {
  if (Array.isArray(node)) return node.map((item) => withoutFields(item, fields));
  if (!isNode(node)) return node;
  const kept: Node = {};
  for (const [key, value] of Object.entries(node)) {
    if (ALTERNATIVES.has(key) && Array.isArray(value)) {
      const members = value.filter((member) => !requiresAny(member, fields));
      if (members.length === 0)
        throw new Error(`Leaving out ${[...fields].join(', ')} leaves a ${key} with no member.`);
      kept[key] = withoutFields(members, fields);
    } else if (key === 'properties' && isNode(value))
      kept[key] = Object.fromEntries(
        Object.entries(value)
          .filter(([name]) => !fields.has(name))
          .map(([name, entry]) => [name, withoutFields(entry, fields)]),
      );
    else if (key === 'required' && Array.isArray(value))
      kept[key] = value.filter((name) => !fields.has(name));
    else kept[key] = withoutFields(value, fields);
  }
  return kept;
}

export function advertisedInputJsonSchema(schema: z.ZodObject): Json {
  return schema['~standard'].jsonSchema.input({ target: 'draft-2020-12' }) as Json;
}

export function advertisedOutputJsonSchema(schema: z.ZodObject): Json {
  return schema['~standard'].jsonSchema.output({ target: 'draft-2020-12' }) as Json;
}

function advertising<T extends z.ZodObject>(schema: T, output: (json: Json) => Json): T {
  const standard = schema['~standard'];
  type Options = Parameters<typeof standard.jsonSchema.input>[0];
  return Object.create(schema, {
    '~standard': {
      value: {
        ...standard,
        jsonSchema: {
          input: (options: Options) =>
            portableJsonSchema(standard.jsonSchema.input(options) as Json),
          output: (options: Options) =>
            portableJsonSchema(output(standard.jsonSchema.output(options) as Json)),
        },
      },
    },
  }) as T;
}

export function portableInput<T extends z.ZodObject>(schema: T): T {
  return advertising(schema, (json) => json);
}

export function openedOutput<T extends z.ZodObject>(schema: T): T {
  return advertising(schema, (json) => openJsonSchema(json) as Json);
}

export function execReceiptOutput<T extends z.ZodObject>(receipt: T): T {
  return advertising(receipt, (json) => {
    const { required, ...fields } = json;
    const opened = openJsonSchema(fields) as Json;
    const error = opened.properties?.error;
    if (error === undefined) throw new Error('An exec receipt must declare its error field');
    return {
      ...opened,
      anyOf: [
        { title: 'Shell receipt', required },
        {
          title: 'Error without a shell receipt',
          required: ['error'],
          properties: { error },
          not: { required: ['exitCode'] },
        },
      ],
    };
  });
}

export function operationOutputJsonSchema(output: z.ZodType | undefined): Json {
  if (output === undefined) return { type: 'object' };
  const { $schema: _dialect, ...json } = z.toJSONSchema(output, {
    io: 'output',
    target: 'draft-2020-12',
    unrepresentable: 'any',
  }) as Node;
  return openJsonSchema(portableJsonSchema(json)) as Json;
}

const ERROR_RESULT = operationOutputJsonSchema(z.object({ error: toolErrorSchema }));

export function outputOfOperations<T extends z.ZodObject>(
  schema: T,
  operations: readonly Json[],
  fit: (json: Json) => Json = (json) => json,
): T {
  return advertising(schema, (json) =>
    fit({
      ...(openJsonSchema(json) as Node),
      anyOf: [...operations, ERROR_RESULT],
    }),
  );
}
