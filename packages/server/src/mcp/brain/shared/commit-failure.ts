import type { ErrorName } from '@inkeep/openknowledge-core/public-api';
import type { ExecCallOutcome } from '../../../bash/exec-call.ts';
import { NOTHING_APPLIED } from '../../../bash/refusals.ts';
import { brainPath } from './paths.ts';
import type { ToolError } from './schemas.ts';

export function commitFailure(
  outcome: ExecCallOutcome,
  action: string,
  failedCode: ErrorName,
): ToolError | undefined {
  switch (outcome.kind) {
    case 'ran':
      return outcome.run.exitCode === 0
        ? undefined
        : { code: failedCode, message: `${action} did not apply.`, retryable: false };
    case 'refused': {
      const { refusal } = outcome.run;
      return {
        code: refusal.code,
        message:
          refusal.detail === undefined
            ? `${action} was refused. ${NOTHING_APPLIED}`
            : `${action} was refused at ${brainPath(refusal.path)}: ${refusal.detail.replace(/\.?$/, '.')} ${NOTHING_APPLIED}`,
        retryable: refusal.retryable,
      };
    }
    case 'busy':
      return outcome.error;
    case 'duplicate':
      return undefined;
  }
}
