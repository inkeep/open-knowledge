import { expect, test } from 'vitest';
import { CloudStartupPartSchema, cloudStartupOpenApi } from './cloud-startup-openapi.ts';
import { CLOUD_STARTUP_ROUTE, cloudStartupPath } from './cloud-startup-route.ts';
import { assemblePublicApiDocument, guardedOperationAnswers } from './openapi-document.ts';

test.each([
  ['/acme/notes', '/v1/workspaces/acme/brains/notes/startup'],
  [
    '/brains/11111111-2222-4333-8444-555555555555',
    '/v1/brains/11111111-2222-4333-8444-555555555555/startup',
  ],
  [
    '/projects/11111111-2222-4333-8444-555555555555',
    '/v1/brains/11111111-2222-4333-8444-555555555555/startup',
  ],
])('builds the versioned startup URL for %s', (brain, expected) => {
  expect(cloudStartupPath(brain)).toBe(expected);
});

test('the served API describes the NDJSON startup transport without publishing it as a general API client operation', async () => {
  const document = await assemblePublicApiDocument('served');
  expect(document.paths?.[CLOUD_STARTUP_ROUTE.path]?.get).toMatchObject({
    operationId: 'brains_startup_get',
    'x-stability-level': 'alpha',
    security: [{ OkBrowserSession: [] }],
    parameters: expect.arrayContaining([
      expect.objectContaining({
        name: 'brainId',
        schema: expect.objectContaining({ maxLength: 200 }),
      }),
    ]),
    responses: {
      '200': {
        content: {
          'application/x-ndjson': { itemSchema: { $ref: '#/components/schemas/CloudStartupPart' } },
        },
      },
    },
  });
  const answers = guardedOperationAnswers(document).brains_startup_get;
  expect(answers).toEqual({
    '401': ['UNAUTHORIZED'],
    '403': ['FORBIDDEN'],
    '404': ['NOT_FOUND'],
    '412': ['PRECONDITION_FAILED'],
  });
  for (const match of JSON.stringify(document.paths?.[CLOUD_STARTUP_ROUTE.path]).matchAll(
    /"\$ref":"#\/components\/schemas\/([^"]+)"/g,
  ))
    expect(document.components?.schemas, match[1]).toHaveProperty(match[1]);
  expect((await assemblePublicApiDocument()).paths).not.toHaveProperty(CLOUD_STARTUP_ROUTE.path);
  expect(cloudStartupOpenApi.components.schemas.CloudStartupPart).toMatchObject({ type: 'object' });
});

test('each startup line describes a complete bounded HTTP response', () => {
  expect(
    CloudStartupPartSchema.parse({
      path: '/v1/me',
      status: 200,
      headers: [],
      body: '{}',
      usableForMs: 0,
    }),
  ).toEqual({ path: '/v1/me', status: 200, headers: [], body: '{}', usableForMs: 0 });
  expect(
    CloudStartupPartSchema.safeParse({ path: '/v1/me', status: 99, headers: [], body: '{}' })
      .success,
  ).toBe(false);
});
