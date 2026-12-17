import { describe, expect, test } from 'vitest';
import publishedJson from '../../openapi/public-api.v1.json' with { type: 'json' };
import {
  CLOUD_UPLOAD_PART_BYTES,
  CLOUD_UPLOAD_SINGLE_PART_MAX_BYTES,
} from '../constants/upload.ts';
import { publicApiContract } from './contract.ts';
import { ERROR_STATUSES } from './errors/causes/index.ts';
import { fileTransferGuides, fileTransferOpenApi } from './file-transfer-openapi.ts';
import {
  FILE_TRANSFER_IMPORT_ROUTES,
  FILE_TRANSFER_OPERATIONS,
  FILE_TRANSFER_UPLOAD_PART,
  FILE_TRANSFER_UPLOAD_USAGE,
} from './file-transfer-routes.ts';
import { guardRefusalsOf } from './guard-refusals.ts';
import {
  type NamedOperation,
  namingViolations,
  type OperationEffect,
} from './naming-convention.ts';
import { listPublicApiProcedures } from './procedures.ts';

const MIB = 1024 * 1024;

function guide(name: string): string {
  const found = fileTransferGuides.find((entry) => entry.name === name);
  if (found === undefined) throw new Error(`no ${name} guide`);
  return found.description;
}

function statedMebibytes(text: string, pattern: RegExp): number {
  const match = pattern.exec(text);
  if (match?.[1] === undefined) throw new Error(`The guide no longer matches ${pattern}`);
  return Number(match[1]) * MIB;
}

describe('the file-transfer guides state the size limits the server enforces', () => {
  test('the uploading guide points to the advertised maxSize instead of stating a fixed file size', () => {
    const upload = guide('Uploading files');
    expect(upload).toContain('`brains_server_get`');
    expect(upload).toContain('`uploadLimits.maxSize`');
    expect(upload).not.toMatch(/maximum file size is (at most )?\d/i);
    expect(upload).not.toMatch(/files? (of|up to|at most) \d+ [KMG]iB/i);
  });

  test('the uploading guide states the single-part ceiling and the part size', () => {
    const upload = guide('Uploading files');
    expect(statedMebibytes(upload, /single-part upload is at most (\d+) MiB/)).toBe(
      CLOUD_UPLOAD_SINGLE_PART_MAX_BYTES,
    );
    expect(statedMebibytes(upload, /multipart parts are (\d+) MiB/)).toBe(CLOUD_UPLOAD_PART_BYTES);
  });
});

test.each([
  ['/v1/brains/{brainId}/uploads/{uploadId}/parts/{partNumber}', 'put'],
  [FILE_TRANSFER_IMPORT_ROUTES.register.path, 'put'],
] as const)('%s declares only possible refusal headers', (path, method) => {
  const responses = fileTransferOpenApi.paths[path]?.[method]?.responses;
  if (!responses) throw new Error(`Missing ${method} ${path}`);
  const response = (status: string) => {
    const found = responses[status];
    if (!found || '$ref' in found) throw new Error(`Missing inline ${status} response`);
    return found;
  };
  expect(response('403').headers).toBeUndefined();
  expect(Object.keys(response('401').headers ?? {})).toEqual(['WWW-Authenticate']);
  expect(Object.keys(response('503').headers ?? {})).toEqual(['Retry-After']);
  expect(response('503').headers?.['Retry-After']).toMatchObject({
    description: expect.stringContaining('Wait this many seconds'),
  });
  expect(response('503').description).toContain('brain-action-stale');
  if (path.endsWith('/parts/{partNumber}')) {
    expect(response('400').headers).toBeUndefined();
    expect(response('404').description).toBe(
      'Possible error names include upload-not-found, not-found. `Retry-After` may accompany `upload-not-found`.',
    );
  } else {
    expect(response('409').description).toContain(
      '`Retry-After` may accompany `brain-reopening`, `brain-setting-up`.',
    );
  }
});

describe('the published names of the upload usage and part operations and the import operations', () => {
  const contractOperations: NamedOperation[] = listPublicApiProcedures(publicApiContract).map(
    (entry) => ({
      routerKey: entry.path,
      operationId: entry.route.operationId,
      method: entry.route.method,
      path: entry.route.path,
      effect: entry.meta.effect,
    }),
  );

  test.each([
    { route: FILE_TRANSFER_UPLOAD_USAGE, effect: 'read', published: 'brains_uploads_usage_get' },
    {
      route: FILE_TRANSFER_UPLOAD_PART,
      effect: 'update',
      published: 'brains_uploads_parts_update',
    },
    {
      route: FILE_TRANSFER_IMPORT_ROUTES.register,
      effect: 'update',
      published: 'brains_imports_register',
    },
    {
      route: FILE_TRANSFER_IMPORT_ROUTES.batch,
      effect: 'update',
      published: 'brains_imports_batches_update',
    },
    {
      route: FILE_TRANSFER_IMPORT_ROUTES.asset,
      effect: 'update',
      published: 'brains_imports_asset_update',
    },
    { route: FILE_TRANSFER_IMPORT_ROUTES.seal, effect: 'action', published: 'brains_imports_seal' },
    {
      route: FILE_TRANSFER_IMPORT_ROUTES.cancel,
      effect: 'delete',
      published: 'brains_imports_delete',
    },
  ] as const satisfies readonly {
    route: { method: string; path: string };
    effect: OperationEffect;
    published: string;
  }[])(
    '$route.method $route.path publishes as $published, which the /v1 naming convention accepts',
    ({ route, effect, published }) => {
      const operationId = fileTransferOpenApi.paths[route.path]?.[route.method]?.operationId;
      if (operationId === undefined) throw new Error(`Missing ${route.method} ${route.path}`);
      expect(operationId).toBe(published);
      expect(
        namingViolations(
          {
            routerKey: operationId.split('_'),
            operationId,
            method: route.method.toUpperCase(),
            path: route.path,
            effect,
          },
          contractOperations,
        ),
      ).toEqual([]);
    },
  );
});

