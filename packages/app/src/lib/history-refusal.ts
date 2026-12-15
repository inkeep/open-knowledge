import {
  classifyPublicApiError,
  isPublicApiAnswerObject,
} from '@inkeep/openknowledge-core/public-api';
import { ProblemDetailsSchema, type ProblemType } from '@inkeep/openknowledge-core/schemas/api';
import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';

export type HistoryRefusal = 'unavailable' | 'unreadable';

const REFUSAL_BY_PROBLEM_TYPE = new Map<string, HistoryRefusal>([
  ['urn:openknowledge:error:history-unavailable', 'unavailable'],
  ['urn:openknowledge:error:version-unreadable', 'unreadable'],
] satisfies [ProblemType, HistoryRefusal][]);

function historyRefusalOfProblemType(type: string): HistoryRefusal | null {
  return REFUSAL_BY_PROBLEM_TYPE.get(type) ?? null;
}

export function historyRefusalOfError(error: unknown): HistoryRefusal | null {
  const failure = classifyPublicApiError(error);
  if (!failure.defined || !isPublicApiAnswerObject(failure.data)) return null;
  const { type } = failure.data;
  return typeof type === 'string' ? historyRefusalOfProblemType(type) : null;
}

export function historyRefusalMessage(refusal: HistoryRefusal): MessageDescriptor {
  switch (refusal) {
    case 'unavailable':
      return msg`Temporarily unavailable, try again.`;
    case 'unreadable':
      return msg`This version can no longer be read.`;
  }
}

export function historyRefusalCopy(refusal: HistoryRefusal): string {
  return t(historyRefusalMessage(refusal));
}

export function earlierVersionRefusalCopy(refusal: HistoryRefusal): string {
  switch (refusal) {
    case 'unavailable':
      return t`Changes can't be shown because the earlier version is temporarily unavailable. Try again.`;
    case 'unreadable':
      return t`Changes can't be shown because the earlier version can no longer be read.`;
  }
}

export function earlierVersionUnavailableRetryingCopy(): string {
  return t`Changes can't be shown because the earlier version is temporarily unavailable. This will load automatically.`;
}

export function historyUnavailableRetryingCopy(): string {
  return t`Temporarily unavailable. This will load automatically.`;
}

export interface RestoreFailure {
  readonly detail: string;
  readonly refusal: HistoryRefusal | null;
}

export async function restoreFailureOf(response: Response): Promise<RestoreFailure> {
  const body: unknown = await response.json().catch(() => undefined);
  const problem = ProblemDetailsSchema.safeParse(body);
  if (!problem.success) return { detail: `HTTP ${response.status}`, refusal: null };
  const refusal = historyRefusalOfProblemType(problem.data.type);
  return { detail: refusal === null ? problem.data.title : historyRefusalCopy(refusal), refusal };
}
