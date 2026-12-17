import type {
  CloudFolderPauseReason,
  CloudFolderSafety,
  CloudFolderSafetyHold,
  CloudFolderSafetyPhase,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  CLOUD_FOLDER_SAFETY_REFUSAL_REASONS,
  cloudFolderHoldCauses,
  cloudFolderLeadHoldCause,
  cloudFolderRepairCategory,
  isFolderSyncConnectingHold,
  isFolderSyncUnregisteredHold,
  orderCloudFolderHolds,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { isFolderRelPath } from '../synced-location.ts';

export interface FolderSafetyExpectation {
  readonly bindingId: string;
  readonly generation: number;
}

export const FOLDER_SAFETY_REFUSAL_REASONS = CLOUD_FOLDER_SAFETY_REFUSAL_REASONS;

export type FolderSafetyRefusalReason = (typeof FOLDER_SAFETY_REFUSAL_REASONS)[number];

export type FolderSafetyCommandResult =
  | { readonly ok: true; readonly status: CloudFolderSafety }
  | {
      readonly ok: false;
      readonly reason: FolderSafetyRefusalReason;
      readonly message: string;
      readonly status: CloudFolderSafety | null;
    };

export const MAX_BINDING_ID_LENGTH = 128;

const SAFETY_PHASES: ReadonlySet<string> = new Set<CloudFolderSafetyPhase>([
  'checking',
  'settling',
  'ready',
  'applying',
  'pausing',
  'paused',
]);

const REFUSAL_REASONS: ReadonlySet<string> = new Set(FOLDER_SAFETY_REFUSAL_REASONS);

function legacyPauseOf(hold: CloudFolderSafetyHold): CloudFolderPauseReason | null {
  switch (hold.kind) {
    case 'root-missing':
    case 'root-replaced':
      return 'folder-missing';
    case 'state-repair-needed':
      return cloudFolderRepairCategory(cloudFolderLeadHoldCause(hold).detail.cause) === 'version'
        ? 'host-too-old'
        : null;
    default:
      return null;
  }
}

export function safetyHeld(safety: CloudFolderSafety | null): boolean {
  return safety !== null && safety.holds.length > 0;
}

export function safetyOnlyAwaitsRegistration(safety: CloudFolderSafety | null): boolean {
  return safetyHeld(safety) && (safety?.holds.every(isFolderSyncUnregisteredHold) ?? false);
}

export function safetyDuringUpdateCheck(
  safety: CloudFolderSafety | null,
): { safety: CloudFolderSafety; waiting: boolean } | null {
  if (safety === null) return null;
  const upgrade = safety.holds.find((hold) => hold.kind === 'protocol-upgrade-required');
  if (upgrade === undefined) return null;
  const all = cloudFolderHoldCauses(upgrade);
  const causes = all.filter(
    ({ detail }) => detail.source !== 'folder-sync' || detail.cause !== 'client-outdated',
  );
  if (causes.length === all.length) return null;
  const holds = safety.holds.filter((hold) => hold !== upgrade);
  const first = causes[0];
  if (first !== undefined) holds.push({ kind: upgrade.kind, ...first, causes });
  const waiting = holds.every(isFolderSyncConnectingHold);
  return { safety: { ...safety, holds, phase: waiting ? 'checking' : safety.phase }, waiting };
}

export function legacyPauseReason(safety: CloudFolderSafety | null): CloudFolderPauseReason | null {
  if (safety === null) return null;
  const ordered = orderCloudFolderHolds(safety.holds);
  for (const hold of ordered) {
    const reason = legacyPauseOf(hold);
    if (reason !== null) return reason;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isBindingId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= MAX_BINDING_ID_LENGTH;
}

function holdDetailOf(value: unknown): CloudFolderSafetyHold['detail'] | null {
  if (!isRecord(value)) return null;
  const detail: Record<string, string | number | boolean | null> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (
      entry === null ||
      typeof entry === 'string' ||
      typeof entry === 'number' ||
      typeof entry === 'boolean'
    )
      detail[key] = entry;
  }
  return detail;
}

function holdOf(value: unknown): CloudFolderSafetyHold | null {
  if (!isRecord(value)) return null;
  const { kind, since, detail } = value;
  if (
    typeof kind !== 'string' ||
    kind === '' ||
    typeof since !== 'number' ||
    !Number.isFinite(since)
  )
    return null;
  const parsed = holdDetailOf(detail ?? {});
  if (parsed === null) return null;
  if (value.causes === undefined) return { kind, since, detail: parsed };
  if (!Array.isArray(value.causes) || value.causes.length === 0) return null;
  const causes = [];
  for (const raw of value.causes) {
    if (!isRecord(raw) || typeof raw.since !== 'number' || !Number.isFinite(raw.since)) return null;
    const detail = holdDetailOf(raw.detail);
    if (detail === null) return null;
    causes.push({ since: raw.since, detail });
  }
  return { kind, since, detail: parsed, causes };
}

export function folderSafetyOf(value: unknown): CloudFolderSafety | null {
  if (!isRecord(value)) return null;
  const { bindingId, generation, phase, holds, rescanRequired } = value;
  if (bindingId !== null && !isBindingId(bindingId)) return null;
  if (!isGeneration(generation)) return null;
  if (typeof phase !== 'string' || !SAFETY_PHASES.has(phase)) return null;
  if (!Array.isArray(holds) || typeof rescanRequired !== 'boolean') return null;
  const parsed: CloudFolderSafetyHold[] = [];
  for (const hold of holds as readonly unknown[]) {
    const one = holdOf(hold);
    if (one === null) return null;
    parsed.push(one);
  }
  return {
    bindingId,
    generation,
    phase: phase as CloudFolderSafetyPhase,
    holds: parsed,
    rescanRequired,
    ...(typeof value.stagedChoicesRevision === 'string' &&
    value.stagedChoicesRevision.length >= 1 &&
    value.stagedChoicesRevision.length <= 128
      ? { stagedChoicesRevision: value.stagedChoicesRevision }
      : {}),
  };
}

export function parseSafetyExpectation(value: unknown): FolderSafetyExpectation | null {
  if (!isRecord(value)) return null;
  const { bindingId, generation } = value;
  if (!isBindingId(bindingId) || !isGeneration(generation)) return null;
  return { bindingId, generation };
}

export function safetyRefusal(
  reason: FolderSafetyRefusalReason,
  message: string,
  status: CloudFolderSafety | null,
): FolderSafetyCommandResult {
  return { ok: false, reason, message, status };
}

export function normalizeSafetyCommandResult(value: unknown): FolderSafetyCommandResult {
  const bare = folderSafetyOf(value);
  if (bare !== null) return { ok: true, status: bare };
  if (!isRecord(value))
    return safetyRefusal('unreadable-answer', 'Cloud sync returned an unreadable answer.', null);
  const status = folderSafetyOf(value.status);
  if (value.ok === true && status !== null) return { ok: true, status };
  if (value.ok !== false)
    return safetyRefusal('unreadable-answer', 'Cloud sync returned an unreadable answer.', status);
  const reason =
    typeof value.reason === 'string' && REFUSAL_REASONS.has(value.reason)
      ? (value.reason as FolderSafetyRefusalReason)
      : 'unreadable-answer';
  const message =
    typeof value.message === 'string' && value.message !== ''
      ? value.message
      : 'Cloud sync could not complete that action.';
  return safetyRefusal(reason, message, status);
}

export const SAFETY_RELAY_METHODS = [
  'safetyStatus',
  'reconnectRoot',
  'confirmRootReplacement',
  'reenableFolder',
  'retiredFolders',
] as const;

type SafetyRelayMethod = (typeof SAFETY_RELAY_METHODS)[number];

const SAFETY_RELAY_METHOD_SET: ReadonlySet<string> = new Set(SAFETY_RELAY_METHODS);

const EXPECTATION_METHODS: ReadonlySet<SafetyRelayMethod> = new Set([
  'reconnectRoot',
  'confirmRootReplacement',
  'reenableFolder',
]);

export function isBrainUrlArgument(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

export function relayedFolderArgsValid(method: unknown, args: unknown): boolean {
  if (method === 'recheckUpload')
    return (
      Array.isArray(args) &&
      args.length === 2 &&
      isBrainUrlArgument(args[0]) &&
      typeof args[1] === 'string' &&
      isFolderRelPath(args[1])
    );
  if (method === 'remove')
    return (
      Array.isArray(args) &&
      args.length === 3 &&
      typeof args[2] === 'string' &&
      isBrainUrlArgument(args[0]) &&
      typeof args[1] === 'string' &&
      args[1].length > 0
    );
  if (typeof method !== 'string' || !SAFETY_RELAY_METHOD_SET.has(method)) return true;
  if (!Array.isArray(args) || !isBrainUrlArgument(args[0])) return false;
  if (EXPECTATION_METHODS.has(method as SafetyRelayMethod))
    return args.length === 2 && parseSafetyExpectation(args[1]) !== null;
  return args.length === 1;
}
