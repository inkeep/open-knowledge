import type { AnyContractRouter, AnySchema } from '@orpc/contract';
import { describe, expect, it } from 'vitest';
import { localApiContract } from '../local-api/contract.ts';
import { publicApiContract } from './contract.ts';
import { withForwardCompatibleResponses } from './forward-compatible.ts';
import { listPublicApiProcedures } from './procedures.ts';

const refusal = {
  issues: [{ path: ['content'], message: 'C0 U+0000; zero-based UTF-16 offset 1.' }],
  contentControlAdmission: true,
};

function badRequestData(procedure: { '~orpc': { errorMap: object } }): AnySchema | undefined {
  const declared: unknown = Reflect.get(procedure['~orpc'].errorMap, 'BAD_REQUEST');
  if (typeof declared !== 'object' || declared === null) return undefined;
  return Reflect.get(declared, 'data') as AnySchema | undefined;
}

async function keepsTheMarker(data: AnySchema | undefined): Promise<boolean> {
  if (data === undefined) return false;
  const read = await data['~standard'].validate(refusal);
  return (
    read.issues === undefined &&
    typeof read.value === 'object' &&
    read.value !== null &&
    Reflect.get(read.value, 'contentControlAdmission') === true
  );
}

const UNDECLARED_INPUT_REFUSALS: ReadonlySet<string> = new Set([
  'local_device_brains_settings_get',
]);

async function markerVerdicts(contract: AnyContractRouter) {
  const verdicts: { operationId: string; keeps: boolean }[] = [];
  for (const { route, procedure, input } of listPublicApiProcedures(
    withForwardCompatibleResponses(contract, 'full'),
  )) {
    if (input === undefined) continue;
    verdicts.push({
      operationId: route.operationId,
      keeps: await keepsTheMarker(badRequestData(procedure)),
    });
  }
  return verdicts;
}

describe('a control character refusal read through response validation', () => {
  it.each([
    ['public', publicApiContract],
    ['local', localApiContract],
  ])(
    'keeps contentControlAdmission for every %s operation that validates an input, bar the listed ones that declare no input refusal',
    async (_name, contract) => {
      const verdicts = await markerVerdicts(contract);
      expect(
        verdicts
          .filter(({ operationId, keeps }) => !keeps && !UNDECLARED_INPUT_REFUSALS.has(operationId))
          .map(({ operationId }) => operationId),
      ).toEqual([]);
      expect(
        verdicts
          .filter(({ operationId, keeps }) => keeps && UNDECLARED_INPUT_REFUSALS.has(operationId))
          .map(({ operationId }) => operationId),
      ).toEqual([]);
      expect(verdicts.length).toBeGreaterThan(0);
    },
  );

  it('lists only operations that exist', async () => {
    const known = new Set(
      [
        ...(await markerVerdicts(publicApiContract)),
        ...(await markerVerdicts(localApiContract)),
      ].map(({ operationId }) => operationId),
    );
    expect([...UNDECLARED_INPUT_REFUSALS].filter((operationId) => !known.has(operationId))).toEqual(
      [],
    );
  });
});
