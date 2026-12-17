import {
  BRAIN_FULL_AGENT_MESSAGE,
  BRAIN_STORAGE_FULL_REASON,
  brainNearFullAgentMessage,
  STORAGE_LIMIT_REACHED_MESSAGES,
  STORAGE_LIMIT_REACHED_REASON,
} from '@inkeep/openknowledge-core/cloud-constants';
import {
  type BrainLimitedAction,
  type BrainLimitStatuses,
  brainActionLimitReached,
  type CapacityNoticeAnswer,
  type EntitlementLimitName,
  type PublicApiHandlerOutputs,
  WITHIN_EVERY_LIMIT,
} from '@inkeep/openknowledge-core/public-api';
import { classifyOperationError } from '../operation-error-kind.ts';
import { getLogger } from '../runtime-logger.ts';
import { AgentWriteRefusedError } from './providers.ts';

const log = getLogger('brain-capacity');

export const BRAIN_CAPACITY_STATES = ['ok', 'warn', 'critical', 'exhausted'] as const;

export type BrainCapacityState = (typeof BRAIN_CAPACITY_STATES)[number];

export interface BrainCapacityReader {
  snapshot(): BrainCapacitySnapshot;
}

export const CAPACITY_THRESHOLDS = {
  warn: 0.7,
  critical: 0.85,
  exhausted: 0.95,
  hysteresis: 0.03,
} as const;

export type BrainGrowthKind =
  | 'collab-edit'
  | 'agent-write'
  | 'undo-write'
  | 'exec-commit'
  | 'doc-create'
  | 'doc-rename'
  | 'comment'
  | 'asset-upload'
  | 'sync-batch'
  | 'project-import';

export interface BrainCapacitySnapshot {
  readonly bytes: number;
  readonly limitBytes: number;
  readonly ratio: number;
  readonly state: BrainCapacityState;
  readonly sampledAt: number;
}

export type BrainUsageDetails = PublicApiHandlerOutputs['brains']['usage']['get'];

export type BrainSpaceState = BrainUsageDetails['state'];

const PUBLIC_SPACE_STATE = {
  ok: 'ok',
  warn: 'ok',
  critical: 'near_full',
  exhausted: 'full',
} as const satisfies Record<BrainCapacityState, BrainSpaceState>;

const basisPoints = (fraction: number): number => Math.round(fraction * 10_000);

const STOP_BASIS_POINTS = basisPoints(CAPACITY_THRESHOLDS.exhausted);
const WARN_AT_BASIS_POINTS = basisPoints(CAPACITY_THRESHOLDS.critical);

const RESUME_BELOW_BASIS_POINTS: Partial<Record<BrainCapacityState, number>> = {
  critical: basisPoints(CAPACITY_THRESHOLDS.critical - CAPACITY_THRESHOLDS.hysteresis),
  exhausted: basisPoints(CAPACITY_THRESHOLDS.exhausted - CAPACITY_THRESHOLDS.hysteresis),
};

const bytesAt = (limitBytes: number, points: number): number =>
  Math.ceil((limitBytes * points) / 10_000);

export function brainSpaceOf(snapshot: BrainCapacitySnapshot): BrainUsageDetails {
  const space = {
    state: PUBLIC_SPACE_STATE[snapshot.state],
    usedBytes: snapshot.bytes,
    sampledAt: new Date(snapshot.sampledAt).toISOString(),
  };
  if (!Number.isFinite(snapshot.limitBytes))
    return { ...space, stopBytes: null, warnAtBytes: null, resumeBelowBytes: null };
  const resumePoints = RESUME_BELOW_BASIS_POINTS[snapshot.state];
  return {
    ...space,
    stopBytes: bytesAt(snapshot.limitBytes, STOP_BASIS_POINTS),
    warnAtBytes: bytesAt(snapshot.limitBytes, WARN_AT_BASIS_POINTS),
    resumeBelowBytes:
      resumePoints === undefined ? null : bytesAt(snapshot.limitBytes, resumePoints),
  };
}

const percentOfStop = (usedBytes: number, stopBytes: number): number =>
  Math.min(99, Math.floor((usedBytes * 100) / stopBytes));

export function capacityNoticeOf(
  snapshot: BrainCapacitySnapshot,
): CapacityNoticeAnswer | undefined {
  const space = brainSpaceOf(snapshot);
  if (space.state === 'ok') return undefined;
  const { stopBytes, resumeBelowBytes } = space;
  if (stopBytes === null || resumeBelowBytes === null) return undefined;
  return {
    state: space.state,
    usedBytes: space.usedBytes,
    stopBytes,
    resumeBelowBytes,
    message:
      space.state === 'full'
        ? BRAIN_FULL_AGENT_MESSAGE
        : brainNearFullAgentMessage(percentOfStop(space.usedBytes, stopBytes)),
  };
}

export function readCapacityNotice(
  capacity: BrainCapacityReader | undefined,
): CapacityNoticeAnswer | undefined {
  if (capacity === undefined) return undefined;
  let snapshot: BrainCapacitySnapshot;
  try {
    snapshot = capacity.snapshot();
  } catch (cause) {
    log.warn(
      {
        event: 'storage.capacity.notice.read_failed',
        error_kind: classifyOperationError(cause),
      },
      'the project size could not be read, so this answer carries no capacity notice',
    );
    return undefined;
  }
  return capacityNoticeOf(snapshot);
}

export class BrainStorageFullError extends AgentWriteRefusedError {
  readonly kind: BrainGrowthKind;
  readonly snapshot: BrainCapacitySnapshot;
  readonly incomingBytes: number;

  constructor(kind: BrainGrowthKind, snapshot: BrainCapacitySnapshot, incomingBytes = 0) {
    super(BRAIN_STORAGE_FULL_REASON, BRAIN_FULL_AGENT_MESSAGE);
    this.kind = kind;
    this.snapshot = snapshot;
    this.incomingBytes = incomingBytes;
    this.name = 'ProjectStorageFullError';
  }
}

export { BRAIN_STORAGE_FULL_REASON };

export function isBrainStorageFullError(
  error: unknown,
): error is AgentWriteRefusedError & { readonly reason: typeof BRAIN_STORAGE_FULL_REASON } {
  return error instanceof AgentWriteRefusedError && error.reason === BRAIN_STORAGE_FULL_REASON;
}

export class StorageLimitReachedError extends AgentWriteRefusedError {
  readonly limit: EntitlementLimitName;

  constructor(limit: EntitlementLimitName) {
    super(STORAGE_LIMIT_REACHED_REASON, STORAGE_LIMIT_REACHED_MESSAGES[limit]);
    this.limit = limit;
    this.name = 'StorageLimitReachedError';
  }
}

export interface WorkspaceStorageGate {
  limits(): BrainLimitStatuses;
}

export const UNLIMITED_WORKSPACE_STORAGE: WorkspaceStorageGate = Object.freeze({
  limits: () => WITHIN_EVERY_LIMIT,
});

export function workspaceLimitRefusing(
  gate: WorkspaceStorageGate,
  action: BrainLimitedAction,
): EntitlementLimitName | undefined {
  return brainActionLimitReached(gate.limits(), action);
}

export function assertWorkspaceAdmits(
  gate: WorkspaceStorageGate,
  action: BrainLimitedAction,
): void {
  const limit = workspaceLimitRefusing(gate, action);
  if (limit !== undefined) throw new StorageLimitReachedError(limit);
}
