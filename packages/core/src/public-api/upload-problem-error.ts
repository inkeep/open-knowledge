import { ORPCError } from '@orpc/client';
import {
  type UploadProblemCode,
  type UploadProblemFields,
  uploadProblemAnswer,
} from '../uploads/problem-answer.ts';
import { causeOf, type RetryAfterCauseCode } from './errors/causes/index.ts';

export function uploadProblemError(
  problem: UploadProblemFields,
  message: string,
): ORPCError<UploadProblemCode, unknown> {
  const { code, data } = uploadProblemAnswer(problem);
  return new ORPCError<UploadProblemCode, unknown>(code, { message, data });
}

export type UploadRetryAfterCode = Extract<
  UploadProblemCode,
  RetryAfterCauseCode | 'TOO_MANY_REQUESTS' | 'SERVICE_UNAVAILABLE'
>;

export function takesRetryAfter(
  error: ORPCError<UploadProblemCode, unknown>,
): error is ORPCError<UploadRetryAfterCode, unknown> {
  return (
    error.code === 'TOO_MANY_REQUESTS' ||
    error.code === 'SERVICE_UNAVAILABLE' ||
    (causeOf(error.code)?.retryable ?? false) !== false
  );
}
