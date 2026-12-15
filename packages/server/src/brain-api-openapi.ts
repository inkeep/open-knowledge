import type { RouteConfig } from './api-contract.ts';
import {
  PROJECT_CREDENTIAL_REFUSAL,
  portableBrainOperations,
  problemResponseSpec,
} from './brain-api-contract.ts';
import { brainApiSecurityRequirements, brainApiSecuritySchemes } from './brain-api-security.ts';
import { RETIRING_BRAIN_ROUTES } from './brain-retiring-routes.ts';
import { configGetOperation, configHeadOperation } from './config-api-contract.ts';
import { createApiOpenApiDocument } from './http/api-openapi.ts';

export const brainApiOperations = [
  {
    ...configGetOperation,
    security: brainApiSecurityRequirements,
    responses: {
      ...configGetOperation.responses,
      401: problemResponseSpec(PROJECT_CREDENTIAL_REFUSAL),
    },
  },
  {
    ...configHeadOperation,
    security: brainApiSecurityRequirements,
    responses: {
      ...configHeadOperation.responses,
      401: { description: PROJECT_CREDENTIAL_REFUSAL },
    },
  },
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
