import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod';
import { DescribedProblemDetailsSchema } from '../schemas/api/_envelope.ts';
import { withErrorList } from './errors/problem-type-field.ts';
import { COMPONENT_SCHEMA_REF, PROBLEM_MODEL } from './openapi-unlisted.ts';

type JsonRecord = Record<string, unknown>;

export const PROBLEM_REF = `${COMPONENT_SCHEMA_REF}${PROBLEM_MODEL}`;

const ProblemSchema = DescribedProblemDetailsSchema.extend({
  type: DescribedProblemDetailsSchema.shape.type.meta({
    description: withErrorList(
      'Error URN formed by appending the error name to `urn:openknowledge:error:`.',
    ),
  }),
}).meta({
  description:
    'An error in [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457.html) problem details format. Check `type` for the cause and `detail` for an explanation, and retry only if the response includes `Retry-After`.',
});

interface ObjectSchema extends JsonRecord {
  readonly properties: Record<string, JsonRecord>;
  readonly required?: readonly string[];
}

function jsonSchemaOf(schema: z.ZodType): ObjectSchema {
  const { $schema: _dialect, ...converted } = z.toJSONSchema(schema, { io: 'output' });
  return converted as unknown as ObjectSchema;
}

export function problemModelSchema(): JsonRecord {
  return jsonSchemaOf(ProblemSchema);
}

const problemModel = problemModelSchema() as ObjectSchema;

function withoutAnnotations({ description: _description, ...schema }: JsonRecord): JsonRecord {
  return schema;
}

export interface ProblemFamily {
  readonly name: string;
  readonly schema: JsonRecord;
  readonly flat: ObjectSchema;
}

export function problemFamily(name: string, schema: z.ZodType, description: string): ProblemFamily {
  const flat = jsonSchemaOf(schema);
  const extension: Record<string, JsonRecord> = {};
  for (const [key, field] of Object.entries(flat.properties)) {
    const shared = problemModel.properties[key];
    if (shared === undefined) extension[key] = field;
    else if (key !== 'type' && !isDeepStrictEqual(field, shared))
      throw new Error(`${name} redefines the problem field ${key}`);
  }
  if (!isDeepStrictEqual(flat.required, problemModel.required))
    throw new Error(`${name} requires other fields than every problem`);
  return {
    name,
    schema: {
      allOf: [{ $ref: PROBLEM_REF }, { type: 'object', properties: extension }],
      description,
    },
    flat: { ...flat, properties: { ...flat.properties, type: problemModel.properties.type ?? {} } },
  };
}

const PROBLEM_FAMILY: ProblemFamily = {
  name: PROBLEM_MODEL,
  schema: problemModel,
  flat: problemModel,
};

export interface ProblemNarrowing {
  readonly family?: ProblemFamily;
  readonly description?: string;
}

export function narrowedProblem(
  schema: z.ZodType,
  { family = PROBLEM_FAMILY, description }: ProblemNarrowing = {},
): JsonRecord {
  const flat = jsonSchemaOf(schema);
  const properties: Record<string, JsonRecord> = {};
  for (const [key, field] of Object.entries(flat.properties)) {
    const shared = family.flat.properties[key];
    if (shared === undefined) properties[key] = field;
    else if (!isDeepStrictEqual(field, shared)) {
      const narrowing = withoutAnnotations(field);
      if (narrowing.type === shared.type) delete narrowing.type;
      properties[key] = narrowing;
    }
  }
  for (const key of Object.keys(family.flat.properties))
    if (!Object.hasOwn(flat.properties, key))
      throw new Error(`A ${family.name} narrowing leaves out its ${key} field`);
  if (!isDeepStrictEqual(flat.additionalProperties, family.flat.additionalProperties))
    throw new Error(`A ${family.name} narrowing closes or opens it differently`);
  const required = (flat.required ?? []).filter((key) => !family.flat.required?.includes(key));
  return {
    allOf: [
      { $ref: `${COMPONENT_SCHEMA_REF}${family.name}` },
      { properties, ...(required.length > 0 ? { required } : {}) },
    ],
    ...(description === undefined ? {} : { description }),
  };
}

export const IF_MATCH_PROBLEM = narrowedProblem(
  DescribedProblemDetailsSchema.extend({
    type: z.literal('urn:openknowledge:error:precondition-failed'),
    status: z.literal(412),
  }),
);
