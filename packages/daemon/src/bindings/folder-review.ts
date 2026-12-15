import {
  CLOUD_FOLDER_REVIEW_ITEM_REFUSAL_REASONS,
  CLOUD_FOLDER_REVIEW_REFUSAL_REASONS,
  CLOUD_FOLDER_REVIEW_UNCHECKED_WHY,
  CLOUD_FOLDER_STAGE_REFUSAL_REASONS,
  type CloudFolderClassCounts,
  type CloudFolderCloudGuard,
  type CloudFolderConflictStrategy,
  type CloudFolderLocalPresence,
  type CloudFolderOutcomeCounts,
  type CloudFolderReviewBrief,
  type CloudFolderReviewCounts,
  type CloudFolderReviewEntry,
  type CloudFolderReviewFreshness,
  type CloudFolderReviewHistoryEntry,
  type CloudFolderReviewItemContentResult,
  type CloudFolderReviewItemRefusalReason,
  type CloudFolderReviewItemRequest,
  type CloudFolderReviewItemSide,
  type CloudFolderReviewLocalEffect,
  type CloudFolderReviewOperation,
  type CloudFolderReviewPage,
  type CloudFolderReviewPageRequest,
  type CloudFolderReviewRefusal,
  type CloudFolderReviewRefusalReason,
  type CloudFolderReviewResult,
  type CloudFolderReviewRevisionExpectation,
  type CloudFolderReviewStagedChoice,
  type CloudFolderReviewStaleReason,
  type CloudFolderReviewSummary,
  type CloudFolderSafety,
  type CloudFolderSettling,
  type CloudFolderSettlingPhase,
  type CloudFolderStageChoiceRequest,
  type CloudFolderStagedChoice,
  type CloudFolderStageRefusalReason,
  type CloudFolderStageResult,
  type CloudFolderUnstageChoiceRequest,
  isCloudFolderReviewFailureCode,
  isCloudFolderReviewStaleCode,
  normalizeCloudFolderReviewDependencyGapReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { CONTROL_MAX_FRAME_BYTES } from '@inkeep/openknowledge-core/server';
import type { FolderCommand } from './folder-host.ts';
import { folderSafetyOf, isBrainUrlArgument, parseSafetyExpectation } from './folder-safety.ts';

const MAX_REVIEW_ID_LENGTH = 128;
const MAX_CURSOR_LENGTH = 128;
const MAX_KEY_LENGTH = 4096;
const MAX_CONFLICT_REVISION_LENGTH = 256;
const MAX_MESSAGE_LENGTH = 4096;
const MAX_LIST_LENGTH = 100_000;
const REVIEW_REVISION = /^[0-9a-f]{64}$/;

export const MAX_STAGED_CONTENT_BYTES = CONTROL_MAX_FRAME_BYTES - 32 * 1024;
export const REVIEW_ITEM_CONTENT_BUDGET_BYTES = CONTROL_MAX_FRAME_BYTES - 16 * 1024;

const UNREADABLE_ANSWER = 'Cloud sync returned an unreadable answer.';
const DEFAULT_REFUSAL = 'Cloud sync could not complete that action.';

const STRATEGIES: ReadonlySet<string> = new Set<CloudFolderConflictStrategy>([
  'mine',
  'cloud',
  'both',
  'content',
]);
const SETTLING_PHASES: ReadonlySet<string> = new Set<CloudFolderSettlingPhase>([
  'settled',
  'settling',
  'quiet',
  'classifying',
]);
const OPERATION_KINDS: ReadonlySet<string> = new Set(['create', 'update', 'rename', 'delete']);
const EFFECT_KINDS: ReadonlySet<string> = new Set(['restore', 'replace', 'rename', 'delete']);
const LANES: ReadonlySet<string> = new Set(['document', 'asset']);
const FRESHNESS_WHY: ReadonlySet<string> = new Set(CLOUD_FOLDER_REVIEW_UNCHECKED_WHY);
const REVIEW_REFUSALS: ReadonlySet<string> = new Set(CLOUD_FOLDER_REVIEW_REFUSAL_REASONS);
const ITEM_REFUSALS: ReadonlySet<string> = new Set(CLOUD_FOLDER_REVIEW_ITEM_REFUSAL_REASONS);
const STAGE_REFUSALS: ReadonlySet<string> = new Set(CLOUD_FOLDER_STAGE_REFUSAL_REASONS);

export type FolderStagingCommand = Extract<
  FolderCommand,
  { kind: 'stage-conflict-choice' | 'unstage-conflict-choice' | 'review-item-content' }
>;

export interface FolderStagingCommandMessage {
  readonly type: 'command';
  readonly id: string;
  readonly command: FolderCommand | FolderStagingCommand;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function boundedText(value: unknown, max = MAX_KEY_LENGTH): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max;
}

function nullableText(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' ? value : undefined;
}

function isRevision(value: unknown): value is string {
  return typeof value === 'string' && REVIEW_REVISION.test(value);
}

function messageOf(value: unknown): string {
  return typeof value === 'string' && value !== ''
    ? value.slice(0, MAX_MESSAGE_LENGTH)
    : DEFAULT_REFUSAL;
}

export function parseReviewRevisionExpectation(
  value: unknown,
): CloudFolderReviewRevisionExpectation | null {
  const expect = parseSafetyExpectation(value);
  if (expect === null || !isRecord(value)) return null;
  const { reviewId, revision } = value;
  if (!boundedText(reviewId, MAX_REVIEW_ID_LENGTH) || !isRevision(revision)) return null;
  return { ...expect, reviewId, revision };
}

export function parseReviewPageRequest(value: unknown): CloudFolderReviewPageRequest | null {
  const expect = parseSafetyExpectation(value);
  if (expect === null || !isRecord(value)) return null;
  const { revision, cursor } = value;
  if (revision !== undefined && !isRevision(revision)) return null;
  if (
    cursor !== undefined &&
    cursor !== null &&
    (typeof cursor !== 'string' || cursor.length > MAX_CURSOR_LENGTH)
  )
    return null;
  return {
    ...expect,
    ...(revision === undefined ? {} : { revision }),
    ...(cursor === undefined ? {} : { cursor }),
  };
}

export function parseReviewItemRequest(value: unknown): CloudFolderReviewItemRequest | null {
  const expect = parseReviewRevisionExpectation(value);
  if (expect === null || !isRecord(value) || !boundedText(value.itemKey)) return null;
  return { ...expect, itemKey: value.itemKey };
}

function stagedContentFits(content: string): boolean {
  return Buffer.byteLength(JSON.stringify(content), 'utf8') <= MAX_STAGED_CONTENT_BYTES;
}

export function parseStageChoiceRequest(value: unknown): CloudFolderStageChoiceRequest | null {
  const expect = parseSafetyExpectation(value);
  if (expect === null || !isRecord(value)) return null;
  const { conflictId, conflictRevision, strategy, manualContent } = value;
  if (!boundedText(conflictId) || !boundedText(conflictRevision, MAX_CONFLICT_REVISION_LENGTH))
    return null;
  if (typeof strategy !== 'string' || !STRATEGIES.has(strategy)) return null;
  if (strategy === 'content') {
    if (typeof manualContent !== 'string' || !stagedContentFits(manualContent)) return null;
    return { ...expect, conflictId, conflictRevision, strategy, manualContent };
  }
  if (manualContent !== undefined) return null;
  return {
    ...expect,
    conflictId,
    conflictRevision,
    strategy: strategy as CloudFolderConflictStrategy,
  };
}

export function parseUnstageChoiceRequest(value: unknown): CloudFolderUnstageChoiceRequest | null {
  const expect = parseSafetyExpectation(value);
  if (expect === null || !isRecord(value) || !boundedText(value.conflictId)) return null;
  return { ...expect, conflictId: value.conflictId };
}

export const REVIEW_RELAY_METHODS = [
  'reviewStatus',
  'reviewPage',
  'reviewRefresh',
  'reviewKeepPaused',
  'reviewResume',
  'reviewApprove',
  'reviewReject',
  'reviewItemContent',
  'stageConflictChoice',
  'unstageConflictChoice',
] as const;

type ReviewRelayMethod = (typeof REVIEW_RELAY_METHODS)[number];

const REVIEW_RELAY_METHOD_SET: ReadonlySet<string> = new Set(REVIEW_RELAY_METHODS);

const REQUEST_PARSERS: Readonly<Record<ReviewRelayMethod, (value: unknown) => unknown>> = {
  reviewStatus: parseSafetyExpectation,
  reviewPage: parseReviewPageRequest,
  reviewRefresh: parseSafetyExpectation,
  reviewKeepPaused: parseSafetyExpectation,
  reviewResume: parseReviewRevisionExpectation,
  reviewApprove: parseReviewRevisionExpectation,
  reviewReject: parseReviewRevisionExpectation,
  reviewItemContent: parseReviewItemRequest,
  stageConflictChoice: parseStageChoiceRequest,
  unstageConflictChoice: parseUnstageChoiceRequest,
};

export function isReviewRelayMethod(method: unknown): method is ReviewRelayMethod {
  return typeof method === 'string' && REVIEW_RELAY_METHOD_SET.has(method);
}

export function reviewRelayArgsValid(method: unknown, args: unknown): boolean {
  if (!isReviewRelayMethod(method) || !Array.isArray(args) || args.length !== 2) return false;
  return isBrainUrlArgument(args[0]) && REQUEST_PARSERS[method](args[1]) !== null;
}

function classCountsOf(value: unknown): CloudFolderClassCounts | null {
  if (!isRecord(value)) return null;
  const { additions, edits, renames, deletions } = value;
  if (!isCount(additions) || !isCount(edits) || !isCount(renames) || !isCount(deletions))
    return null;
  return { additions, edits, renames, deletions };
}

function localEffectCountsOf(value: unknown): CloudFolderReviewCounts['localEffects'] | null {
  if (value === undefined) return { restores: 0, replacements: 0, renames: 0, deletions: 0 };
  if (!isRecord(value)) return null;
  const { restores, replacements, renames, deletions } = value;
  if (!isCount(restores) || !isCount(replacements) || !isCount(renames) || !isCount(deletions))
    return null;
  return { restores, replacements, renames, deletions };
}

export function reviewCountsOf(value: unknown): CloudFolderReviewCounts | null {
  if (!isRecord(value)) return null;
  const byClass = classCountsOf(value.byClass);
  const byLane = isRecord(value.byLane) ? value.byLane : null;
  const document = byLane === null ? null : classCountsOf(byLane.document);
  const asset = byLane === null ? null : classCountsOf(byLane.asset);
  const localEffects = localEffectCountsOf(value.localEffects);
  const { affected, deleted, relatedEdits, outsideBinding, operations, stagedChoices } = value;
  if (
    byClass === null ||
    document === null ||
    asset === null ||
    localEffects === null ||
    !isCount(affected) ||
    !isCount(deleted) ||
    !isCount(relatedEdits) ||
    !isCount(outsideBinding) ||
    !isCount(operations) ||
    !isCount(stagedChoices)
  )
    return null;
  return {
    affected,
    deleted,
    byClass,
    byLane: { document, asset },
    relatedEdits,
    outsideBinding,
    operations,
    stagedChoices,
    localEffects,
  };
}

export function reviewSummaryOf(value: unknown): CloudFolderReviewSummary | null {
  if (!isRecord(value)) return null;
  const counts = reviewCountsOf(value.counts);
  const {
    reviewId,
    revision,
    sequence,
    createdAtMs,
    detectorVersion,
    zeroChange,
    dependenciesPending,
    keptPausedAtMs,
    stale,
  } = value;
  if (
    counts === null ||
    !boundedText(reviewId, MAX_REVIEW_ID_LENGTH) ||
    !isRevision(revision) ||
    !isCount(sequence) ||
    !isTime(createdAtMs) ||
    !isCount(detectorVersion) ||
    typeof zeroChange !== 'boolean' ||
    typeof dependenciesPending !== 'boolean' ||
    (keptPausedAtMs !== null && !isTime(keptPausedAtMs)) ||
    (stale !== null && typeof stale !== 'boolean')
  )
    return null;
  return {
    reviewId,
    revision,
    sequence,
    createdAtMs,
    detectorVersion,
    counts,
    zeroChange,
    dependenciesPending,
    keptPausedAtMs,
    stale,
  };
}

export function settlingOf(value: unknown): CloudFolderSettling | null {
  if (!isRecord(value)) return null;
  const {
    phase,
    generation,
    outboundOpen,
    waitingSinceMs,
    activePath,
    pendingRelevance,
    rescanRequired,
    hintCount,
  } = value;
  if (typeof phase !== 'string' || !SETTLING_PHASES.has(phase)) return null;
  if (
    !isCount(generation) ||
    typeof outboundOpen !== 'boolean' ||
    (waitingSinceMs !== null && !isTime(waitingSinceMs)) ||
    (activePath !== null && typeof activePath !== 'string') ||
    !isCount(pendingRelevance) ||
    typeof rescanRequired !== 'boolean' ||
    !isCount(hintCount)
  )
    return null;
  return {
    phase: phase as CloudFolderSettlingPhase,
    generation,
    outboundOpen,
    waitingSinceMs,
    activePath,
    pendingRelevance,
    rescanRequired,
    hintCount,
  };
}

function staleReasonsOf(value: unknown): CloudFolderReviewStaleReason[] {
  if (!Array.isArray(value)) return [];
  return (value as readonly unknown[]).flatMap((entry) => {
    if (!isRecord(entry) || !isCloudFolderReviewStaleCode(entry.code)) return [];
    const subject = nullableText(entry.subject);
    const dependency =
      isRecord(entry.dependency) && typeof entry.dependency.path === 'string'
        ? {
            path: entry.dependency.path,
            reason: normalizeCloudFolderReviewDependencyGapReason(entry.dependency.reason),
          }
        : undefined;
    return [
      {
        code: entry.code,
        subject: subject ?? null,
        ...(dependency === undefined ? {} : { dependency }),
      },
    ];
  });
}

function freshnessOf(value: unknown): CloudFolderReviewFreshness | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  if (value.checked === true && typeof value.stale === 'boolean')
    return { checked: true, stale: value.stale, reasons: staleReasonsOf(value.reasons) };
  if (value.checked === false && typeof value.why === 'string' && FRESHNESS_WHY.has(value.why))
    return {
      checked: false,
      why: value.why as Extract<CloudFolderReviewFreshness, { checked: false }>['why'],
      ...(isCloudFolderReviewFailureCode(value.failureCode)
        ? { failureCode: value.failureCode }
        : {}),
    };
  return undefined;
}

