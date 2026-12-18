import {
  type AnyContractRouter,
  type AnySchema,
  type ErrorMap,
  ProcedureContract,
} from '@orpc/contract';
import { getOpenAPIMeta } from '@orpc/openapi';
import * as z from 'zod';
import { WriteOutcomeUnknownSchema } from './brain-request-refusal.ts';
import { unreportedCapabilityDecisions } from './capability-list-schema.ts';
import { getPublicApiMeta } from './define.ts';
import { CAUSES, isCauseCode } from './errors/causes/index.ts';
import {
  type GuardedOperation,
  type GuardRefusal,
  guardRefusalsOf,
  listsGuardRefusal,
} from './guard-refusals.ts';
import { REFUSAL_CAUSES } from './refusal-causes.ts';
import { decodingOpenUnions, readingOpenUnions } from './response-union.ts';
import { mapValuesOnRead, schemaRewriter } from './schema-rewrite.ts';
import { ClientOutdatedRefusalSchema } from './schemas.ts';

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === 'object' && value !== null;
}

interface SchemaDef {
  readonly type: string;
  readonly [property: string]: unknown;
}

const WRAPPED_SCHEMAS: ReadonlyMap<string, readonly string[]> = new Map([
  ['optional', ['innerType']],
  ['nullable', ['innerType']],
  ['default', ['innerType']],
  ['prefault', ['innerType']],
  ['nonoptional', ['innerType']],
  ['catch', ['innerType']],
  ['readonly', ['innerType']],
  ['pipe', ['in', 'out']],
  ['intersection', ['left', 'right']],
]);

function isSchemaDef(value: unknown): value is SchemaDef {
  return isRecord(value) && typeof value.type === 'string';
}

function schemaDef(schema: unknown): SchemaDef | undefined {
  if (!isRecord(schema) || !isRecord(schema._zod)) return undefined;
  const def = schema._zod.def;
  return isSchemaDef(def) ? def : undefined;
}

function variants(schema: unknown, seen = new Set<unknown>()): SchemaDef[] | undefined {
  if (seen.has(schema)) return [];
  seen.add(schema);
  const def = schemaDef(schema);
  if (def === undefined) return undefined;
  const inner =
    def.type === 'union'
      ? def.options
      : def.type === 'lazy' && typeof def.getter === 'function'
        ? [def.getter()]
        : WRAPPED_SCHEMAS.get(def.type)?.map((key) => def[key]);
  if (inner === undefined) return [def];
  if (!Array.isArray(inner)) return undefined;
  const found: SchemaDef[] = [];
  for (const member of inner) {
    const expanded = variants(member, seen);
    if (expanded === undefined) return undefined;
    found.push(...expanded);
  }
  return found;
}

function declaredKeys(schema: unknown): string[] {
  return (variants(schema) ?? []).flatMap((def) =>
    def.type === 'object' && isRecord(def.shape) ? Object.keys(def.shape) : [],
  );
}

function rejectingKeys(object: z.ZodObject, keys: readonly string[]): z.ZodObject {
  const undeclared = keys.filter((key) => !Object.hasOwn(object.shape, key));
  if (undeclared.length === 0) return object;
  const rejected = Object.fromEntries(undeclared.map((key) => [key, z.never().optional()]));
  return object.clone(
    z.core.util.mergeDefs(object._zod.def, { shape: { ...object.shape, ...rejected } }),
  );
}

function isStrictObject(schema: unknown): boolean {
  return schema instanceof z.ZodObject && schema._zod.def.catchall?._zod.def.type === 'never';
}