test('FILE_TRANSFER_OPERATIONS names every documented file-transfer operation by its published id', () => {
  const byId = (a: { operationId: string }, b: { operationId: string }) =>
    a.operationId.localeCompare(b.operationId);
  const documented = Object.entries(fileTransferOpenApi.paths).flatMap(([path, item]) =>
    (['get', 'put', 'post', 'delete'] as const).flatMap((method) => {
      const operationId = item?.[method]?.operationId;
      return operationId === undefined ? [] : [{ operationId, method, path }];
    }),
  );
  expect(
    FILE_TRANSFER_OPERATIONS.map(({ operationId, method, path }) => ({
      operationId,
      method,
      path,
    })).toSorted(byId),
  ).toEqual(documented.toSorted(byId));
});

describe('the import refusals', () => {
  test('every import operation answers its refusals as problems, never as plain JSON', () => {
    for (const route of Object.values(FILE_TRANSFER_IMPORT_ROUTES)) {
      const responses = fileTransferOpenApi.paths[route.path]?.[route.method]?.responses ?? {};
      const refusals = Object.entries(responses).filter(
        ([status]) => status !== 'default' && status !== '405' && Number(status) >= 400,
      );
      expect(refusals.length, `${route.method} ${route.path}`).toBeGreaterThan(0);
      for (const [status, refused] of refusals)
        expect(
          Object.keys(('content' in refused ? refused.content : undefined) ?? {}),
          `${route.method} ${route.path} ${status}`,
        ).toEqual(['application/problem+json']);
    }
  });

  test('the register and batch requests refer to the published manifest and batch models, which stay closed like the requests', () => {
    const { schemas } = publishedJson.components;
    expect(schemas.FileTransferImportRegister.properties.manifest).toEqual({
      $ref: '#/components/schemas/FileTransferImportManifest',
      description: expect.any(String),
    });
    expect(schemas.FileTransferImportBatchRequest.properties.batch).toEqual({
      $ref: '#/components/schemas/FileTransferImportBatch',
      description: expect.any(String),
    });
    expect(schemas.FileTransferImportManifest.additionalProperties).toBe(false);
  });

  test('the batch number is a path segment numbered from 1 and never a body field', () => {
    const batch = fileTransferOpenApi.components.schemas.FileTransferImportBatch;
    expect(Object.keys(batch?.properties ?? {})).not.toContain('seq');
    const parameter = fileTransferOpenApi.paths[
      FILE_TRANSFER_IMPORT_ROUTES.batch.path
    ]?.put?.parameters?.find((entry) => 'name' in entry && entry.name === 'batchNumber');
    expect(parameter).toMatchObject({ in: 'path', schema: { type: 'integer', minimum: 1 } });
  });
});

describe('the refusals made before a file-transfer handler runs', () => {
  const transfers = FILE_TRANSFER_OPERATIONS.map((transfer) => {
    const operation = fileTransferOpenApi.paths[transfer.path]?.[transfer.method];
    if (operation === undefined) throw new Error(`Missing ${transfer.operationId}`);
    return { transfer, operation };
  });

  test.each(transfers)('$transfer.operationId has no catch-all response', ({ operation }) => {
    expect(Object.keys(operation.responses ?? {})).not.toContain('default');
  });

  test.each(transfers)(
    '$transfer.operationId documents the wildcard and the absence of a transfer ETag',
    ({ operation }) => {
      const conditions = operation.parameters?.filter(
        (parameter) => 'name' in parameter && parameter.name === 'If-Match',
      );
      expect(conditions).toMatchObject([
        {
          in: 'header',
          required: false,
          description: expect.stringMatching(/`\*`.*ETag.*412/),
        },
      ]);
      expect(operation.responses?.['412']).toMatchObject({
        content: { 'application/problem+json': expect.anything() },
        'x-openknowledge-problem-types': { handler: ['precondition-failed'], guard: [] },
      });
    },
  );

  test.each(transfers)(
    '$transfer.operationId lists every guard refusal in front of it as a problem under its status',
    ({ transfer, operation }) => {
      const fronting = guardRefusalsOf('cloud').filter((refusal) =>
        refusal.appliesTo({
          operationId: transfer.operationId,
          method: transfer.method.toUpperCase(),
          path: transfer.path,
          effect: undefined,
        }),
      );
      expect(fronting.length).toBeGreaterThan(0);
      for (const refusal of fronting) {
        const status = String(ERROR_STATUSES[refusal.code]);
        const response = operation.responses?.[status] as
          | {
              readonly content?: Record<string, unknown>;
              readonly headers?: Record<string, unknown>;
              readonly 'x-openknowledge-problem-types'?: { readonly guard: readonly string[] };
            }
          | undefined;
        expect(Object.keys(response?.content ?? {}), `${status} ${refusal.problem}`).toEqual([
          'application/problem+json',
        ]);
        expect(response?.['x-openknowledge-problem-types']?.guard, status).toContain(
          refusal.problem,
        );
        for (const header of Object.keys(refusal.headers))
          expect(Object.keys(response?.headers ?? {}), `${status} ${header}`).toContain(header);
      }
    },
  );
});
