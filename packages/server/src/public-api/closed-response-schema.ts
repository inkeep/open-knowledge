import {
  isPassthroughResponseEnum,
  OPEN_ENUM_KEY,
  schemaRewriter,
} from '@inkeep/openknowledge-core/public-api';
import type { AnySchema } from '@orpc/contract';
import { type AnyProcedure, Procedure } from '@orpc/server';
import * as z from 'zod';

function isKnownList(value: unknown): value is [string, ...string[]] {
  return (
    Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'string')
  );
}

function knownValues(schema: z.ZodType): readonly [string, ...string[]] | undefined {
  const known = z.globalRegistry.get(schema)?.[OPEN_ENUM_KEY];
  return schema._zod.def.type === 'string' && isKnownList(known) ? known : undefined;
}

const closed = schemaRewriter({
  select: knownValues,
  replace: (schema, known) => (isPassthroughResponseEnum(schema) ? z.string() : z.enum(known)),
});

export function closedResponseSchema(schema: z.ZodType): z.ZodType;
export function closedResponseSchema(schema: AnySchema): AnySchema;
export function closedResponseSchema(schema: AnySchema): AnySchema {
  return schema instanceof z.ZodType ? closed(schema) : schema;
}

const CLOSED_RESPONSE_PROCEDURES = new WeakMap<AnyProcedure, AnyProcedure>();

export function withClosedResponseEnums(procedure: AnyProcedure): AnyProcedure {
  const cached = CLOSED_RESPONSE_PROCEDURES.get(procedure);
  if (cached !== undefined) return cached;
  const definition = procedure['~orpc'];
  const outputSchemas = definition.outputSchemas?.map(closedResponseSchema);
  const closed = outputSchemas?.some(
    (schema, index) => schema !== definition.outputSchemas?.[index],
  )
    ? new Procedure({ ...definition, outputSchemas })
    : procedure;
  CLOSED_RESPONSE_PROCEDURES.set(procedure, closed);
  return closed;
}
