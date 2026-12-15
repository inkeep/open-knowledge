import { localEndpointContract, localServerContract } from '@inkeep/openknowledge-core/local-api';
import {
  isCauseCode,
  isErrorName,
  listPublicApiProcedures,
  publicApiContract,
  publicApiErrorType,
} from '@inkeep/openknowledge-core/public-api';
import { currentErrorCode } from '@inkeep/openknowledge-server/brain-forwarding';
import { EXEC_REFUSAL_CODES } from '@inkeep/openknowledge-server/brain-tool-definitions';
import { expect, test } from 'vitest';
import * as z from 'zod';
import { RELAYED_ERROR_CODES } from '../../../server/src/mcp/brain/federated/relay.ts';
import exitCodes from './exit-codes.json' with { type: 'json' };
import { EARLIER_SERVER_CODES } from './output.ts';

const earlierServerCodes: ReadonlySet<string> = new Set(EARLIER_SERVER_CODES);

function isEarlierServerCode(code: string): boolean {
  return earlierServerCodes.has(code);
}

const PROBLEM_TYPE = /^urn:openknowledge:error:(.+)$/;

function listedName(type: string): boolean {
  const name = PROBLEM_TYPE.exec(type)?.[1];
  return name !== undefined && isErrorName(name);
}

function objectVariants(schema: unknown): z.ZodObject[] {
  if (schema instanceof z.ZodOptional) return objectVariants(schema.unwrap());
  if (schema instanceof z.ZodObject) return [schema];
  if (schema instanceof z.ZodUnion) return schema.options.flatMap(objectVariants);
  return [];
}

function literals(schema: unknown): string[] {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault)
    return literals(schema.def.innerType);
  if (schema instanceof z.ZodLiteral) return [...schema.values].map(String);
  if (schema instanceof z.ZodEnum) return schema.options.map(String);
  if (schema instanceof z.ZodUnion) return schema.options.flatMap(literals);
  return [];
}

const procedures = [publicApiContract, localServerContract, localEndpointContract].flatMap(
  (contract) => listPublicApiProcedures(contract),
);

function contractRefusalProblems(): string[] {
  const problems: string[] = [];
  for (const { route, procedure } of procedures) {
    const errorMap = procedure['~orpc'].errorMap as Record<string, { data?: unknown } | undefined>;
    for (const [code, config] of Object.entries(errorMap)) {
      const where = `${route.operationId} ${code}`;
      if (!listedName(publicApiErrorType(code, undefined)))
        problems.push(`${where}: answers an unlisted name`);
      if (config?.data === undefined || isCauseCode(code)) continue;
      const variants = objectVariants(config.data);
      if (variants.length === 0) problems.push(`${where}: data is not an object`);
      for (const variant of variants) {
        const type = variant.shape.type;
        if (type === undefined) {
          problems.push(`${where}: data declares no type`);
          continue;
        }
        if (!(type instanceof z.ZodOptional)) continue;
        const reasons = literals(variant.shape.reason);
        for (const data of reasons.length === 0 ? [{}] : reasons.map((reason) => ({ reason }))) {
          const sent = publicApiErrorType(code, data);
          if (!listedName(sent)) problems.push(`${where}: sends the unlisted ${sent}`);
          if (!type.safeParse(sent).success)
            problems.push(`${where}: data type refuses the ${sent} the server sends`);
        }
      }
    }
  }
  return problems;
}

test('the contract walk reaches every /v1 operation', () => {
  expect(procedures.length).toBeGreaterThan(200);
});

test('every refusal the /v1 contract declares carries a listed problem type', () => {
  expect(contractRefusalProblems()).toEqual([]);
});

test('every code the relay, exec and CLI exit tables answer with is on the error name list', () => {
  const cliCodes = Object.values(exitCodes).flatMap((table) => Object.keys(table));
  const unlisted = [
    ...RELAYED_ERROR_CODES.filter((code) => !isErrorName(code)).map((code) => `relay ${code}`),
    ...EXEC_REFUSAL_CODES.filter(({ code }) => !isErrorName(code)).map(
      ({ code }) => `exec ${code}`,
    ),
    ...cliCodes
      .filter((code) => !isErrorName(currentErrorCode(code)) && !isEarlierServerCode(code))
      .map((code) => `cli exit table ${code}`),
  ];
  expect(unlisted).toEqual([]);
});
