import { BRAIN_SELECTOR } from '@inkeep/openknowledge-server/brain-forwarding';
import { type Command, InvalidArgumentError, Option } from 'commander';
import type { z } from 'zod';

export type JsonSchema = z.core.JSONSchema.JSONSchema;
export class UsageError extends Error {}

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function schema(value: JsonSchema | boolean | undefined): JsonSchema | undefined {
  return typeof value === 'object' ? value : undefined;
}

export function operationBranches(input: JsonSchema): ReadonlyMap<string, JsonSchema> {
  const branches = new Map<string, JsonSchema>();
  for (const branch of schema(input.properties?.op)?.oneOf ?? []) {
    const node = schema(branch);
    const kind = schema(node?.properties?.kind)?.const;
    if (node && typeof kind === 'string') branches.set(kind, node);
  }
  return branches;
}

export interface SchemaField {
  readonly path: readonly string[];
  readonly nodes: readonly JsonSchema[];
}

export function schemaFields(input: JsonSchema): ReadonlyMap<string, SchemaField> {
  const fields = new Map<string, SchemaField>();
  const visit = (node: JsonSchema, path: readonly string[]) => {
    if (path.length > 0) {
      const flag = path.join('.');
      fields.set(flag, { path, nodes: [...(fields.get(flag)?.nodes ?? []), node] });
    }
    for (const branch of [...(node.oneOf ?? []), ...(node.anyOf ?? [])]) {
      const child = schema(branch);
      if (child) visit(child, path);
    }
    for (const [key, value] of Object.entries(node.properties ?? {})) {
      const child = schema(value);
      if (child) visit(child, [...path, key]);
    }
  };
  visit(input, []);
  return fields;
}

function valueParser(nodes: readonly JsonSchema[]) {
  const types = new Set(
    nodes.flatMap((node) => (typeof node.type === 'string' ? [node.type] : (node.type ?? []))),
  );
  types.delete('null');
  return (raw: string): unknown => {
    if (types.size === 1 && types.has('string')) return raw;
    try {
      return JSON.parse(raw);
    } catch {
      throw new InvalidArgumentError('Expected a JSON value of the documented type.');
    }
  };
}

export function putArgument(
  input: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): void {
  const flag = path.join('.');
  let parent = input;
  for (const part of path.slice(0, -1)) {
    if (Object.hasOwn(parent, part) && !object(parent[part]))
      throw new UsageError(`Arguments conflict at ${flag}.`);
    if (!Object.hasOwn(parent, part)) parent[part] = {};
    parent = parent[part] as Record<string, unknown>;
  }
  const key = path.at(-1);
  if (!key) throw new UsageError('Invalid argument path.');
  if (Object.hasOwn(parent, key))
    throw new UsageError(`Arguments conflict at ${flag}; use --args or a flag for that field.`);
  parent[key] = value;
}

export function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {};
  let value: unknown;
  try {
    value = JSON.parse(String(raw));
  } catch {
    throw new UsageError('--args must contain a JSON object.');
  }
  if (!object(value)) throw new UsageError('--args must contain a JSON object.');
  return value;
}

const TOOL_BRAIN_HELP = 'Use name or scope/name; overrides app and cwd pins.';

function items(node: JsonSchema): JsonSchema | undefined {
  return Array.isArray(node.items) ? undefined : schema(node.items);
}

function plainFields(input: JsonSchema): {
  readonly plain: ReadonlySet<string>;
  readonly required: ReadonlySet<string>;
} {
  const plain = new Set<string>();
  const required = new Set<string>();
  const visit = (node: JsonSchema, path: string, isPlain: boolean, isRequired: boolean) => {
    const branches = [...(node.oneOf ?? []), ...(node.anyOf ?? [])].flatMap((branch) => {
      const child = schema(branch);
      return child ? [child] : [];
    });
    const single = branches.filter((branch) => branch.type !== 'null').length === 1;
    for (const branch of branches) visit(branch, path, isPlain && single, isRequired && single);
    for (const [key, value] of Object.entries(node.properties ?? {})) {
      const child = schema(value);
      if (!child) continue;
      const childPath = path ? `${path}.${key}` : key;
      const childRequired = isPlain && isRequired && (node.required ?? []).includes(key);
      if (isPlain) plain.add(childPath);
      if (childRequired) required.add(childPath);
      visit(child, childPath, isPlain, childRequired);
    }
  };
  visit(input, '', true, true);
  return { plain, required };
}

