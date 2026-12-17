import { describe, expect, test } from 'vitest';
import { localApiContract } from '../local-api/contract.ts';
import { ASSET_DOWNLOAD_ERRORS } from './asset-download-openapi.ts';
import { ASSET_DOWNLOAD_ROUTES } from './brain-routes.ts';
import { publicApiContract } from './contract.ts';
import {
  PUBLIC_API_ERROR_CODES,
  PUBLIC_API_ERROR_STATUS_MAP,
  PUBLIC_API_TRANSPORT_ERROR_CODES,
} from './error-codes.ts';
import { CAUSE_FAMILIES, CAUSES, ERROR_STATUSES, isCauseCode } from './errors/causes/index.ts';
import { FILE_TRANSFER_ERRORS } from './file-transfer-openapi.ts';
import { FILE_TRANSFER_OPERATIONS } from './file-transfer-routes.ts';
import { guardRefusalsOf } from './guard-refusals.ts';
import { listPublicApiProcedures } from './procedures.ts';

const registered: ReadonlySet<string> = new Set([
  ...PUBLIC_API_ERROR_CODES,
  ...Object.keys(CAUSES),
]);

const HANDWRITTEN_ERRORS = [...FILE_TRANSFER_ERRORS, ...ASSET_DOWNLOAD_ERRORS];

const handwrittenDeclarations = [
  ...FILE_TRANSFER_OPERATIONS,
  ...Object.values(ASSET_DOWNLOAD_ROUTES).map(({ operationId }) => ({ operationId })),
].map(({ operationId }) => ({
  operationId,
  codes: HANDWRITTEN_ERRORS.filter((error) =>
    error.appliesTo({ operationId, method: 'GET', path: '', effect: undefined }),
  ).map((error) => error.code),
}));

const procedureDeclarations = listPublicApiProcedures(publicApiContract).map(
  ({ procedure, route, meta }) => ({
    operationId: route.operationId,
    codes: [
      ...Object.keys(procedure['~orpc'].errorMap),
      ...guardRefusalsOf('cloud')
        .filter((refusal) =>
          refusal.appliesTo({
            operationId: route.operationId,
            method: route.method,
            path: route.path,
            effect: meta.effect,
          }),
        )
        .map((refusal) => refusal.code),
    ],
  }),
);

const declarations = [...procedureDeclarations, ...handwrittenDeclarations];

describe('public API error codes', () => {
  test('declares only registered codes on every procedure and handwritten operation', () => {
    for (const { operationId, codes } of declarations) {
      expect(
        codes.filter((code) => !registered.has(code)),
        operationId,
      ).toEqual([]);
    }
  });

  test('registers only HTTP-kind codes that some operation or the guard refusals in front of it declare', () => {
    const declared = new Set(
      declarations.flatMap(({ codes }) => codes).filter((code) => !isCauseCode(code)),
    );
    expect([...declared].sort()).toEqual([...PUBLIC_API_ERROR_CODES].sort());
  });

  test('gives every code a public or local operation lists its own status, so none falls back to 400', () => {
    const operations = [publicApiContract, localApiContract].flatMap((contract) =>
      listPublicApiProcedures(contract),
    );
    const unmapped = operations.flatMap(({ route, procedure }) =>
      Object.keys(procedure['~orpc'].errorMap)
        .filter((code) => !Object.hasOwn(ERROR_STATUSES, code))
        .map((code) => `${route.operationId} ${code}`),
    );
    expect(operations.length).toBeGreaterThan(200);
    expect(unmapped).toEqual([]);
  });

  test('defines each cause once, under its own code', () => {
    const keys = Object.values(CAUSE_FAMILIES).flatMap((family) => Object.keys(family));
    expect(keys.length).toBe(new Set(keys).size);
    for (const [key, cause] of Object.entries(CAUSES)) expect(cause.code).toBe(key);
  });

  test('keeps transport-only codes out of the declared registry', () => {
    expect(PUBLIC_API_TRANSPORT_ERROR_CODES.filter((code) => registered.has(code))).toEqual([]);
  });

  test('maps every registered code to an HTTP error status', () => {
    for (const code of [...PUBLIC_API_ERROR_CODES, ...PUBLIC_API_TRANSPORT_ERROR_CODES]) {
      expect(Object.hasOwn(PUBLIC_API_ERROR_STATUS_MAP, code), code).toBe(true);
      expect(PUBLIC_API_ERROR_STATUS_MAP[code], code).toBeGreaterThanOrEqual(400);
    }
  });
});
