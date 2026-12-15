import type { CloudConvertProblem } from '@inkeep/openknowledge-core/desktop-bridge';

export class ConvertProblemError extends Error {
  override readonly name = 'ConvertProblemError';
  readonly problem: CloudConvertProblem;
  constructor(problem: CloudConvertProblem, message: string, options?: ErrorOptions) {
    super(message, options);
    this.problem = problem;
  }
}

export class ConvertStoppedError extends Error {
  override readonly name = 'ConvertStoppedError';
}

export function isConvertSignal(err: unknown): boolean {
  return err instanceof ConvertProblemError || err instanceof ConvertStoppedError;
}