function fixedValue(nodes: readonly JsonSchema[]): { readonly value: unknown } | undefined {
  const values = new Set(nodes.map((node) => node.const));
  const [value] = values;
  return values.size === 1 && value !== undefined ? { value } : undefined;
}

function jsonShape(nodes: readonly JsonSchema[]): string | undefined {
  const keys = (node: JsonSchema | undefined) =>
    node?.properties ? `{${Object.keys(node.properties).join(', ')}}` : undefined;
  for (const node of nodes) {
    if (node.type === 'array') {
      const item = items(node);
      const type = typeof item?.type === 'string' && !item.enum ? `${item.type}s` : 'values';
      return `JSON array of ${keys(item) ?? type}.`;
    }
    if (node.type === 'object') return `JSON object${node.properties ? ` ${keys(node)}` : ''}.`;
  }
  return undefined;
}

function bounds(
  low: number | undefined,
  high: number | undefined,
  unit: (count: number) => string,
): string | undefined {
  const sized = (value: number | undefined) =>
    value === undefined || Math.abs(value) >= Number.MAX_SAFE_INTEGER ? undefined : value;
  const min = sized(low);
  const max = sized(high);
  if (min !== undefined && max !== undefined)
    return min === max ? `Exactly ${unit(min)}.` : `${min} to ${unit(max)}.`;
  if (min !== undefined) return `At least ${unit(min)}.`;
  if (max !== undefined) return `At most ${unit(max)}.`;
  return undefined;
}

function constraints(node: JsonSchema): string | undefined {
  const plural = (noun: string) => (count: number) => `${count} ${noun}${count === 1 ? '' : 's'}`;
  const parts = [
    bounds(node.minimum, node.maximum, String),
    typeof node.exclusiveMinimum === 'number'
      ? `Greater than ${node.exclusiveMinimum}.`
      : undefined,
    typeof node.exclusiveMaximum === 'number' ? `Less than ${node.exclusiveMaximum}.` : undefined,
    bounds(node.minLength, node.maxLength, plural('character')),
    bounds(node.minItems, node.maxItems, plural('item')),
    node.format === undefined ? undefined : `Format: ${node.format}.`,
    node.pattern === undefined || node.format !== undefined
      ? undefined
      : `Pattern: ${node.pattern}.`,
  ].filter((part) => part !== undefined);
  return parts.length > 0 ? parts.join(' ') : undefined;
}

