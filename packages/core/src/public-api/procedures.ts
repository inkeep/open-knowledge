import type { AnyContractProcedure, AnyContractRouter } from '@orpc/contract';
import { getOpenAPIMeta, type OpenAPIMeta } from '@orpc/openapi';
import type { z } from 'zod';
import { getPublicApiMeta, type PublicApiMeta } from './define.ts';

export interface PublicApiProcedure {
  readonly path: readonly string[];
  readonly procedure: AnyContractProcedure;
  readonly meta: PublicApiMeta;
  readonly route: OpenAPIMeta & { method: string; path: `/${string}`; operationId: string };
  readonly input: z.ZodObject | undefined;
  readonly output: z.ZodType | undefined;
}

function isProcedure(node: unknown): node is AnyContractProcedure {
  return typeof node === 'object' && node !== null && '~orpc' in node;
}

export function listPublicApiProcedures(
  router: AnyContractRouter,
  path: readonly string[] = [],
): PublicApiProcedure[] {
  const found: PublicApiProcedure[] = [];
  for (const [key, child] of Object.entries(router)) {
    const childPath = [...path, key];
    if (!isProcedure(child)) {
      found.push(...listPublicApiProcedures(child as AnyContractRouter, childPath));
      continue;
    }
    const meta = getPublicApiMeta(child);
    const route = getOpenAPIMeta(child);
    if (!meta || !route?.method || !route.path || !route.operationId)
      throw new Error(`Public API procedure ${childPath.join('.')} is missing its route or meta.`);
    const definition = child['~orpc'] as {
      inputSchemas?: readonly unknown[];
      outputSchemas?: readonly unknown[];
    };
    found.push({
      path: childPath,
      procedure: child,
      meta,
      route: {
        ...route,
        method: route.method,
        path: route.path,
        operationId: route.operationId,
      },
      input: definition.inputSchemas?.[0] as z.ZodObject | undefined,
      output: definition.outputSchemas?.[0] as z.ZodType | undefined,
    });
  }
  return found;
}
