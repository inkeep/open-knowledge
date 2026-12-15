import { causeError, getPublicApiMeta } from '@inkeep/openknowledge-core/public-api';
import { getOpenAPIMeta } from '@orpc/openapi';
import { type AnyMiddleware, type AnyProcedure, os } from '@orpc/server';
import { NestedBrainScopeError } from '../brain-content-scope.ts';
import { BRAIN_OPENING_RETRY_AFTER_SECONDS, BrainOpenRefusal } from '../brain-open-refusal.ts';
import { SYMLINK_ESCAPE_REFUSAL } from '../content-scope-refusal.ts';
import { SymlinkEscapeError } from '../fs-safety.ts';
import type { MutationGate } from '../mutation-gate.ts';
import {
  ContentScopeAdmissionError,
  ServerMutationShuttingDownError,
} from '../server-content-policy.ts';
import { type PublicApiServedProcedures, withoutRetryAfter, withRetryAfter } from './handler.ts';
import { LOCAL_V1_REFUSED } from './local-v1-routes.ts';

export type RequestPrincipalScope = <T>(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  run: () => Promise<T>,
) => Promise<T>;

export interface LocalCallSemanticsOptions {
  readonly singleFile?: boolean;
  readonly mutations: MutationGate;
  readonly principalScope: RequestPrincipalScope | undefined;
  readonly previewWrites: ReadonlySet<string>;
  readonly storeBackedOperations: ReadonlySet<string>;
}

export const SINGLE_FILE_PREVIEW_REFUSAL = 'Single-file previews cannot manage brain files.';
export const STORE_BACKED_REFUSAL = 'This feature is disabled in the store-backed runtime.';

const gatedBy = new WeakMap<AnyMiddleware, MutationGate>();

export function localCallSemantics(options: LocalCallSemanticsOptions) {
  const semantics = os
    .$context<{ request: Request }>()
    .errors({ BAD_REQUEST: {}, FORBIDDEN: {}, SERVICE_UNAVAILABLE: {} })
    .middleware(async ({ context, procedure, next, errors }) => {
      const operationId = getOpenAPIMeta(procedure)?.operationId ?? '';
      const writes = getPublicApiMeta(procedure)?.effect !== 'read';
      if (!options.storeBackedOperations.has(operationId))
        throw withoutRetryAfter(errors.SERVICE_UNAVAILABLE({ message: STORE_BACKED_REFUSAL }));
      if (options.singleFile === true && writes && !options.previewWrites.has(operationId))
        throw errors.FORBIDDEN({
          message: SINGLE_FILE_PREVIEW_REFUSAL,
        });
      const proceed = async () => next();
      const call = writes
        ? () => options.mutations.run(proceed, { operationId, signal: context.request.signal })
        : proceed;
      try {
        return await (options.principalScope === undefined
          ? call()
          : options.principalScope(Object.fromEntries(context.request.headers), call));
      } catch (error) {
        const declared = (code: string) => Object.hasOwn(procedure['~orpc'].errorMap, code);
        if (error instanceof BrainOpenRefusal && !error.lasting && declared('BRAIN_BUSY'))
          throw withRetryAfter(
            causeError('BRAIN_BUSY', { message: error.message, cause: error }),
            String(BRAIN_OPENING_RETRY_AFTER_SECONDS),
          );
        if (error instanceof BrainOpenRefusal) {
          const answer = errors.SERVICE_UNAVAILABLE({
            message: error.message,
            cause: error,
            ...((await acceptsUnavailableData(procedure, error.data)) ? { data: error.data } : {}),
          });
          throw error.lasting
            ? withoutRetryAfter(answer)
            : withRetryAfter(answer, String(BRAIN_OPENING_RETRY_AFTER_SECONDS));
        }
        if (error instanceof ServerMutationShuttingDownError)
          throw withoutRetryAfter(
            errors.SERVICE_UNAVAILABLE({ message: error.message, cause: error }),
          );
        if (error instanceof NestedBrainScopeError || error instanceof ContentScopeAdmissionError)
          throw declared('OUTSIDE_BRAIN')
            ? causeError('OUTSIDE_BRAIN', { message: error.message, cause: error })
            : errors.FORBIDDEN({ message: error.message, cause: error });
        if (error instanceof SymlinkEscapeError)
          throw errors.BAD_REQUEST({ message: SYMLINK_ESCAPE_REFUSAL, cause: error });
        throw error;
      }
    });
  gatedBy.set(semantics, options.mutations);
  return semantics;
}

export type LocalCallSemantics = ReturnType<typeof localCallSemantics>;

async function acceptsUnavailableData(procedure: AnyProcedure, data: unknown): Promise<boolean> {
  const schema = procedure['~orpc'].errorMap.SERVICE_UNAVAILABLE?.data;
  if (schema === undefined) return true;
  return (await schema['~standard'].validate(data)).issues === undefined;
}

function localCallRefusal(
  name: string,
  procedure: AnyProcedure,
  gate: MutationGate,
): string | undefined {
  const meta = getPublicApiMeta(procedure);
  if (meta?.permission.requires?.kind !== 'local-server' && meta?.effect === 'read')
    return undefined;
  const gated = procedure['~orpc'].orderedMiddlewares.some(
    ({ middleware }) => gatedBy.get(middleware) === gate,
  );
  if (gated) return undefined;
  return `Local procedure "${name}" is served without localCallSemantics on this server's mutation gate; build it from an implementer that uses the localCallSemantics middleware made with that gate`;
}

function assertGated(
  gate: MutationGate,
  served: readonly PublicApiServedProcedures[],
  exempt: (name: string) => boolean,
): void {
  for (const { procedures } of served) {
    for (const [name, procedure] of procedures) {
      if (exempt(name)) continue;
      const refusal = localCallRefusal(name, procedure, gate);
      if (refusal !== undefined) throw new Error(refusal);
    }
  }
}

export function assertLocalCallSemantics(
  gate: MutationGate,
  ...served: readonly PublicApiServedProcedures[]
): void {
  assertGated(gate, served, (name) => Object.hasOwn(LOCAL_V1_REFUSED, name));
}

export function assertServedWritesGated(
  gate: MutationGate,
  ...served: readonly PublicApiServedProcedures[]
): void {
  assertGated(gate, served, () => false);
}
