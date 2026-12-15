import { describe, expect, test } from 'vitest';
import type { ExecCallOutcome } from '../../../bash/exec-call.ts';
import { commitFailure } from './commit-failure.ts';

function refused(): ExecCallOutcome {
  return {
    kind: 'refused',
    run: {
      refusal: {
        code: 'project-changed',
        op: 'commit',
        path: 'b.json',
        retryable: true,
      },
    },
  } as unknown as ExecCallOutcome;
}

describe('a refused commit', () => {
  test('with nothing saved says nothing was applied and keeps its retry', () => {
    expect(commitFailure(refused(), 'The restore', 'restore-failed')).toEqual({
      code: 'project-changed',
      message: 'The restore was refused. Nothing was applied.',
      retryable: true,
    });
  });
});
