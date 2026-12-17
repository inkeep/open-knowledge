import type {
  ProblemType,
  SkillMoveStateCode,
  SkillRetentionLedgerCode,
  SkillSourceStateCode,
} from '@inkeep/openknowledge-core';
import type { BrainRefusalReason } from '@inkeep/openknowledge-core/public-api';
import type { BrainRefusalDetails } from './brain-request-refusal.ts';
import { problemRefusal } from './problem-refusal.ts';

function refusalStatus(status: number): number {
  switch (status) {
    case 413:
    case 415:
    case 422:
    case 501:
      return 400;
    case 502:
      return 503;
    default:
      return status;
  }
}

export function skillRefusal(
  status: number,
  type: ProblemType,
  title: string,
  options: { readonly details?: BrainRefusalDetails; readonly cause?: unknown } = {},
): Error {
  return problemRefusal(refusalStatus(status), type, title, options);
}

export const INVALID_SKILL_NAME_TITLE =
  'Invalid skill name: lowercase letters, digits, and hyphens only (≤64 chars; no slashes, dots, spaces, or uppercase).';

export type SkillMoveStepCode = 'NAME_COLLISION' | 'CONCURRENT_OPERATION';

export interface SkillMoveScopeFailureData {
  readonly reason: BrainRefusalReason;
  readonly code?: SkillMoveStepCode;
  readonly detail?: string;
  readonly moveState: SkillMoveStateCode;
  readonly droppedLocations: string[];
  readonly sourceState?: SkillSourceStateCode;
  readonly retentionLedger?: SkillRetentionLedgerCode;
}

export type SkillMoveScopeFailureStatus = 400 | 404 | 409 | 500;

export class SkillMoveScopeFailure extends Error {
  override readonly name = 'SkillMoveScopeFailure';
  readonly status: SkillMoveScopeFailureStatus;
  readonly data: SkillMoveScopeFailureData;

  constructor(
    status: SkillMoveScopeFailureStatus,
    title: string,
    data: SkillMoveScopeFailureData,
    cause?: unknown,
  ) {
    super(title, cause === undefined ? undefined : { cause });
    this.status = status;
    this.data = data;
  }
}
