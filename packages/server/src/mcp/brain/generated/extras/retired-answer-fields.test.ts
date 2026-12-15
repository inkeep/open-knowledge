import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { UNEXPOSED_OPERATIONS } from '../../unexposed-operations.ts';
import { withoutRetiredFields } from './retired-answer-fields.ts';

const declaring = listPublicApiProcedures(publicApiContract).filter(
  (entry) => (entry.meta.mcp?.retired ?? []).length > 0,
);

function declaredKeys(schema: unknown): string[] {
  if (typeof schema !== 'object' || schema === null) return [];
  const node = schema as { properties?: object; anyOf?: unknown[]; oneOf?: unknown[] };
  return [
    ...Object.keys(node.properties ?? {}),
    ...(node.anyOf ?? []).flatMap(declaredKeys),
    ...(node.oneOf ?? []).flatMap(declaredKeys),
  ];
}

test('some served operations declare retired answer fields', () => {
  expect(declaring.length).toBeGreaterThan(0);
});

test.each(declaring.map((entry) => [entry.route.operationId, entry] as const))(
  '%s no longer declares the answer fields it retires, and is served as a tool',
  (operationId, entry) => {
    const declared = declaredKeys(z.toJSONSchema(entry.output ?? z.never(), { io: 'output' }));
    for (const field of entry.meta.mcp?.retired ?? []) expect(declared).not.toContain(field);
    expect(Object.keys(UNEXPOSED_OPERATIONS)).not.toContain(operationId);
  },
);

test('drops only the retired fields and returns other answers unchanged', () => {
  const fit = withoutRetiredFields(['operationId']);
  if (fit === undefined) throw new Error('A retired field list builds a projection');
  const current = { brainId: 'b' };
  expect(fit(current)).toBe(current);
  expect(fit({ ...current, operationId: 'op_1', laterField: 1 })).toEqual({
    ...current,
    laterField: 1,
  });
  expect(withoutRetiredFields(undefined)).toBeUndefined();
  expect(withoutRetiredFields([])).toBeUndefined();
});