const addedFieldReader = schemaRewriter({
  select: (schema) =>
    isStrictObject(schema) ||
    (schema instanceof z.ZodUnion && !(schema instanceof z.ZodDiscriminatedUnion))
      ? schema
      : undefined,
  replace: (schema, _selected, withRewrittenChildren) => {
    const rewritten = withRewrittenChildren();
    if (rewritten instanceof z.ZodObject)
      return rewritten.clone(z.core.util.mergeDefs(rewritten._zod.def, { catchall: undefined }));
    if (!(schema instanceof z.ZodUnion) || !(rewritten instanceof z.ZodUnion)) return rewritten;
    const declared = schema.options;
    const separated = rewritten.options.map((option, index) =>
      option instanceof z.ZodObject && isStrictObject(declared[index])
        ? rejectingKeys(
            option,
            declared.filter((_, other) => other !== index).flatMap(declaredKeys),
          )
        : option,
    );
    return rewritten.clone(z.core.util.mergeDefs(rewritten._zod.def, { options: separated }));
  },
});

const unreportedCapabilityReader = schemaRewriter({
  select: unreportedCapabilityDecisions,
  replace: (_schema, decisions, withRewrittenChildren) =>
    z.preprocess(
      (value) => (isRecord(value) && !Array.isArray(value) ? { ...decisions, ...value } : value),
      withRewrittenChildren(),
    ),
});

function readingUnreportedCapabilities(schema: AnySchema): AnySchema {
  return schema instanceof z.ZodType ? unreportedCapabilityReader(schema) : schema;
}

function readingAddedFields(schema: AnySchema): AnySchema {
  return schema instanceof z.ZodType ? addedFieldReader(schema) : schema;
}

export type PublicApiValidation = 'full' | 'except-outputs';

function withClientOutdatedRefusal(schema: AnySchema): AnySchema {
  const fallback = readingAddedFields(schema);
  const refusal = ClientOutdatedRefusalSchema['~standard'];
  return {
    '~standard': {
      ...refusal,
      validate: async (value) => {
        const result = await refusal.validate(value);
        if (result.issues === undefined) return result;
        return fallback['~standard'].validate(value);
      },
    },
  };
}

function reasonValues(def: SchemaDef): unknown[] | undefined {
  if (def.type === 'literal' && Array.isArray(def.values)) return def.values;
  if (def.type === 'enum' && isRecord(def.entries)) return Object.values(def.entries);
  return undefined;
}

const OPERATION_REFUSAL_REASON_FIELDS: ReadonlySet<unknown> = new Set(
  Object.values(REFUSAL_CAUSES)
    .filter((cause) => cause !== REFUSAL_CAUSES.membership_pending)
    .map((cause) => cause.shape.reason),
);

interface DeclaredReasons {
  readonly reasons: ReadonlySet<unknown>;
  readonly answersRefusalCauses: boolean;
}

function declaredReasons(schemas: readonly AnySchema[]): DeclaredReasons | undefined {
  const reasons = new Set<unknown>();
  let answersRefusalCauses = false;
  for (const schema of schemas) {
    const defs = variants(schema);
    if (defs === undefined) return undefined;
    for (const def of defs) {
      if (def.type !== 'object' || !isRecord(def.shape) || !Object.hasOwn(def.shape, 'reason'))
        continue;
      const reason = def.shape.reason;
      if (OPERATION_REFUSAL_REASON_FIELDS.has(reason)) answersRefusalCauses = true;
      const reasonDefs = variants(reason);
      if (reasonDefs === undefined) return undefined;
      for (const reasonDef of reasonDefs) {
        const values = reasonValues(reasonDef);
        if (values === undefined) return undefined;
        for (const value of values) reasons.add(value);
      }
    }
  }
  return { reasons, answersRefusalCauses };
}

function isUndeclaredRefusal(
  value: Record<PropertyKey, unknown>,
  declared: ReadonlySet<unknown>,
): boolean {
  return (
    typeof value.reason === 'string' &&
    !declared.has(value.reason) &&
    typeof value.retryable === 'boolean'
  );
}

const acceptedUndeclaredRefusals = new WeakSet<object>();

export function isAcceptedUndeclaredRefusal(data: unknown): boolean {
  return isRecord(data) && acceptedUndeclaredRefusals.has(data);
}

