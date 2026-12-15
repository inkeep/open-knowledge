import type { ProblemType } from '@inkeep/openknowledge-core';
import type { BrainRefusalReason } from '@inkeep/openknowledge-core/public-api';
import { NestedBrainScopeError } from './brain-content-scope.ts';
import {
  BrainOperationRefusal,
  type BrainRefusalDetails,
  isRefusalStatus,
} from './brain-request-refusal.ts';
import { SymlinkEscapeError } from './fs-safety.ts';
import { ContentScopeAdmissionError } from './server-content-policy.ts';

export function problemRefusal(
  status: number,
  type: ProblemType,
  title: string,
  options: {
    readonly details?: BrainRefusalDetails;
    readonly cause?: unknown;
    readonly lasting?: boolean;
    readonly reason?: BrainRefusalReason;
  } = {},
): Error {
  const { cause } = options;
  if (cause instanceof NestedBrainScopeError || cause instanceof ContentScopeAdmissionError)
    return cause;
  if (status === 500 && cause instanceof SymlinkEscapeError) return cause;
  if (isRefusalStatus(status)) return new BrainOperationRefusal(status, type, title, options);
  return new Error(title, options.cause === undefined ? undefined : { cause: options.cause });
}
