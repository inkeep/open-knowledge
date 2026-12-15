import { describe, expect, test } from 'vitest';
import { portableBrainOperations } from './brain-api-contract.ts';
import { brainApiOperations, createBrainApiOpenApiDocument } from './brain-api-openapi.ts';
import { RETIRING_BRAIN_ROUTES } from './brain-retiring-routes.ts';
import { createConfigApiOpenApiDocument } from './config-api-openapi.ts';
import { expectValidOpenApi31Document } from './http/api-openapi.test-helper.ts';

const milesOperations = [
  ['get', '/api/server-info'],
  ['post', '/api/create-folder'],
  ['post', '/api/create-page'],
  ['post', '/api/rename-path'],
  ['post', '/api/delete-path'],
  ['post', '/api/duplicate-path'],
  ['post', '/api/rollback'],
] as const;

describe('brain API OpenAPI document', () => {
  test('only advertises account credentials for Cloud brain access', () => {
    const document = createBrainApiOpenApiDocument();
    expect(document.components?.securitySchemes?.ProjectBearer).toMatchObject({
      description: expect.stringContaining('`/v1`'),
    });
    for (const schema of [document, createConfigApiOpenApiDocument()])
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
    expect(new Set(JSON.stringify(document).match(/[\w-]*workspace[\w-]*/gi))).toEqual(
      new Set(['workspaceId']),
    );
  });

  test('declares the brain credentials for config bootstrap, which the standalone local config document leaves out', () => {
    const document = createBrainApiOpenApiDocument();
    for (const method of ['get', 'head'] as const)
      expect(document.paths?.['/api/config']?.[method]?.security, method).toEqual([
        { ProjectBearer: [] },
        { ProjectSession: [] },
      ]);
  });

  test('lists the 401 for config bootstrap, as it does for every other brain operation, with no body on HEAD', () => {
    const config = createBrainApiOpenApiDocument().paths?.['/api/config'];
    const refusal = 'The account credential was absent, invalid, expired, or revoked.';
    expect(config?.get?.responses?.['401']).toEqual({
      description: refusal,
      content: {
        'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } },
      },
    });
    expect(config?.head?.responses?.['401']).toEqual({ description: refusal });
    expect(
      createConfigApiOpenApiDocument().paths?.['/api/config']?.get?.responses?.['401'],
    ).toBeUndefined();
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
