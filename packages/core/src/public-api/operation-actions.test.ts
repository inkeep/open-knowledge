import { describe, expect, it } from 'vitest';
import { operationActionsFromContract } from './contract-derived-tables.ts';
import { OPERATION_ACTIONS, operationAction } from './operation-actions.ts';

describe('the action each operation declares', () => {
  it('matches the permission the contract declares for every operation that names one action', () => {
    const derived = operationActionsFromContract();
    expect(Object.keys(derived).length).toBeGreaterThan(0);
    expect(
      OPERATION_ACTIONS,
      'The operation action table is stale; run `pnpm --dir packages/core run api:snapshot` and commit the result.',
    ).toEqual(derived);
  });

  it.each([
    ['brains.trash.restore', 'edit'],
    ['brains.trash.delete', 'edit'],
    ['brains.trash.empty', 'edit'],
    ['brains.documents.delete', 'edit'],
  ] as const)('%s declares the brain action %s', (operation, action) => {
    expect(OPERATION_ACTIONS[operation]).toEqual({ resource: 'brain', action });
    expect(operationAction(operation)).toBe(action);
  });
});
