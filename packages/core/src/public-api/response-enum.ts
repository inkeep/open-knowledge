import * as z from 'zod';

export type OpenEnum<K extends string> = K | (string & {});

export const OPEN_ENUM_KEY = 'x-extensible-enum';

export const CLOSED_RESPONSE_ENUM = 'x-openknowledge-closed-enum';

type ResponseEnumMeta = { id?: string; description?: string };

export function responseEnum<const K extends readonly [string, ...string[]]>(
  known: K,
  meta?: ResponseEnumMeta,
): z.ZodType<OpenEnum<K[number]>, K[number]> {
  return z.string().meta({
    ...meta,
    [OPEN_ENUM_KEY]: [...known],
    examples: [...known],
  }) as z.ZodType<OpenEnum<K[number]>, K[number]>;
}

const passthroughEnums = z.registry<{ passthrough: true }>();

export function passthroughResponseEnum<const K extends readonly [string, ...string[]]>(
  known: K,
  meta?: ResponseEnumMeta,
): z.ZodType<OpenEnum<K[number]>, string> {
  return responseEnum(known, meta).register(passthroughEnums, { passthrough: true });
}

export function isPassthroughResponseEnum(schema: z.core.$ZodType): boolean {
  return passthroughEnums.get(schema)?.passthrough === true;
}

export function closedResponseEnum<const K extends readonly [string, ...string[]]>(
  known: K,
  meta?: ResponseEnumMeta,
): z.ZodEnum<{ [V in K[number]]: V }>;
export function closedResponseEnum<S extends z.ZodEnum>(schema: S, meta?: ResponseEnumMeta): S;
export function closedResponseEnum(
  source: readonly [string, ...string[]] | z.ZodEnum,
  meta?: ResponseEnumMeta,
): z.ZodEnum {
  const schema = source instanceof z.ZodEnum ? source : z.enum(source);
  return schema.meta({ ...meta, [CLOSED_RESPONSE_ENUM]: true });
}

export function readSnakeCaseEnumValue<const K extends readonly string[]>(
  known: K,
  value: unknown,
): K[number] | undefined {
  if (typeof value !== 'string') return undefined;
  return known.find((spelling) => spelling === value || spelling.replaceAll('_', '-') === value);
}
