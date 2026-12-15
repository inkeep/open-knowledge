import * as z from 'zod';
import { carryingMeta } from '../schema-meta.ts';
import { ProblemTypeFieldSchema, problemTypeField } from './problem-type-field.ts';

const typeShape = problemTypeField;

const TypeOnlySchema = z.strictObject({ type: ProblemTypeFieldSchema }).meta({
  id: 'RefusalProblemTypeOnly',
  description: 'Error details containing only the problem type.',
});

type WithTypeField<Data extends z.ZodType> =
  Data extends z.ZodObject<infer Shape, infer Config>
    ? 'type' extends keyof Shape
      ? Data
      : z.ZodObject<Shape & typeof typeShape, Config>
    : Data extends z.ZodUnion<infer Options extends readonly z.ZodType[]>
      ? z.ZodUnion<{ readonly [Index in keyof Options]: WithTypeField<Options[Index]> }>
      : Data;

export type WithProblemTypeOnly<Data extends z.ZodType> = {
  readonly data: z.ZodOptional<z.ZodUnion<readonly [WithTypeField<Data>, typeof TypeOnlySchema]>>;
};

const NOT_AN_OBJECT_DATA = "An error's data must be an object or a union of objects.";

const typed = new WeakMap<object, z.ZodType>();

const typedOrTypeOnly = new WeakMap<object, z.ZodType>();

function remember(
  cache: WeakMap<object, z.ZodType>,
  schema: z.ZodType,
  built: z.ZodType,
): z.ZodType {
  cache.set(schema, built);
  cache.set(built, built);
  return built;
}

function addTypeField(schema: unknown): z.ZodType {
  if (!(schema instanceof z.ZodType)) throw new Error(NOT_AN_OBJECT_DATA);
  const known = typed.get(schema);
  if (known !== undefined) return known;
  if (schema instanceof z.ZodObject)
    return remember(
      typed,
      schema,
      Object.hasOwn(schema.shape, 'type') ? schema : carryingMeta(schema, schema.extend(typeShape)),
    );
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
    const [first, ...rest] = schema.options;
    return remember(
      typed,
      schema,
      carryingMeta(schema, z.union([addTypeField(first), ...rest.map(addTypeField)])),
    );
  }
  throw new Error(NOT_AN_OBJECT_DATA);
}

function acceptsTypeOnly(schema: unknown): boolean {
  if (schema instanceof z.ZodObject)
    return (
      schema.shape.type === typeShape.type &&
      Object.values(schema.shape).every((field) => field.isOptional())
    );
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion)
    return schema.options.some(acceptsTypeOnly);
  return false;
}

function acceptingTypeOnly(schema: z.ZodType): z.ZodType {
  const typedSchema = addTypeField(schema);
  return acceptsTypeOnly(typedSchema) ? typedSchema : z.union([typedSchema, TypeOnlySchema]);
}

export function withTypeField(schema: unknown): z.ZodType {
  if (!(schema instanceof z.ZodType)) throw new Error(NOT_AN_OBJECT_DATA);
  const known = typedOrTypeOnly.get(schema);
  if (known !== undefined) return known;
  return remember(
    typedOrTypeOnly,
    schema,
    schema instanceof z.ZodOptional
      ? carryingMeta(schema, withTypeField(schema.unwrap()).optional())
      : acceptingTypeOnly(schema),
  );
}

export function errorWithProblemTypeOnly<Data extends z.ZodType>(
  data: Data,
): WithProblemTypeOnly<Data> {
  return { data: withTypeField(data.optional()) as WithProblemTypeOnly<Data>['data'] };
}