function historyOf(value: unknown): CloudFolderReviewHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  return (value as readonly unknown[]).flatMap((entry) =>
    isRecord(entry) && isRevision(entry.revision) && isCount(entry.sequence)
      ? [{ revision: entry.revision, sequence: entry.sequence }]
      : [],
  );
}

function presenceOf(value: unknown): CloudFolderLocalPresence | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'absent') return { kind: 'absent' };
  if (value.kind === 'present' && typeof value.digest === 'string' && value.digest !== '')
    return { kind: 'present', digest: value.digest };
  return null;
}

function guardOf(value: unknown): CloudFolderCloudGuard | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'absent' && typeof value.path === 'string')
    return { kind: 'absent', path: value.path };
  if (
    value.kind === 'version' &&
    typeof value.itemId === 'string' &&
    typeof value.version === 'string'
  )
    return { kind: 'version', itemId: value.itemId, version: value.version };
  return null;
}

function idsOf(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids = value as readonly unknown[];
  return ids.every((id) => typeof id === 'string') ? (ids as string[]) : null;
}

function operationOf(value: unknown): CloudFolderReviewOperation | null {
  if (!isRecord(value)) return null;
  const { operationId, kind, lane, derived, outsideBinding } = value;
  const itemId = nullableText(value.itemId);
  const sourcePath = nullableText(value.sourcePath);
  const destinationPath = nullableText(value.destinationPath);
  const intendedDigest = nullableText(value.intendedDigest);
  const conflictId = nullableText(value.conflictId);
  const dependsOn = idsOf(value.dependsOn);
  const expectedCloud = Array.isArray(value.expectedCloud)
    ? (value.expectedCloud as readonly unknown[]).map(guardOf)
    : null;
  const local = value.local === null ? null : isRecord(value.local) ? value.local : undefined;
  const localPresence = local === null || local === undefined ? null : presenceOf(local.presence);
  const cloudPath = value.cloudPath;
  if (cloudPath !== undefined && (typeof cloudPath !== 'string' || kind !== 'delete')) return null;
  if (
    !boundedText(operationId) ||
    typeof kind !== 'string' ||
    !OPERATION_KINDS.has(kind) ||
    typeof lane !== 'string' ||
    !LANES.has(lane) ||
    typeof derived !== 'boolean' ||
    typeof outsideBinding !== 'boolean' ||
    itemId === undefined ||
    sourcePath === undefined ||
    destinationPath === undefined ||
    intendedDigest === undefined ||
    conflictId === undefined ||
    dependsOn === null ||
    expectedCloud === null ||
    expectedCloud.some((guard) => guard === null) ||
    local === undefined ||
    (local !== null && localPresence === null)
  )
    return null;
  return {
    operationId,
    kind: kind as CloudFolderReviewOperation['kind'],
    lane: lane as CloudFolderReviewOperation['lane'],
    itemId,
    sourcePath,
    destinationPath,
    localPresence,
    intendedDigest,
    expectedCloud: expectedCloud as CloudFolderCloudGuard[],
    dependsOn,
    derived,
    outsideBinding,
    conflictId,
    ...(cloudPath === undefined ? {} : { cloudPath }),
  };
}

