import type { McpServer } from '@modelcontextprotocol/server';
import type { z } from 'zod';

type Standard = z.ZodObject['~standard'];
type Issue = NonNullable<Awaited<ReturnType<Standard['validate']>>['issues']>[number];

const accepting = new WeakMap<z.ZodObject, z.ZodObject>();

function segmentKey(segment: NonNullable<Issue['path']>[number]): PropertyKey {
  return typeof segment === 'object' ? segment.key : segment;
}

function valueAt(value: unknown, path: Issue['path']): unknown {
  let current = value;
  for (const segment of path ?? []) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<PropertyKey, unknown>)[segmentKey(segment)];
  }
  return current;
}

function isNewStringValue(issue: Issue, value: unknown): boolean {
  if (!('code' in issue) || issue.code !== 'invalid_value') return false;
  if (!('values' in issue) || !Array.isArray(issue.values)) return false;
  return (
    issue.values.every((known) => typeof known === 'string') &&
    typeof valueAt(value, issue.path) === 'string'
  );
}

function acceptingNewStringValues(schema: z.ZodObject): z.ZodObject {
  const known = accepting.get(schema);
  if (known !== undefined) return known;
  const standard = schema['~standard'];
  const validate: Standard['validate'] = async (value) => {
    const result = await standard.validate(value);
    if (result.issues === undefined) return result;
    const issues = result.issues.filter((issue) => !isNewStringValue(issue, value));
    return issues.length === 0 ? { value: value as z.output<z.ZodObject> } : { issues };
  };
  const lenient = Object.create(schema, {
    '~standard': { value: { ...standard, validate } satisfies Standard },
  }) as z.ZodObject;
  accepting.set(schema, lenient);
  return lenient;
}

type RegisterTool = (
  name: string,
  config: { readonly outputSchema?: unknown },
  callback: unknown,
) => unknown;

function isZodObject(schema: unknown): schema is z.ZodObject {
  return (
    typeof schema === 'object' && schema !== null && '~standard' in schema && 'shape' in schema
  );
}

export function acceptingNewOutputValues(mcp: McpServer): McpServer {
  const original = Reflect.get(mcp, 'registerTool') as RegisterTool;
  const accepting: RegisterTool = (name, config, callback) =>
    original.call(
      mcp,
      name,
      isZodObject(config.outputSchema)
        ? { ...config, outputSchema: acceptingNewStringValues(config.outputSchema) }
        : config,
      callback,
    );
  Reflect.set(mcp, 'registerTool', accepting);
  return mcp;
}
