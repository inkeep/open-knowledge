import { configGetOperation, configHeadOperation } from './config-api-contract.ts';
import { createApiOpenApiDocument } from './http/api-openapi.ts';

export function createConfigApiOpenApiDocument(): ReturnType<typeof createApiOpenApiDocument> {
  return createApiOpenApiDocument(
    [configGetOperation, configHeadOperation],
    'OpenKnowledge config API',
  );
}