function stagedChoiceOf(value: unknown): CloudFolderReviewStagedChoice | null {
  if (!isRecord(value)) return null;
  const { conflictId, path, strategy } = value;
  const local = presenceOf(value.local);
  const cloud = guardOf(value.cloud);
  const manualDigest = nullableText(value.manualDigest);
  if (
    !boundedText(conflictId) ||
    typeof path !== 'string' ||
    typeof strategy !== 'string' ||
    !STRATEGIES.has(strategy) ||
    local === null ||
    cloud === null ||
    manualDigest === undefined
  )
    return null;
  return {
    conflictId,
    path,
    local,
    cloud,
    strategy: strategy as CloudFolderConflictStrategy,
    manualDigest,
  };
}

function localEffectOf(value: unknown): CloudFolderReviewLocalEffect | null {
  if (!isRecord(value)) return null;
  const { effectId, kind, path } = value;
  const conflictId = nullableText(value.conflictId);
  const fromPath = nullableText(value.fromPath);
  const landDigest = nullableText(value.landDigest);
  const expectedLocal = presenceOf(value.expectedLocal);
  const cloudSource = value.cloudSource === null ? null : guardOf(value.cloudSource);
  const dependsOn = idsOf(value.dependsOn);
  if (
    !boundedText(effectId) ||
    typeof kind !== 'string' ||
    !EFFECT_KINDS.has(kind) ||
    typeof path !== 'string' ||
    conflictId === undefined ||
    fromPath === undefined ||
    landDigest === undefined ||
    expectedLocal === null ||
    (value.cloudSource !== null && cloudSource === null) ||
    dependsOn === null
  )
    return null;
  return {
    effectId,
    kind: kind as CloudFolderReviewLocalEffect['kind'],
    conflictId,
    path,
    fromPath,
    expectedLocal,
    landDigest,
    cloudSource,
    dependsOn,
  };
}

