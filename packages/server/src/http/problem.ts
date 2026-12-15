import type { ProblemType } from '@inkeep/openknowledge-core';
import type { BrainProblem } from '../brain-responses.ts';
import type { HttpErrorStatus } from './error-response.ts';

export function problem(
  status: HttpErrorStatus,
  type: ProblemType,
  title: string,
  options?: BrainProblem['options'],
): Response {
  return Response.json(
    {
      type,
      title,
      status,
      instance: `urn:uuid:${crypto.randomUUID()}`,
      ...(options?.detail ? { detail: options.detail } : {}),
      ...options?.extensions,
    },
    {
      status,
      headers: {
        'Content-Type': 'application/problem+json',
        'X-Content-Type-Options': 'nosniff',
        ...options?.extraHeaders,
      },
    },
  );
}
