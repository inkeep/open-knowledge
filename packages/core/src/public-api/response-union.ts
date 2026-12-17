import type { AnySchema } from '@orpc/contract';
import * as z from 'zod';
import { schemaRewriter } from './schema-rewrite.ts';

export const OPEN_UNION_KEY = 'x-openknowledge-open-union';

export const CLOSED_RESPONSE_UNION = 'x-openknowledge-closed-union';

export const UNKNOWN_KIND = 'unknown';

export interface UnknownVariant {
  readonly kind: typeof UNKNOWN_KIND;
  readonly raw: Readonly<Record<string, unknown>>;
}

export function knownRows<Row extends { readonly kind: string }>(
  rows: readonly Row[],
): Exclude<Row, UnknownVariant>[] {
  return rows.filter((row): row is Exclude<Row, UnknownVariant> => row.kind !== UNKNOWN_KIND);
}

type ResponseUnionMeta = { id?: string; description?: string };

type KindUnion = z.ZodDiscriminatedUnion<readonly z.core.SomeType[], 'kind'>;

export function responseUnion<S extends KindUnion>(
  union: S,
  meta?: ResponseUnionMeta,
): z.ZodType<z.output<S> | UnknownVariant, z.input<S>> {
  return union.meta({ ...meta, [OPEN_UNION_KEY]: true }) as z.ZodType<
    z.output<S> | UnknownVariant,
    z.input<S>
  >;
}

