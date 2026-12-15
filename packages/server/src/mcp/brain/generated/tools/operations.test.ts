import { expect, test, vi } from 'vitest';
import { operationOutputJsonSchema } from '../../shared/open-output.ts';
import { apiOperationsOf, chosenOpKind } from './operations.ts';

vi.mock(import('../../shared/open-output.ts'), { spy: true });

const conversionsAtStartup = vi.mocked(operationOutputJsonSchema).mock.calls.length;

test('reading an operation name leaves schema generation to the first catalog lookup', () => {
  expect(chosenOpKind({ op: { kind: 'get' } })).toBe('get');
  expect(conversionsAtStartup).toBe(0);
  expect(operationOutputJsonSchema).not.toHaveBeenCalled();

  const brains = apiOperationsOf('brains');
  expect(brains.some(({ op }) => op === 'get')).toBe(true);
  const conversions = vi.mocked(operationOutputJsonSchema).mock.calls.length;
  expect(conversions).toBeGreaterThan(0);
  expect(apiOperationsOf('brains')).toBe(brains);
  expect(operationOutputJsonSchema).toHaveBeenCalledTimes(conversions);
});
