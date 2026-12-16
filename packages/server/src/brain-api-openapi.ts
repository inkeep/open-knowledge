import type { RouteConfig } from './api-contract.ts';
import { portableBrainOperations } from './brain-api-contract.ts';
import { brainApiSecuritySchemes } from './brain-api-security.ts';
import { RETIRING_BRAIN_ROUTES } from './brain-retiring-routes.ts';
import { createApiOpenApiDocument } from './http/api-openapi.ts';

export const brainApiOperations = [
  ...portableBrainOperations,
] as const satisfies readonly RouteConfig[];

const retiring = new Set(RETIRING_BRAIN_ROUTES.map(({ method, path }) => `${method} ${path}`));

export function createBrainApiOpenApiDocument(): ReturnType<typeof createApiOpenApiDocument> {
  return createApiOpenApiDocument(
    brainApiOperations.map((operation) =>
      retiring.has(`${operation.method.toUpperCase()} ${operation.path}`)
        ? { ...operation, deprecated: true }
        : operation,
    ),
    'OpenKnowledge Project API',
    brainApiSecuritySchemes,
  );
}