export function closedResponseUnion<S extends z.ZodUnion>(union: S, meta?: ResponseUnionMeta): S {
  return union.meta({ ...meta, [CLOSED_RESPONSE_UNION]: true });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unionPolicy(schema: z.ZodUnion) {
  const meta = z.globalRegistry.get(schema);
  if (meta?.[CLOSED_RESPONSE_UNION] === true) return 'closed';
  if (meta?.[OPEN_UNION_KEY] === true) return 'open';
  return schema instanceof z.ZodDiscriminatedUnion ? 'closed' : 'group';
}

function unknownVariant(raw: Readonly<Record<string, unknown>>): UnknownVariant {
  return { kind: UNKNOWN_KIND, raw };
}

function wireChoices(declaration: z.core.$ZodType, through: 'all' | 'groups') {
  const choices = new Set<z.ZodType>();

  function visit(current: z.core.$ZodType) {
    const option = wireSchema(current, undefined);
    if (option === undefined || choices.has(option)) return;
    choices.add(option);
    if (option instanceof z.ZodUnion && (through === 'all' || unionPolicy(option) === 'group')) {
      option.options.forEach(visit);
    }
  }

  visit(declaration);
  return [...choices];
}

function isOpenUnion(schema: z.ZodType) {
  return schema instanceof z.ZodUnion && unionPolicy(schema) === 'open';
}

function isPreprocessor(schema: z.ZodType) {
  return schema instanceof z.ZodPipe && schema.in._zod.def.type === 'transform';
}

function openChoiceOptions(schema: z.ZodType) {
  if (!(schema instanceof z.ZodUnion) && !isPreprocessor(schema)) return undefined;
  const options = wireChoices(schema, 'all');
  return options.some(isOpenUnion) ? options : undefined;
}

function nestedPosition(schema: z.ZodType) {
  if (schema instanceof z.ZodUnion || WRAPPERS.has(schema.type)) return undefined;
  if (schema instanceof z.ZodPipe || schema instanceof z.ZodLazy) return undefined;
  return schema;
}

const readingDeclaredOptions = schemaRewriter({
  select: nestedPosition,
  replace: (schema): z.ZodType => readingUnknownKinds(schema),
});

const readingUnknownKinds = schemaRewriter({
  select: openChoiceOptions,
  replace: (schema, options): z.ZodType => {
    const known = new Set<unknown>(
      options.flatMap((option) => [...(option._zod.propValues?.kind ?? [])]),
    );
    const unfamiliar = (row: unknown) =>
      isRecord(row) && typeof row.kind === 'string' && !known.has(row.kind);
    const fallback = z.custom<Record<string, unknown>>(unfamiliar).transform(unknownVariant);
    const readingChoice = schemaRewriter({
      select: (option) => {
        if (option instanceof z.ZodUnion)
          return unionPolicy(option) === 'group' ? undefined : option;
        if (isPreprocessor(option) && wireChoices(option, 'groups').some(isOpenUnion))
          return option;
        return nestedPosition(option);
      },
      replace: (option): z.ZodType => {
        if (
          option instanceof z.ZodPipe &&
          option.in instanceof z.core.$ZodTransform &&
          option.out instanceof z.ZodType
        ) {
          const input = option.in._zod.def;
          return new z.ZodPipe({
            ...option.def,
            in: new z.ZodTransform({
              ...input,
              transform(row, ctx) {
                if (!unfamiliar(row)) return input.transform(row, ctx);
                const issueCount = ctx.issues.length;
                ctx.value = structuredClone(row);
                const result = input.transform(ctx.value, ctx);
                const preserveRaw = (processed: unknown) => {
                  if (isRecord(processed) && known.has(processed.kind)) return processed;
                  ctx.issues.length = issueCount;
                  return row;
                };
                return result instanceof Promise ? result.then(preserveRaw) : preserveRaw(result);
              },
            }),
            out: readingChoice(option.out),
          });
        }
        if (!(option instanceof z.ZodUnion)) return readingUnknownKinds(option);
        const declared = readingDeclaredOptions(option);
        return isOpenUnion(option) ? z.union([declared, fallback]) : declared;
      },
    });
    return readingChoice(schema);
  },
});

export function readingOpenUnions<T>(schema: z.ZodType<T>): z.ZodType<T>;
export function readingOpenUnions(schema: AnySchema): AnySchema;
export function readingOpenUnions(schema: AnySchema): AnySchema {
  return schema instanceof z.ZodType ? readingUnknownKinds(schema) : schema;
}

type Def = z.core.$ZodTypeDef;

const WRAPPERS = new Set([
  'optional',
  'nullable',
  'default',
  'prefault',
  'nonoptional',
  'catch',
  'readonly',
]);

function field(def: Def, key: string): unknown {
  return Reflect.get(def, key);
}

function wireSchema(schema: unknown, value: unknown): z.ZodType | undefined {
  if (!(schema instanceof z.ZodType)) return undefined;
  if (schema.type === 'nullable' && value === null) return schema;
  if (WRAPPERS.has(schema.type)) return wireSchema(field(schema.def, 'innerType'), value);
  if (schema instanceof z.ZodPipe) {
    return wireSchema(isPreprocessor(schema) ? schema.out : schema.in, value);
  }
  if (schema instanceof z.ZodLazy) return wireSchema(schema.unwrap(), value);
  return schema;
}

function itemSchema(schema: z.ZodArray | z.ZodTuple, index: number) {
  return schema instanceof z.ZodArray
    ? schema.element
    : (schema.def.items[index] ?? schema.def.rest);
}

function decoded(declaration: unknown, value: unknown, output = value): unknown {
  if (value === null || value === undefined) return output;
  const schema = wireSchema(declaration, value);
  if (schema === undefined) return output;
  if (schema instanceof z.ZodUnion) return decodedUnion(schema, value, output);
  if (schema instanceof z.ZodIntersection) {
    const left = decoded(schema.def.left, value, output);
    return decoded(schema.def.right, value, left);
  }
  if (schema instanceof z.ZodArray || schema instanceof z.ZodTuple) {
    return Array.isArray(value) && Array.isArray(output)
      ? output.map((item, index) => decoded(itemSchema(schema, index), value[index], item))
      : output;
  }
  const def = schema._zod.def;
  if (!isRecord(value) || !isRecord(output)) return output;
  if (output.kind === UNKNOWN_KIND && output.raw === value) return output;
  switch (def.type) {
    case 'record': {
      const valueType = field(def, 'valueType');
      return Object.fromEntries(
        Object.entries(output).map(([key, item]) => [key, decoded(valueType, value[key], item)]),
      );
    }
    case 'object': {
      const shape = field(def, 'shape');
      if (!isRecord(shape)) return output;
      const catchall = field(def, 'catchall');
      return Object.fromEntries(
        Object.entries(output).map(([key, item]) => [
          key,
          decoded(Object.hasOwn(shape, key) ? shape[key] : catchall, value[key], item),
        ]),
      );
    }
    default:
      return output;
  }
}

function matchesWireShape(declaration: unknown, value: unknown, depth: 'outer' | 'items'): boolean {
  const schema = wireSchema(declaration, value);
  if (schema === undefined) return true;
  if (schema instanceof z.ZodArray || schema instanceof z.ZodTuple) {
    if (!Array.isArray(value)) return false;
    if (schema instanceof z.ZodTuple) {
      const { items, rest } = schema.def;
      if (!rest && value.length > items.length) return false;
      if (items.slice(value.length).some((item) => item._zod.optin === undefined)) return false;
    }
    return (
      depth === 'outer' ||
      value.every((item, index) => matchesWireShape(itemSchema(schema, index), item, 'items'))
    );
  }
  if (schema instanceof z.ZodIntersection) {
    return (
      matchesWireShape(schema.def.left, value, depth) &&
      matchesWireShape(schema.def.right, value, depth)
    );
  }
  if (schema instanceof z.ZodUnion) {
    if (isRecord(value) && typeof value.kind === 'string') {
      const policy = unionPolicy(schema);
      if (policy === 'open') return true;
      if (policy === 'closed') {
        return wireChoices(schema, 'all').some(
          (option) => !(option instanceof z.ZodUnion) && matchesWireShape(option, value, depth),
        );
      }
    }
    return schema.options.some((option) => matchesWireShape(option, value, depth));
  }
  if (schema.type === 'object' || schema.type === 'record') {
    const kinds: ReadonlySet<unknown> | undefined = schema._zod.propValues?.kind;
    return isRecord(value) && (kinds === undefined || kinds.has(value.kind));
  }
  const literals: ReadonlySet<unknown> | undefined = schema._zod.values;
  if (literals !== undefined) return literals.has(value);
  if (schema.type === 'string' || schema.type === 'number' || schema.type === 'boolean') {
    return typeof value === schema.type;
  }
  return true;
}

function decodedUnion(schema: z.ZodUnion, value: unknown, output: unknown): unknown {
  const { options } = schema;
  if (isRecord(value)) {
    const key = schema instanceof z.ZodDiscriminatedUnion ? schema.def.discriminator : 'kind';
    const matchesTag = (option: z.core.$ZodType): boolean =>
      wireChoices(option, 'all').some((choice) => {
        if (choice instanceof z.ZodIntersection) {
          return (
            matchesWireShape(choice, value, 'outer') &&
            (matchesTag(choice.def.left) || matchesTag(choice.def.right))
          );
        }
        const tags: ReadonlySet<unknown> | undefined = choice._zod.propValues?.[key];
        return tags?.has(value[key]);
      });
    const matches = options.filter(matchesTag);
    if (matches.length === 1) return decoded(matches[0], value, output);
    if (matches.length > 1) return output;
    const policy = unionPolicy(schema);
    if (policy !== 'group' && typeof value.kind === 'string') {
      return policy === 'open' ? unknownVariant(value) : output;
    }
    if (schema instanceof z.ZodDiscriminatedUnion) return output;
  }
  let candidates = options.filter((option) => matchesWireShape(option, value, 'outer'));
  if (candidates.length > 1 && Array.isArray(value)) {
    candidates = candidates.filter((option) => matchesWireShape(option, value, 'items'));
  }
  return candidates.length === 1 ? decoded(candidates[0], value, output) : output;
}

export function decodingOpenUnions(schema: AnySchema): AnySchema | undefined {
  if (!(schema instanceof z.ZodType) || readingUnknownKinds(schema) === schema) return undefined;
  return {
    '~standard': {
      version: 1,
      vendor: 'openknowledge',
      validate: (value) => ({ value: decoded(schema, value) }),
    },
  };
}
