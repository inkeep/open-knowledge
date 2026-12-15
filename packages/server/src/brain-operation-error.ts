import type { BrainProblem } from './brain-responses.ts';

export class BrainOperationError extends Error {
  readonly problem: BrainProblem;

  constructor(problem: BrainProblem, options?: { cause?: unknown }) {
    super(problem.title, options);
    this.problem = problem;
    this.name = 'ProjectOperationError';
  }
}

export function operationProblem(
  status: BrainProblem['status'],
  type: BrainProblem['type'] extends `urn:openknowledge:error:${infer Name}` ? Name : never,
  title: string,
): BrainOperationError {
  return new BrainOperationError({ status, type: `urn:openknowledge:error:${type}`, title });
}

export function payloadTooLarge(
  title: string,
  size?: { readonly bytes: number; readonly maxBytes?: number },
): BrainOperationError {
  return new BrainOperationError({
    status: 413,
    type: 'urn:openknowledge:error:payload-too-large',
    title,
    ...(size === undefined ? {} : { options: { extensions: size } }),
  });
}

export function brainNotInSync(): BrainOperationError {
  return operationProblem(503, 'brain-busy', "The brain's files are not in sync yet; try again.");
}

export class FolderHeldByGitError extends Error {
  readonly held: string;
  readonly clearsByItself: boolean;

  constructor(held: string, clearsByItself: boolean) {
    super(`Git holds the brain folder: ${held}`);
    this.name = 'FolderHeldByGitError';
    this.held = held;
    this.clearsByItself = clearsByItself;
  }
}

export class CommittedChangeError extends Error {
  readonly extensions: Readonly<Record<string, unknown>>;

  constructor(cause: unknown, stoppedAt: string, report: Readonly<Record<string, unknown>>) {
    super('A later step failed after the change committed.', { cause });
    this.extensions = { ...report, stoppedAt, committed: true };
    this.name = 'CommittedChangeError';
  }
}