export function addSchemaOptions(command: Command, input: JsonSchema, tool: string, kind?: string) {
  const fields = [...schemaFields(input)].filter(
    ([name]) =>
      !(tool === 'exec' && ['command', 'stdin', 'attachImages'].includes(name)) &&
      !(kind && name === 'op.kind'),
  );
  const { plain, required } = plainFields(input);
  const fixed = new Map(
    fields.flatMap(([name, { path, nodes }]) => {
      const value = plain.has(name) ? fixedValue(nodes) : undefined;
      return value ? [[name, { path, value: value.value }] as const] : [];
    }),
  );
  const branches = kind === undefined ? [...operationBranches(input)] : [];
  const brainHelp = () => {
    if (tool !== 'settings') return TOOL_BRAIN_HELP;
    if (kind === 'get_device' || kind === 'update_device')
      return 'Omit this flag. Device settings ignore the selected brain.';
    if (branches.some(([op]) => op === 'get_device'))
      return 'Use name or scope/name for get and update. Device settings ignore this flag.';
    return TOOL_BRAIN_HELP;
  };
  const byOperation = (path: readonly string[], read: (node: JsonSchema) => string | undefined) => {
    const [root, field] = path;
    if (root !== 'op' || field === undefined || path.length !== 2) return [];
    return branches.flatMap(([op, branch]) => {
      const node = schema(branch.properties?.[field]);
      const text = node && read(node);
      return text ? [{ op, text }] : [];
    });
  };
  const listed = (described: readonly { op: string; text: string }[]) =>
    described.length > 0 ? described.map(({ op, text }) => `${op}: ${text}`).join(' ') : undefined;
  const perOperation = (path: readonly string[]): string | undefined => {
    const described = byOperation(path, (node) => node.description);
    return new Set(described.map(({ text }) => text)).size > 1 ? listed(described) : undefined;
  };
  const bindings: { name: string; path: readonly string[]; key: string }[] = [];
  for (const [name, { path, nodes }] of fields) {
    const flag = name === 'cwd' ? 'workdir' : name;
    const shape = name === 'op' ? undefined : jsonShape(nodes);
    const values = [
      ...new Set(
        nodes.flatMap(
          (node) =>
            node.enum ?? items(node)?.enum ?? (node.const === undefined ? [] : [node.const]),
        ),
      ),
    ];
    const description =
      name === 'op'
        ? 'Whole op object as JSON; the subcommand flags set its fields one by one.'
        : name === BRAIN_SELECTOR
          ? brainHelp()
          : (perOperation(path) ??
            nodes.find((node) => node.description)?.description ??
            (shape || values.length ? undefined : name));
    const limits = new Set(
      nodes.filter((node) => node.type !== 'null' && !node.anyOf && !node.oneOf).map(constraints),
    );
    const [limit] = limits;
    const limitText = limits.size === 1 ? limit : listed(byOperation(path, constraints));
    const defaults = nodes.find((node) => node.default !== undefined)?.default;
    const fixedValueOf = fixed.get(name);
    const details = [
      description,
      shape,
      fixedValueOf !== undefined
        ? `Always ${JSON.stringify(fixedValueOf.value)}; filled in when omitted.`
        : values.length
          ? `Values: ${values.map(String).join(', ')}.`
          : undefined,
      limitText,
      defaults === undefined ? undefined : `Default: ${JSON.stringify(defaults)}.`,
      required.has(name) && fixedValueOf === undefined && name !== 'op' ? 'Required.' : undefined,
    ]
      .filter((part) => part !== undefined)
      .join(' ');
    const boolean = nodes.every((node) => node.type === 'boolean');
    const spelling = name === 'cwd' ? '-w, --workdir' : `--${flag}`;
    const option = new Option(`${spelling}${boolean ? '' : ' <value>'}`, details);
    if (!boolean) option.argParser(valueParser(nodes));
    command.addOption(option);
    if (boolean) command.addOption(new Option(`--no-${flag}`, `Set ${name} to false.`));
    bindings.push({ name, path, key: option.attributeName() });
    if (tool === 'skills' && kind === 'import' && name === 'op.skill') {
      const alias = new Option(`--${name.slice(3)} <value>`, details).argParser(valueParser(nodes));
      command.addOption(alias);
      bindings.push({ name, path, key: alias.attributeName() });
    }
  }
  return (input: Record<string, unknown>, rootBrain: unknown, allowed?: ReadonlySet<string>) => {
    for (const { name, path, key } of bindings) {
      const value: unknown = command.getOptionValue(key);
      if (command.getOptionValueSource(key) === 'cli') {
        if (allowed && !allowed.has(name))
          throw new UsageError(`Flag ${name} does not apply to this operation.`);
        putArgument(input, path, value);
      }
    }
    for (const { path, value } of fixed.values()) {
      const key = path.at(-1);
      const parent = path
        .slice(0, -1)
        .reduce<unknown>((node, part) => (object(node) ? node[part] : undefined), input);
      if (key !== undefined && object(parent) && !Object.hasOwn(parent, key)) parent[key] = value;
    }
    if (rootBrain !== undefined) putArgument(input, [BRAIN_SELECTOR], rootBrain);
    if (kind) {
      const op = input.op;
      if (object(op) && Object.hasOwn(op, 'kind')) {
        if (op.kind !== kind)
          throw new UsageError('Arguments conflict with the selected operation.');
      } else putArgument(input, ['op', 'kind'], kind);
    }
    return input;
  };
}