function entryOf(value: unknown): CloudFolderReviewEntry | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case 'operation': {
      const operation = operationOf(value.value);
      return operation === null ? null : { kind: 'operation', value: operation };
    }
    case 'staged-choice': {
      const choice = stagedChoiceOf(value.value);
      return choice === null ? null : { kind: 'staged-choice', value: choice };
    }
    case 'local-effect': {
      const effect = localEffectOf(value.value);
      return effect === null ? null : { kind: 'local-effect', value: effect };
    }
    default:
      return null;
  }
}

function totalsOf(value: unknown): CloudFolderReviewPage['totals'] | null {
  if (!isRecord(value)) return null;
  const { operations, stagedChoices, localEffects } = value;
  if (!isCount(operations) || !isCount(stagedChoices) || !isCount(localEffects)) return null;
  return { operations, stagedChoices, localEffects };
}

export function reviewPageOf(value: unknown): CloudFolderReviewPage | null {
  if (!isRecord(value) || !isRecord(value.header)) return null;
  const header = value.header;
  const counts = reviewCountsOf(header.counts);
  const totals = totalsOf(header.totals);
  const { revision, start, next, complete } = value;
  const { reviewId, sequence } = header;
  if (
    counts === null ||
    totals === null ||
    !isRevision(revision) ||
    header.revision !== revision ||
    !boundedText(reviewId, MAX_REVIEW_ID_LENGTH) ||
    !isCount(sequence) ||
    !isCount(start) ||
    typeof complete !== 'boolean' ||
    (next !== null && (typeof next !== 'string' || next.length > MAX_CURSOR_LENGTH)) ||
    complete !== (next === null) ||
    !Array.isArray(value.entries) ||
    value.entries.length > MAX_LIST_LENGTH
  )
    return null;
  const entries: CloudFolderReviewEntry[] = [];
  for (const raw of value.entries as readonly unknown[]) {
    const entry = entryOf(raw);
    if (entry === null) return null;
    entries.push(entry);
  }
  const total = totals.operations + totals.stagedChoices + totals.localEffects;
  if (start + entries.length > total || (complete && start + entries.length !== total)) return null;
  return {
    reviewId,
    revision,
    sequence,
    counts,
    totals,
    start,
    entries,
    next,
    complete,
  };
}

