import { describe, expect, test } from 'vitest';
import { portableBrainOperations } from './brain-api-contract.ts';
import { brainApiOperations, createBrainApiOpenApiDocument } from './brain-api-openapi.ts';
import { RETIRING_BRAIN_ROUTES } from './brain-retiring-routes.ts';
import { expectValidOpenApi31Document } from './http/api-openapi.test-helper.ts';

const milesOperations = [
  ['post', '/api/create-page'],
  ['post', '/api/rename-path'],
  ['post', '/api/delete-path'],
] as const;

describe('brain API OpenAPI document', () => {
  test('only advertises account credentials for Cloud brain access', () => {
    const document = createBrainApiOpenApiDocument();
    expect(document.components?.securitySchemes?.ProjectBearer).toMatchObject({
      description: expect.stringContaining('`/v1`'),
    });
    for (const schema of [document])
      expect(JSON.stringify(schema)).not.toContain('brain’s resource');
  });

  test('documents every portable brain operation from the shared runtime', () => {
    const document = createBrainApiOpenApiDocument();
    expect(portableBrainOperations.map(({ method, path }) => [method, path])).toEqual(
      milesOperations,
    );
    for (const [method, path] of milesOperations) {
      const operation = document.paths?.[path]?.[method];
      expect(operation, `${method.toUpperCase()} ${path}`).toBeDefined();
      expect(operation?.operationId, `${method.toUpperCase()} ${path}`).toBeTruthy();
      expect(
        operation?.responses?.['200'] && 'content' in operation.responses['200']
          ? operation.responses['200'].content?.['application/json']?.schema
          : undefined,
        `${method.toUpperCase()} ${path}`,
      ).toBeDefined();
      expect(operation?.security).toEqual([{ ProjectBearer: [] }, { ProjectSession: [] }]);
    }
    expect(document.components?.securitySchemes).toMatchObject({
      ProjectBearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      ProjectSession: { type: 'apiKey', in: 'cookie', name: '__Secure-ok-okcloud.session_token' },
    });
    expect(new Set(JSON.stringify(document).match(/[\w-]*workspace[\w-]*/gi))).toEqual(new Set());
  });

  test('the old bootstrap route is absent from the legacy brain document', () => {
    expect(createBrainApiOpenApiDocument().paths).not.toHaveProperty('/api/config');
  });

  test('is a valid OpenAPI 3.1 document', () => {
    expectValidOpenApi31Document(createBrainApiOpenApiDocument());
  });

  test('keeps operation IDs unique and every local reference resolvable', () => {
    const document = createBrainApiOpenApiDocument();
    const operationIds = brainApiOperations.flatMap((operation) =>
      operation.operationId ? [operation.operationId] : [],
    );
    expect(new Set(operationIds).size).toBe(operationIds.length);
    const json = JSON.stringify(document);
    for (const match of json.matchAll(/"\$ref":"#\/([^"\s]+)"/g)) {
      const resolved = match[1]
        .split('/')
        .reduce<unknown>(
          (value, key) =>
            value !== null && typeof value === 'object' ? Reflect.get(value, key) : undefined,
          document,
        );
      expect(resolved, match[0]).toBeDefined();
    }
  });

  test('marks the routes retiring at 1.0 deprecated and nothing else', () => {
    const document = createBrainApiOpenApiDocument();
    const retiring = new Set(RETIRING_BRAIN_ROUTES.map(({ method, path }) => `${method} ${path}`));
    const documented = Object.entries(document.paths ?? {}).flatMap(([path, item]) =>
      Object.entries(item ?? {}).flatMap(([method, operation]) =>
        typeof operation === 'object' && operation !== null && 'responses' in operation
          ? [
              {
                route: `${method.toUpperCase()} ${path}`,
                deprecated: 'deprecated' in operation && operation.deprecated === true,
              },
            ]
          : [],
      ),
    );
    expect(documented.filter(({ route }) => retiring.has(route))).not.toHaveLength(0);
    for (const { route, deprecated } of documented)
      expect(deprecated, route).toBe(retiring.has(route));
  });
});
