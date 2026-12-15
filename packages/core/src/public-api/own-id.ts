import * as z from 'zod';

const NAMED_ID_FIELD = new WeakMap<z.ZodType, string>();

export function withOwnId(answer: unknown, namedField: string): unknown {
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer) || 'id' in answer)
    return answer;
  const named: unknown = Reflect.get(answer, namedField);
  return named === undefined ? answer : { ...answer, id: named };
}

export interface OwnIdReading<Input, Output> extends z.ZodType<Output, Input> {}

function declaresField(schema: z.ZodType, field: string): boolean {
  return !(schema instanceof z.ZodObject) || Object.hasOwn(schema.shape, field);
}

export function withOnlyOwnId(answer: unknown, namedField: string): unknown {
  const filled = withOwnId(answer, namedField);
  if (typeof filled !== 'object' || filled === null || !Object.hasOwn(filled, namedField))
    return filled;
  return Object.fromEntries(Object.entries(filled).filter(([key]) => key !== namedField));
}

export function readingOwnIdFrom<T extends z.ZodType>(
  namedField: string,
  schema: T,
): OwnIdReading<z.input<T>, z.output<T>> {
  const fill = declaresField(schema, namedField) ? withOwnId : withOnlyOwnId;
  const reading = z.preprocess<unknown, T, z.input<T>>(
    (answer: unknown) => fill(answer, namedField),
    schema,
  );
  NAMED_ID_FIELD.set(reading, namedField);
  return reading;
}

export function rebuiltReadingOwnId(
  schema: unknown,
  rebuild: (inner: unknown) => z.ZodType,
): z.ZodType | undefined {
  if (!(schema instanceof z.ZodPipe)) return undefined;
  const namedField = NAMED_ID_FIELD.get(schema);
  return namedField === undefined
    ? undefined
    : readingOwnIdFrom(namedField, rebuild(schema.def.out));
}
