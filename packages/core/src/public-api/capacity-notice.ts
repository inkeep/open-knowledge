import {
  type AnyContractProcedure,
  type AnyContractRouter,
  ProcedureContract,
} from '@orpc/contract';
import { getOpenAPIMeta } from '@orpc/openapi';
import * as z from 'zod';
import { brainPublicApiFamilyOfSuffix } from './brain-routes.ts';
import { getPublicApiMeta } from './define.ts';
import type { CapacityNoticeAnswer } from './families/capacity.ts';
import { rebuiltReadingOwnId } from './own-id.ts';
import { carryingMeta } from './schema-meta.ts';
import { type Warning, warningsField } from './warnings.ts';

const BRAIN_PATH_PREFIX = '/v1/brains/{brainId}/';

export function capacityWarningOf(notice: CapacityNoticeAnswer): Warning {
  return {
    code: notice.state === 'full' ? 'capacity_full' : 'capacity_near_full',
    detail: `${notice.message} It uses ${notice.usedBytes} bytes; writes stop at ${notice.stopBytes} bytes, and this warning clears once it uses less than ${notice.resumeBelowBytes} bytes.`,
  };
}

export function isBrainWriteProcedure(procedure: AnyContractProcedure): boolean {
  if (getPublicApiMeta(procedure)?.effect === 'read') return false;
  const path = getOpenAPIMeta(procedure)?.path;
  if (path === undefined || !path.startsWith(BRAIN_PATH_PREFIX)) return false;
  return brainPublicApiFamilyOfSuffix(path.slice(BRAIN_PATH_PREFIX.length)) !== undefined;
}

const NOT_AN_OBJECT_OUTPUT = `A brain write's output must be an object or a union of objects.`;

function objectWithCapacityField(schema: unknown): z.ZodObject {
  if (!(schema instanceof z.ZodObject)) throw new Error(NOT_AN_OBJECT_OUTPUT);
  if (Object.hasOwn(schema.shape, 'warnings')) return schema;
  return carryingMeta(schema, schema.extend({ warnings: warningsField }));
}

function withCapacityField(schema: unknown): z.ZodType {
  if (schema instanceof z.ZodObject) return objectWithCapacityField(schema);
  const rebuilt = rebuiltReadingOwnId(schema, withCapacityField);
  if (rebuilt !== undefined) return rebuilt;
  if (schema instanceof z.ZodDiscriminatedUnion) {
    const [first, ...rest] = schema.options;
    return carryingMeta(
      schema,
      z.discriminatedUnion(schema.def.discriminator, [
        objectWithCapacityField(first),
        ...rest.map(objectWithCapacityField),
      ]),
    );
  }
  if (schema instanceof z.ZodXor) {
    const [first, ...rest] = schema.options;
    return carryingMeta(schema, z.xor([withCapacityField(first), ...rest.map(withCapacityField)]));
  }
  if (schema instanceof z.ZodUnion) {
    const [first, ...rest] = schema.options;
    return carryingMeta(
      schema,
      z.union([withCapacityField(first), ...rest.map(withCapacityField)]),
    );
  }
  throw new Error(NOT_AN_OBJECT_OUTPUT);
}

export function withCapacityNotice<T extends AnyContractRouter>(router: T): T {
  if (router instanceof ProcedureContract) {
    if (!isBrainWriteProcedure(router) || getOpenAPIMeta(router)?.outputStructure === 'detailed')
      return router;
    const definition = router['~orpc'];
    const [output] = definition.outputSchemas ?? [];
    if (output === undefined) return router;
    return new ProcedureContract({
      ...definition,
      outputSchemas: [withCapacityField(output)],
    }) as T;
  }
  return Object.fromEntries(
    Object.entries(router).map(([key, child]) => [key, withCapacityNotice(child)]),
  ) as T;
}
