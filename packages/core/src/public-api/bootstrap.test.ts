import { expect, test } from 'vitest';
import { publicApiContract } from './contract.ts';
import { getPublicApiMeta } from './define.ts';
import { listPublicApiProcedures } from './procedures.ts';

test('brain bootstrap is an unlisted alpha read under v1', () => {
  const bootstrap = listPublicApiProcedures(publicApiContract).find(
    ({ route }) => route.operationId === 'brains_bootstrap_get',
  );
  expect(bootstrap).toBeDefined();
  if (bootstrap === undefined) throw new Error('The brain bootstrap operation is missing.');
  expect(bootstrap.route).toMatchObject({
    method: 'GET',
    path: '/v1/brains/{brainId}/bootstrap',
  });
  expect(getPublicApiMeta(bootstrap.procedure)).toMatchObject({
    unlisted: true,
    stability: 'alpha',
    effect: 'read',
  });
});