export function reviewRefusal(
  reason: CloudFolderReviewRefusalReason,
  message: string,
  status: CloudFolderSafety | null,
  review: CloudFolderReviewSummary | null = null,
): CloudFolderReviewRefusal {
  return { ok: false, reason, message, status, review, staleReasons: [], missingVariants: [] };
}

function reviewRefusalOf(value: Record<string, unknown>): CloudFolderReviewRefusal {
  const status = folderSafetyOf(value.status);
  const review = value.review === null ? null : reviewSummaryOf(value.review);
  const reason =
    typeof value.reason === 'string' && REVIEW_REFUSALS.has(value.reason)
      ? (value.reason as CloudFolderReviewRefusalReason)
      : 'unreadable-answer';
  const missing = idsOf(value.missingVariants) ?? [];
  return {
    ok: false,
    reason,
    message: messageOf(value.message),
    status,
    review,
    ...(isCloudFolderReviewFailureCode(value.failureCode)
      ? { failureCode: value.failureCode }
      : {}),
    staleReasons: staleReasonsOf(value.staleReasons),
    missingVariants: missing,
  };
}

function normalizeReviewAnswer<T extends object>(
  value: unknown,
  extra: (raw: Record<string, unknown>) => T | null,
): CloudFolderReviewResult<T> {
  if (!isRecord(value)) return reviewRefusal('unreadable-answer', UNREADABLE_ANSWER, null);
  if (value.ok === false) return reviewRefusalOf(value);
  const status = folderSafetyOf(value.status);
  const review = value.review === null ? null : reviewSummaryOf(value.review);
  if (value.ok !== true || status === null || (value.review !== null && review === null))
    return reviewRefusal('unreadable-answer', UNREADABLE_ANSWER, status);
  const rest = extra(value);
  if (rest === null) return reviewRefusal('unreadable-answer', UNREADABLE_ANSWER, status, review);
  return { ok: true, status, review, ...rest };
}

