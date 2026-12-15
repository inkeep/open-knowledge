import type { AnyContractRouter } from '@orpc/contract';
import { expect, test } from 'vitest';
import type { z } from 'zod';
import { localApiContract } from '../local-api/contract.ts';
import { localApiOpenApiDocument } from '../local-api-openapi.ts';
import { publicApiOpenApiDocument } from '../public-api-openapi.ts';
import { ASSET_DOWNLOAD_ROUTES } from './asset-download-routes.ts';
import { publicApiContract } from './contract.ts';
import { FILE_TRANSFER_OPERATIONS } from './file-transfer-routes.ts';
import { listPublicApiProcedures } from './procedures.ts';

type PublishedOperation = {
  readonly operationId?: string;
  readonly responses?: Record<string, unknown>;
};

type PublishedDocument = {
  readonly paths: Record<string, Record<string, PublishedOperation>>;
};

const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'query', 'head']);

const PROCEDURES = [publicApiContract, localApiContract].flatMap((contract) =>
  listPublicApiProcedures(contract as AnyContractRouter),
);

const DECLARED = new Map(
  PROCEDURES.map(
    ({ route, meta }) => [route.operationId, [...(meta.successStatuses ?? [])].sort()] as const,
  ),
);

type SchemaNode = { readonly _zod: { readonly def: Record<string, unknown> } };

function statusesAnswered(schema: z.ZodType | undefined): number[] {
  const found = new Set<number>();
  const visit = (node: SchemaNode | undefined) => {
    const def = node?._zod.def;
    if (def === undefined) return;
    if (def.type === 'union') {
      for (const option of def.options as SchemaNode[]) visit(option);
      return;
    }
    if (def.type !== 'object') return;
    const status = (def.shape as Record<string, SchemaNode | undefined>).status;
    const statusDef = status?._zod.def;
    if (statusDef === undefined) found.add(200);
    else if (statusDef.type === 'literal')
      for (const value of statusDef.values as unknown[])
        if (typeof value === 'number') found.add(value);
  };
  visit(schema as SchemaNode | undefined);
  return [...found].filter((status) => status >= 200 && status < 300).sort();
}

const DETAILED_ANSWERS = new Map(
  PROCEDURES.filter(({ route }) => route.outputStructure === 'detailed').map(
    ({ route, output }) => [route.operationId, statusesAnswered(output)] as const,
  ),
);

const RAW_OPERATIONS = new Map<string, readonly number[]>([
  ...FILE_TRANSFER_OPERATIONS.map(
    ({ operationId, successStatuses }) => [operationId, successStatuses] as const,
  ),
  ...Object.values(ASSET_DOWNLOAD_ROUTES).map(
    ({ operationId, successStatuses }) => [operationId, successStatuses] as const,
  ),
]);

function publishedOperations(document: PublishedDocument) {
  return Object.values(document.paths).flatMap((methods) =>
    Object.entries(methods)
      .filter(([method]) => HTTP_METHODS.has(method))
      .map(([, operation]) => ({
        operationId: operation.operationId ?? '',
        published: Object.keys(operation.responses ?? {})
          .map(Number)
          .filter((status) => status >= 200 && status < 300)
          .sort(),
      })),
  );
}

test.for([
  ['public', publicApiOpenApiDocument],
  ['local', localApiOpenApiDocument],
] as const)(
  'every operation the %s document publishes answers exactly its published success statuses: a procedure as declared, a detailed reply as its output schema allows, and a raw route as its route declares',
  ([, document]) => {
    const operations = publishedOperations(document as PublishedDocument);
    expect(operations.length).toBeGreaterThan(0);
    const mismatched = operations.flatMap(({ operationId, published }) => {
      const raw = RAW_OPERATIONS.get(operationId);
      const declared =
        DECLARED.get(operationId) ?? (raw === undefined ? undefined : [...raw].sort());
      const answered = DETAILED_ANSWERS.get(operationId) ?? declared;
      return declared !== undefined &&
        published.join() === declared.join() &&
        published.join() === answered?.join()
        ? []
        : [{ operationId, published, declared, answered }];
    });
    expect(mismatched).toEqual([]);
  },
);

test('a detailed reply that can answer 201 and 200 is checked against its output schema', () => {
  expect(DETAILED_ANSWERS.get('brains_files_import')).toEqual([200, 201]);
});
