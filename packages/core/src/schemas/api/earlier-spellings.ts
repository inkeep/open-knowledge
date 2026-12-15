import * as z from 'zod';
import { readSnakeCaseEnumValue } from '../../public-api/response-enum.ts';

export type Hyphenated<Value extends string> = Value extends `${infer Head}_${infer Rest}`
  ? `${Head}-${Hyphenated<Rest>}`
  : Value;

export function hyphenated<const Value extends string>(value: Value): Hyphenated<Value> {
  return value.replaceAll('_', '-') as Hyphenated<Value>;
}

export function snakeCaseOf(known: readonly string[], value: unknown): unknown {
  return readSnakeCaseEnumValue(known, value) ?? value;
}

export function readingHyphenatedSpellings<const Value extends string>(
  schema: z.ZodType<Value>,
  known: readonly Value[],
) {
  return z.preprocess<unknown, z.ZodType<Value>, Value | Hyphenated<Value>>(
    (value) => snakeCaseOf(known, value),
    schema,
  );
}