function acceptingUndeclaredReasons(schema: AnySchema, declaring: readonly AnySchema[]): AnySchema {
  const declared = declaredReasons(declaring);
  if (declared === undefined || !declared.answersRefusalCauses) return schema;
  const standard = schema['~standard'];
  return {
    '~standard': {
      ...standard,
      validate: async (value) => {
        const result = await standard.validate(value);
        if (
          result.issues === undefined ||
          !isRecord(value) ||
          !isUndeclaredRefusal(value, declared.reasons)
        )
          return result;
        acceptedUndeclaredRefusals.add(value);
        return { value };
      },
    },
  };
}

function tolerantErrorData(code: string, data: AnySchema): AnySchema {
  return code === 'CONFLICT'
    ? acceptingUndeclaredReasons(withClientOutdatedRefusal(data), [
        data,
        ClientOutdatedRefusalSchema,
      ])
    : acceptingUndeclaredReasons(readingAddedFields(data), [data]);
}

const GUARDS: readonly GuardRefusal[] = [
  ...new Set([...guardRefusalsOf('cloud'), ...guardRefusalsOf('local')]),
];

function guardedCauses(operation: GuardedOperation | undefined): ErrorMap {
  const listed: ErrorMap = {};
  if (operation === undefined) return listed;
  for (const guard of GUARDS) {
    const { code } = guard;
    if (!isCauseCode(code) || Object.hasOwn(listed, code) || !listsGuardRefusal(operation, guard))
      continue;
    const data = guard.data ?? CAUSES[code].data;
    listed[code] = data === undefined ? {} : { data: tolerantErrorData(code, data) };
  }
  return listed;
}

function forwardCompatibleErrors(
  errorMap: ErrorMap,
  isChange: boolean,
  operation: GuardedOperation | undefined,
): ErrorMap {
  const tolerated: ErrorMap = Object.fromEntries(
    Object.entries(errorMap).map(([code, entry]) => [
      code,
      entry?.data === undefined ? entry : { ...entry, data: tolerantErrorData(code, entry.data) },
    ]),
  );
  return {
    ...guardedCauses(operation),
    ...(isChange
      ? {
          GATEWAY_TIMEOUT: { data: readingAddedFields(WriteOutcomeUnknownSchema) },
          WRITE_OUTCOME_UNKNOWN: {},
        }
      : {}),
    ...tolerated,
    CONFLICT: tolerated.CONFLICT ?? {
      data: withClientOutdatedRefusal(ClientOutdatedRefusalSchema),
    },
  };
}

function readingEarlierAnswer(
  schema: AnySchema,
  earlierAnswer: ((answer: unknown) => unknown) | undefined,
): AnySchema {
  if (earlierAnswer === undefined) return schema;
  const standard = schema['~standard'];
  return {
    '~standard': {
      ...standard,
      validate: (value) => standard.validate(earlierAnswer(value)),
    },
  };
}

export function withForwardCompatibleResponses(
  router: AnyContractRouter,
  validation: PublicApiValidation,
): AnyContractRouter {
  if (router instanceof ProcedureContract) {
    const definition = router['~orpc'];
    const meta = getPublicApiMeta(router);
    const { earlierAnswer, effect } = meta ?? {};
    const { operationId, method, path } = getOpenAPIMeta(router) ?? {};
    return new ProcedureContract({
      ...definition,
      outputSchemas:
        validation === 'full'
          ? definition.outputSchemas?.map((schema) =>
              readingEarlierAnswer(
                readingUnreportedCapabilities(readingAddedFields(readingOpenUnions(schema))),
                earlierAnswer,
              ),
            )
          : (definition.outputSchemas ?? []).flatMap((schema) => {
              const decoding = decodingOpenUnions(schema);
              return decoding === undefined ? [] : [decoding];
            }),
      errorMap: forwardCompatibleErrors(
        definition.errorMap,
        effect !== undefined && effect !== 'read',
        operationId === undefined || method === undefined || path === undefined
          ? undefined
          : {
              operationId,
              method,
              path,
              effect,
              localEndpoint: meta?.permission.requires?.kind === 'local-endpoint',
            },
      ),
    });
  }
  return mapValuesOnRead(router, (child) => withForwardCompatibleResponses(child, validation));
}