export function normalizeReviewResult(value: unknown): CloudFolderReviewResult {
  return normalizeReviewAnswer(value, () => ({}));
}

export function normalizeReviewStatusResult(value: unknown) {
  return normalizeReviewAnswer(value, (raw) => {
    const freshness = freshnessOf(raw.freshness);
    if (freshness === undefined) return null;
    return {
      freshness,
      settling: settlingOf(raw.settling),
      history: historyOf(raw.history),
    };
  });
}

export function normalizeReviewPageResult(value: unknown) {
  return normalizeReviewAnswer(value, (raw) => {
    const page = reviewPageOf(raw.page);
    return page === null ? null : { page };
  });
}

export function normalizeReviewKeepPausedResult(value: unknown) {
  return normalizeReviewAnswer(value, (raw) =>
    isTime(raw.keptPausedAtMs) ? { keptPausedAtMs: raw.keptPausedAtMs } : null,
  );
}

function itemSideOf(value: unknown, allowUnavailable: boolean): CloudFolderReviewItemSide | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case 'document':
      return typeof value.text === 'string' ? { kind: 'document', text: value.text } : null;
    case 'asset':
      return typeof value.digest === 'string' && isCount(value.byteLength)
        ? {
            kind: 'asset',
            digest: value.digest,
            byteLength: value.byteLength,
            contentType: typeof value.contentType === 'string' ? value.contentType : null,
          }
        : null;
    case 'absent':
      return { kind: 'absent' };
    case 'too-large':
      return isCount(value.byteLength) ? { kind: 'too-large', byteLength: value.byteLength } : null;
    case 'unavailable':
      return allowUnavailable
        ? { kind: 'unavailable', reason: messageOf(value.reason).slice(0, 256) }
        : null;
    default:
      return null;
  }
}

