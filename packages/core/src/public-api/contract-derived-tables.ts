import { type BrainPublicApiRoute, brainPublicApiFamilyOfSuffix } from './brain-routes.ts';
import { isBrainWriteProcedure } from './capacity-notice.ts';
import { publicApiContract } from './contract.ts';
import { listPublicApiProcedures } from './procedures.ts';

const BY_ID_PREFIX = '/v1/brains/{brainId}/';

export function brainRoutesFromContract(): BrainPublicApiRoute[] {
  return listPublicApiProcedures(publicApiContract).flatMap(({ route, meta }) => {
    if (!route.path.startsWith(BY_ID_PREFIX)) return [];
    const suffix = route.path.slice(BY_ID_PREFIX.length);
    const family = brainPublicApiFamilyOfSuffix(suffix);
    if (family === undefined) return [];
    return [
      {
        family,
        method: route.method,
        suffix,
        operationId: route.operationId,
        effect: meta.effect,
        credentials: meta.credentials ?? 'none',
      },
    ];
  });
}

export function brainWriteClientPathsFromContract(): string[] {
  return listPublicApiProcedures(publicApiContract)
    .filter(({ procedure }) => isBrainWriteProcedure(procedure))
    .map(({ path }) => path.join('.'));
}

export function operationActionsFromContract(): Record<
  string,
  { resource: string; action: string }
> {
  return Object.fromEntries(
    listPublicApiProcedures(publicApiContract).flatMap(({ path, meta }) => {
      const requirement = meta.permission.requires;
      if (requirement?.kind !== 'action' || !('action' in requirement)) return [];
      return [[path.join('.'), { resource: requirement.resource, action: requirement.action }]];
    }),
  );
}

export function brainRoutesModuleSource(): string {
  return (
    `export const BRAIN_PUBLIC_API_ROUTE_TABLE = ${JSON.stringify(brainRoutesFromContract(), null, 2)} as const;\n` +
    `export const BRAIN_WRITE_CLIENT_PATHS = ${JSON.stringify(brainWriteClientPathsFromContract(), null, 2)} as const;\n`
  );
}

export function operationActionsModuleSource(): string {
  return `export const OPERATION_ACTION_TABLE = ${JSON.stringify(operationActionsFromContract(), null, 2)} as const;\n`;
}
