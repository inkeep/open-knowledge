import {
  type AnyContractRouter,
  type AnySchema,
  type ErrorMap,
  isSchemaIssue,
  ProcedureContract,
  type SchemaIssue,
} from '@orpc/contract';
import { getOpenAPIMeta } from '@orpc/openapi';
import { WriteOutcomeUnknownSchema } from './brain-request-refusal.ts';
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
import { ClientOutdatedRefusalSchema } from './schemas.ts';

interface KeyRemoval {
  readonly path: readonly PropertyKey[];
  readonly keys: readonly string[];
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === 'object' && value !== null;
}

function isKeyList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((key) => typeof key === 'string');
}

function isIssueList(value: unknown): value is SchemaIssue[] {
  return Array.isArray(value) && value.every(isSchemaIssue);
}

function issuePath(issue: SchemaIssue, base: readonly PropertyKey[]): PropertyKey[] {
  return [
    ...base,
    ...(issue.path ?? []).map((segment) => (typeof segment === 'object' ? segment.key : segment)),
  ];
}

type IsAdditiveKey = (path: readonly PropertyKey[], key: string) => boolean;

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

const OPEN_SCHEMAS = new Set(['any', 'unknown', 'custom', 'record']);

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

function childSchemas(def: SchemaDef, segment: PropertyKey): unknown[] {
  if (def.type === 'object' && isRecord(def.shape)) {
    const key = String(segment);
    if (Object.hasOwn(def.shape, key)) return [def.shape[key]];
    return def.catchall === undefined ? [] : [def.catchall];
  }
  if (def.type === 'array') return [def.element];
  if (def.type === 'record') return [def.valueType];
  if (def.type === 'tuple' && Array.isArray(def.items)) {
    const item: unknown = def.items[Number(segment)] ?? def.rest;
    return item === undefined || item === null ? [] : [item];
  }
  return [];
}

function schemasAt(schema: unknown, path: readonly PropertyKey[]): SchemaDef[] | undefined {
  let current = variants(schema);
  for (const segment of path) {
    if (current === undefined) return undefined;
    const next: SchemaDef[] = [];
    for (const child of current.flatMap((def) => childSchemas(def, segment))) {
      const expanded = variants(child);
      if (expanded === undefined) return undefined;
      next.push(...expanded);
    }
    current = next;
  }
  return current;
}

function definesKey(def: SchemaDef, key: string): boolean {
  if (OPEN_SCHEMAS.has(def.type)) return true;
  if (def.type !== 'object' || !isRecord(def.shape)) return false;
  if (Object.hasOwn(def.shape, key)) return true;
  return def.catchall !== undefined && schemaDef(def.catchall)?.type !== 'never';
}

function additiveKeysOf(schema: unknown): IsAdditiveKey {
  return (path, key) => {
    const defs = schemasAt(schema, path);
    return defs !== undefined && !defs.some((def) => definesKey(def, key));
  };
}

function removalIds(removals: readonly KeyRemoval[]): string[] {
  return removals
    .flatMap(({ path, keys }) => keys.map((key) => JSON.stringify([...path.map(String), key])))
    .sort();
}

function sameRemovals(left: readonly KeyRemoval[], right: readonly KeyRemoval[]): boolean {
  const [a, b] = [removalIds(left), removalIds(right)];
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function additiveKeyRemovals(
  issues: readonly SchemaIssue[],
  base: readonly PropertyKey[],
  isAdditive: IsAdditiveKey,
): KeyRemoval[] | undefined {
  const removals: KeyRemoval[] = [];
  for (const issue of issues) {
    const found = issueKeyRemovals(issue, issuePath(issue, base), isAdditive);
    if (found === undefined) return undefined;
    removals.push(...found);
  }
  return removals;
}

function issueKeyRemovals(
  issue: SchemaIssue,
  path: readonly PropertyKey[],
  isAdditive: IsAdditiveKey,
): KeyRemoval[] | undefined {
  if (!('code' in issue)) return undefined;
  if (issue.code === 'unrecognized_keys' && 'keys' in issue && isKeyList(issue.keys)) {
    return issue.keys.every((key) => isAdditive(path, key))
      ? [{ path, keys: issue.keys }]
      : undefined;
  }
  if (issue.code !== 'invalid_union' || !('errors' in issue) || !Array.isArray(issue.errors)) {
    return undefined;
  }
  const candidates: KeyRemoval[][] = [];
  for (const branch of issue.errors) {
    if (!isIssueList(branch)) continue;
    const found = additiveKeyRemovals(branch, path, isAdditive);
    if (found !== undefined) candidates.push(found);
  }
  const [first, ...others] = candidates;
  return first !== undefined && others.every((other) => sameRemovals(other, first))
    ? first
    : undefined;
}

function withoutKeys(value: unknown, removals: readonly KeyRemoval[]): unknown {
  const copy = structuredClone(value);
  for (const { path, keys } of removals) {
    const target = path.reduce<unknown>(
      (node, key) => (isRecord(node) && Object.hasOwn(node, key) ? node[key] : undefined),
      copy,
    );
    if (!isRecord(target)) continue;
    for (const key of keys) delete target[key];
  }
  return copy;
}

function ignoringAdditiveKeys(schema: AnySchema, reader: AnySchema = schema): AnySchema {
  const standard = reader['~standard'];
  const isAdditive = additiveKeysOf(schema);
  return {
    '~standard': {
      ...standard,
      validate: async (value) => {
        const result = await standard.validate(value);
        if (result.issues === undefined) return result;
        const removals = additiveKeyRemovals(result.issues, [], isAdditive);
        if (removals === undefined) return result;
        return standard.validate(withoutKeys(value, removals));
      },
    },
  };
}

export type PublicApiValidation = 'full' | 'except-outputs';

function withClientOutdatedRefusal(schema: AnySchema): AnySchema {
  const fallback = ignoringAdditiveKeys(schema);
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
    : acceptingUndeclaredReasons(ignoringAdditiveKeys(data), [data]);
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
          GATEWAY_TIMEOUT: { data: ignoringAdditiveKeys(WriteOutcomeUnknownSchema) },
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
                ignoringAdditiveKeys(schema, readingOpenUnions(schema)),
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
  return Object.fromEntries(
    Object.entries(router).map(([key, child]) => [
      key,
      withForwardCompatibleResponses(child, validation),
    ]),
  );
}