function textBytes(side: CloudFolderReviewItemSide): number {
  return side.kind === 'document' ? Buffer.byteLength(JSON.stringify(side.text), 'utf8') : 0;
}

function tooLarge(side: CloudFolderReviewItemSide): CloudFolderReviewItemSide {
  return side.kind === 'document'
    ? { kind: 'too-large', byteLength: Buffer.byteLength(side.text, 'utf8') }
    : side;
}

export function fitItemContent(
  local: CloudFolderReviewItemSide,
  cloud: CloudFolderReviewItemSide,
  budget = REVIEW_ITEM_CONTENT_BUDGET_BYTES,
): { local: CloudFolderReviewItemSide; cloud: CloudFolderReviewItemSide } {
  let fitted = { local, cloud };
  if (textBytes(fitted.local) + textBytes(fitted.cloud) <= budget) return fitted;
  fitted =
    textBytes(fitted.local) >= textBytes(fitted.cloud)
      ? { local: tooLarge(fitted.local), cloud: fitted.cloud }
      : { local: fitted.local, cloud: tooLarge(fitted.cloud) };
  if (textBytes(fitted.local) + textBytes(fitted.cloud) <= budget) return fitted;
  return { local: tooLarge(fitted.local), cloud: tooLarge(fitted.cloud) };
}

export function itemContentRefusal(
  reason: CloudFolderReviewItemRefusalReason,
  message: string,
): CloudFolderReviewItemContentResult {
  return { ok: false, reason, message };
}

export function normalizeItemContentResult(value: unknown): CloudFolderReviewItemContentResult {
  if (!isRecord(value)) return itemContentRefusal('unreadable-answer', UNREADABLE_ANSWER);
  if (value.ok === false) {
    const reason =
      typeof value.reason === 'string' && ITEM_REFUSALS.has(value.reason)
        ? (value.reason as CloudFolderReviewItemRefusalReason)
        : value.reason === 'invalid-command'
          ? 'invalid-request'
          : 'unreadable-answer';
    return itemContentRefusal(reason, messageOf(value.message));
  }
  const local = itemSideOf(value.local, false);
  const cloud = itemSideOf(value.cloud, true);
  if (value.ok !== true || local === null || cloud === null)
    return itemContentRefusal('unreadable-answer', UNREADABLE_ANSWER);
  return { ok: true, ...fitItemContent(local, cloud) };
}

export function stageRefusal(
  reason: CloudFolderStageRefusalReason,
  message: string,
  status: CloudFolderSafety | null,
): CloudFolderStageResult {
  return { ok: false, reason, message, status };
}

function stagedOf(value: unknown): CloudFolderStagedChoice | null {
  if (!isRecord(value)) return null;
  const { conflictId, strategy, stagedAtMs } = value;
  if (
    !boundedText(conflictId) ||
    typeof strategy !== 'string' ||
    !STRATEGIES.has(strategy) ||
    !isTime(stagedAtMs)
  )
    return null;
  return { conflictId, strategy: strategy as CloudFolderConflictStrategy, stagedAtMs };
}

export function normalizeStageResult(value: unknown, staging: boolean): CloudFolderStageResult {
  if (!isRecord(value)) return stageRefusal('unreadable-answer', UNREADABLE_ANSWER, null);
  const status = folderSafetyOf(value.status);
  if (value.ok === false) {
    const reason =
      typeof value.reason === 'string' && STAGE_REFUSALS.has(value.reason)
        ? (value.reason as CloudFolderStageRefusalReason)
        : value.reason === 'invalid-command'
          ? 'invalid-request'
          : 'unreadable-answer';
    return stageRefusal(reason, messageOf(value.message), status);
  }
  if (value.ok !== true || status === null)
    return stageRefusal('unreadable-answer', UNREADABLE_ANSWER, status);
  if (!staging) return { ok: true, status, staged: null };
  const staged = stagedOf(value.staged);
  if (staged === null) return stageRefusal('unreadable-answer', UNREADABLE_ANSWER, status);
  return { ok: true, status, staged };
}

