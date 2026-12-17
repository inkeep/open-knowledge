import {
  type AgentWriteOutcomeFields,
  type DocNoticeHoldCause,
  folderSyncPauseAdvice,
  type ProblemType,
  type ReconcileMergeOutcome,
} from '@inkeep/openknowledge-core';
import type { FolderSyncPause } from '@inkeep/openknowledge-core/schemas/cc1';
import type {
  AgentWriteIntake,
  AgentWriteSettle,
  FailedWriteKind,
  HeldPathKind,
} from './agent-write-disk.ts';
import type { HeldSaveReason } from './held-save-reason.ts';

const APPLIED: AgentWriteOutcomeFields = {
  outcome: 'applied',
  saved: true,
  nextStep: 'none',
};

const APPLIED_WITH_DIVERGENCE: AgentWriteOutcomeFields = {
  outcome: 'applied',
  saved: true,
  nextStep: 're-read',
};

const MERGED_FIRST: AgentWriteOutcomeFields = {
  outcome: 'merged-first',
  saved: true,
  nextStep: 're-read',
};

const BOTH_KEPT: AgentWriteOutcomeFields = {
  outcome: 'both-kept',
  saved: true,
  nextStep: 're-read',
};

const PROJECTION_HELD: AgentWriteOutcomeFields = {
  outcome: 'projection-held',
  saved: false,
  nextStep: 're-read',
};

const PROJECTION_HELD_NONE: AgentWriteOutcomeFields = {
  outcome: 'projection-held',
  saved: false,
  nextStep: 'none',
};

const REFUSED_RETRY: AgentWriteOutcomeFields = {
  outcome: 'refused',
  saved: false,
  nextStep: 'retry',
};

const REFUSED_RE_READ: AgentWriteOutcomeFields = {
  outcome: 'refused',
  saved: false,
  nextStep: 're-read',
};

const REFUSED_NONE: AgentWriteOutcomeFields = {
  outcome: 'refused',
  saved: false,
  nextStep: 'none',
};

export const SKILL_FILE_HOLD_OUTCOMES = {
  unreadable: REFUSED_NONE,
  not_utf8: REFUSED_NONE,
  no_history_or_backup: REFUSED_NONE,
  keeps_changing: REFUSED_RE_READ,
} as const satisfies Record<DocNoticeHoldCause, AgentWriteOutcomeFields>;

export const REFUSAL_OUTCOMES = {
  'urn:openknowledge:error:concurrent-overwrite-refused': REFUSED_RETRY,
  'urn:openknowledge:error:too-many-agent-sessions': REFUSED_RETRY,
  'urn:openknowledge:error:brain-busy': REFUSED_RETRY,
  'urn:openknowledge:error:brain-open-failed': REFUSED_NONE,
  'urn:openknowledge:error:document-not-found': REFUSED_RETRY,
  'urn:openknowledge:error:reserved-document-name': REFUSED_RETRY,
  'urn:openknowledge:error:frontmatter-malformed': REFUSED_RETRY,
  'urn:openknowledge:error:frontmatter-edit-not-supported': REFUSED_RETRY,
  'urn:openknowledge:error:invalid-frontmatter-patch': REFUSED_RETRY,
  'urn:openknowledge:error:target-not-found': REFUSED_RE_READ,
  'urn:openknowledge:error:stale-target': REFUSED_RE_READ,
  'urn:openknowledge:error:document-removed': REFUSED_RE_READ,
  'urn:openknowledge:error:document-in-conflict': REFUSED_NONE,
} as const satisfies Partial<Record<ProblemType, AgentWriteOutcomeFields>>;

const REFUSAL_OUTCOMES_BY_TYPE: ReadonlyMap<string, AgentWriteOutcomeFields> = new Map(
  Object.entries(REFUSAL_OUTCOMES),
);

export function outcomeOfRefusalType(type: unknown): AgentWriteOutcomeFields | undefined {
  return typeof type === 'string' ? REFUSAL_OUTCOMES_BY_TYPE.get(type) : undefined;
}

export function outcomeOfSavedWrite(
  beforeWrite:
    | { readonly reconciled: boolean; readonly mergeOutcome?: ReconcileMergeOutcome }
    | undefined,
  atSave: ReconcileMergeOutcome | null,
  landedWithDivergence = false,
): AgentWriteOutcomeFields {
  if (beforeWrite?.mergeOutcome === 'both-kept' || atSave === 'both-kept') return BOTH_KEPT;
  if (beforeWrite?.reconciled === true || atSave !== null) return MERGED_FIRST;
  return landedWithDivergence ? APPLIED_WITH_DIVERGENCE : APPLIED;
}

const NOT_UTF8_CAUSE = 'The file on disk is not valid UTF-8 text';

export type HeldSave =
  | { readonly reason: 'pending-held-path'; readonly heldKind: HeldPathKind }
  | { readonly reason: 'pending-write-error'; readonly heldKind: FailedWriteKind }
  | {
      readonly reason: 'pending-branch-pause';
      readonly pause: FolderSyncPause;
      readonly heldKind?: never;
    }
  | {
      readonly reason: Exclude<
        HeldSaveReason,
        'pending-held-path' | 'pending-write-error' | 'pending-branch-pause'
      >;
      readonly heldKind?: never;
    };

const HELD_SAVE_OUTCOMES: Readonly<Record<HeldSaveReason, AgentWriteOutcomeFields>> = {
  'pending-conflict': REFUSED_NONE,
  'pending-not-utf8': REFUSED_NONE,
  'pending-held-path': REFUSED_NONE,
  'pending-write-error': PROJECTION_HELD,
  'pending-branch-pause': PROJECTION_HELD_NONE,
};

type HostWriteHold = HeldSave & { readonly cause: string | undefined };

export function holdOfHostWrite(settle: AgentWriteSettle): HostWriteHold | undefined {
  if (settle.saved) return undefined;
  switch (settle.reason) {
    case 'held':
    case 'fenced':
    case 'late':
      return undefined;
    case 'conflict':
      return settle.intakeRefusal === 'invalid-utf8'
        ? { reason: 'pending-not-utf8', cause: NOT_UTF8_CAUSE }
        : { reason: 'pending-conflict', cause: undefined };
    case 'path-held':
      return { reason: 'pending-held-path', cause: settle.cause, heldKind: settle.heldKind };
    case 'write-error':
      return { reason: 'pending-write-error', cause: settle.cause, heldKind: settle.heldKind };
    case 'branch-paused':
      return {
        reason: 'pending-branch-pause',
        cause: folderSyncPauseAdvice(settle.pause).cause,
        pause: settle.pause,
      };
    default:
      return assertNeverUnsavedHostWrite(settle);
  }
}

function assertNeverUnsavedHostWrite(settle: never): never {
  throw new Error(`Unknown unsaved host write: ${JSON.stringify(settle)}`);
}

export function outcomeOfHostWrite(
  before: AgentWriteIntake | undefined,
  settle: AgentWriteSettle,
  landedWithDivergence: boolean,
): AgentWriteOutcomeFields {
  if (!settle.saved) {
    const hold = holdOfHostWrite(settle);
    return hold === undefined ? PROJECTION_HELD : HELD_SAVE_OUTCOMES[hold.reason];
  }
  return outcomeOfSavedWrite(
    before?.kind === 'taken-in'
      ? { reconciled: true, mergeOutcome: before.mergeOutcome }
      : undefined,
    settle.atSave?.mergeOutcome ?? null,
    landedWithDivergence,
  );
}
