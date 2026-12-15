import type { BrainOpenRefusal } from './brain-open-refusal.ts';
import { problem } from './http/problem.ts';
import type { ServerMutationShuttingDownError } from './server-content-policy.ts';

export function brainOpenRefusalProblem(refusal: BrainOpenRefusal): Response {
  const { type } = refusal.failureClass();
  const { detail, retryAfterSeconds } = refusal.data;
  return problem(503, type, refusal.message, {
    ...(detail === undefined ? {} : { detail }),
    ...(retryAfterSeconds === undefined
      ? {}
      : { extraHeaders: { 'Retry-After': String(retryAfterSeconds) } }),
  });
}

export function brainShuttingDownProblem(error: ServerMutationShuttingDownError): Response {
  return problem(503, error.problemType, error.message, { extraHeaders: { connection: 'close' } });
}