function reviewBriefOf(value: unknown): CloudFolderReviewBrief | null {
  if (!isRecord(value)) return null;
  const reviewId = nullableText(value.reviewId);
  const revision = nullableText(value.revision);
  const { sequence, stale, zeroChange } = value;
  const counts = value.counts === null ? null : reviewCountsOf(value.counts);
  if (
    reviewId === undefined ||
    revision === undefined ||
    (sequence !== null && !isCount(sequence)) ||
    (value.counts !== null && counts === null) ||
    (stale !== null && typeof stale !== 'boolean') ||
    (zeroChange !== null && typeof zeroChange !== 'boolean')
  )
    return null;
  return { reviewId, revision, sequence, counts, stale, zeroChange };
}

function outcomesOf(value: unknown): CloudFolderOutcomeCounts | null {
  if (!isRecord(value)) return null;
  const { applied, refused, checking, notAttempted, interrupted } = value;
  if (!isCount(applied) || !isCount(refused) || !isCount(checking) || !isCount(notAttempted))
    return null;
  return { applied, refused, checking, notAttempted, interrupted: interrupted === true };
}

type SafetyProjection = Pick<
  CloudFolderSafety,
  'settling' | 'review' | 'pendingOutcomeCount' | 'outcomes'
>;

export function safetyProjectionOf(value: unknown): SafetyProjection {
  if (!isRecord(value)) return {};
  const projection: {
    settling?: CloudFolderSettling | null;
    review?: CloudFolderReviewBrief | null;
    pendingOutcomeCount?: number;
    outcomes?: CloudFolderOutcomeCounts | null;
  } = {};
  if ('settling' in value) projection.settling = settlingOf(value.settling);
  if ('review' in value) projection.review = reviewBriefOf(value.review);
  if (isCount(value.pendingOutcomeCount))
    projection.pendingOutcomeCount = value.pendingOutcomeCount;
  if ('outcomes' in value) projection.outcomes = outcomesOf(value.outcomes);
  return projection;
}

export function mergeSafetyProjection(
  previous: CloudFolderSafety | null,
  next: CloudFolderSafety,
): CloudFolderSafety {
  if (previous === null || previous.bindingId !== next.bindingId) return next;
  const kept: {
    settling?: CloudFolderSettling | null;
    review?: CloudFolderReviewBrief | null;
    pendingOutcomeCount?: number;
    outcomes?: CloudFolderOutcomeCounts | null;
  } = {};
  if (next.settling === undefined && previous.settling !== undefined)
    kept.settling = previous.settling;
  if (next.review === undefined && previous.review !== undefined) kept.review = previous.review;
  if (next.pendingOutcomeCount === undefined && previous.pendingOutcomeCount !== undefined)
    kept.pendingOutcomeCount = previous.pendingOutcomeCount;
  if (next.outcomes === undefined && previous.outcomes !== undefined)
    kept.outcomes = previous.outcomes;
  return { ...next, ...kept };
}

export function stageCommand(request: CloudFolderStageChoiceRequest): FolderStagingCommand {
  return {
    kind: 'stage-conflict-choice',
    bindingId: request.bindingId,
    expectedGeneration: request.generation,
    conflictId: request.conflictId,
    conflictRevision: request.conflictRevision,
    strategy: request.strategy,
    ...(request.manualContent === undefined ? {} : { manualContent: request.manualContent }),
  };
}

export function unstageCommand(request: CloudFolderUnstageChoiceRequest): FolderStagingCommand {
  return {
    kind: 'unstage-conflict-choice',
    bindingId: request.bindingId,
    expectedGeneration: request.generation,
    conflictId: request.conflictId,
  };
}

export function itemContentCommand(request: CloudFolderReviewItemRequest): FolderStagingCommand {
  return {
    kind: 'review-item-content',
    bindingId: request.bindingId,
    expectedGeneration: request.generation,
    reviewId: request.reviewId,
    revision: request.revision,
    itemKey: request.itemKey,
  };
}
