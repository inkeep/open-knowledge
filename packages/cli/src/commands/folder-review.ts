import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AGENT_ASKS_USER } from '@inkeep/openknowledge-core/brain-discovery';
import {
  type CloudFolderReviewDependencyGapReason,
  type CloudFolderReviewFailureCode,
  type CloudFolderReviewStaleCode,
  cloudFolderRecoveryCause,
  cloudFolderReviewDependencyRemedy,
  cloudFolderReviewStaleBlocksReject,
  cloudFolderReviewStaleNeedsFileRepair,
  cloudFolderReviewStaleRemedy,
  isCloudFolderReviewFailureCode,
  isCloudFolderReviewStaleCode,
  normalizeCloudFolderReviewDependencyGapReason,
  orderCloudFolderHolds,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { Command, Option } from 'commander';
import { z } from 'zod';
import { type OutputFormatOptions, outputFormat } from '../output-format.ts';
import { folderRecoveryText, onlyFolderRecovery } from './folder-recovery.ts';
import type { FolderSyncBinding, FolderSyncControl, FolderSyncSafety } from './folder-sync.ts';

const REVIEW_APPLY_TIMEOUT_MS = 30 * 60_000;
const REVIEW_REFRESH_TIMEOUT_MS = 2 * 60_000;
const MAX_DIFF_LINES = 2000;
const STRATEGIES = ['mine', 'cloud', 'both', 'content'] as const;

interface BrainTarget {
  readonly projectUrl: string;
  readonly binding: FolderSyncBinding | null;
}

export interface FolderSyncCommandKit {
  readonly command: string;
  readonly cwd: string;
  readonly exits: {
    readonly usage: number;
    readonly refused: number;
    readonly service: number;
    readonly retry: number;
  };
  readonly safetySchema: z.ZodType<FolderSyncSafety>;
  fail(
    json: boolean,
    code: string,
    message: string,
    exit: number,
    detail?: Record<string, unknown>,
  ): never;
  print(json: boolean, value: unknown, text: string): void;
  projectOption(): Option;
  generationOption(): Option;
  runningControl(json: boolean): Promise<FolderSyncControl>;
  callValue(
    json: boolean,
    host: FolderSyncControl,
    method: string,
    args: readonly unknown[],
    options?: { readonly timeoutMs?: number },
  ): Promise<unknown>;
  parsed<T>(json: boolean, schema: z.ZodType<T>, value: unknown, what: string): T;
  resolveProject(
    json: boolean,
    host: FolderSyncControl,
    selector: string | undefined,
  ): Promise<BrainTarget>;
  readSafety(json: boolean, host: FolderSyncControl, brainUrl: string): Promise<FolderSyncSafety>;
  expectGeneration(
    json: boolean,
    raw: string | undefined,
    safety: FolderSyncSafety,
    brainUrl: string,
  ): number;
  requireBinding(json: boolean, target: BrainTarget): FolderSyncBinding;
  safetyJson(safety: FolderSyncSafety): unknown;
  safetyText(safety: FolderSyncSafety, brainUrl: string): string;
}

const classCountsSchema = z.object({
  additions: z.number(),
  edits: z.number(),
  renames: z.number(),
  deletions: z.number(),
});

const countsSchema = z.object({
  affected: z.number(),
  deleted: z.number(),
  byClass: classCountsSchema,
  byLane: z.object({ document: classCountsSchema, asset: classCountsSchema }),
  relatedEdits: z.number(),
  outsideBinding: z.number(),
  operations: z.number(),
  stagedChoices: z.number(),
  localEffects: z.object({
    restores: z.number(),
    replacements: z.number(),
    renames: z.number(),
    deletions: z.number(),
  }),
});

const summarySchema = z.object({
  reviewId: z.string(),
  revision: z.string(),
  sequence: z.number(),
  createdAtMs: z.number(),
  detectorVersion: z.number(),
  counts: countsSchema,
  zeroChange: z.boolean(),
  dependenciesPending: z.boolean(),
  keptPausedAtMs: z.number().nullable(),
  stale: z.boolean().nullable(),
});

type ReviewSummary = z.infer<typeof summarySchema>;

const dependencySchema = z.object({
  path: z.string(),
  reason: z.string().transform(normalizeCloudFolderReviewDependencyGapReason),
});
const staleReasonSchema = z.object({
  code: z.string(),
  subject: z.string().nullable(),
  dependency: dependencySchema.optional().catch(undefined),
});

type StaleReason = z.infer<typeof staleReasonSchema>;

const freshnessSchema = z
  .union([
    z.object({ checked: z.literal(true), stale: z.boolean(), reasons: z.array(staleReasonSchema) }),
    z.object({
      checked: z.literal(false),
      why: z.string(),
      failureCode: z.string().optional().catch(undefined),
    }),
  ])
  .nullable();

type Freshness = z.infer<typeof freshnessSchema>;

const settlingSchema = z
  .object({
    phase: z.string(),
    waitingSinceMs: z.number().nullable(),
    activePath: z.string().nullable(),
  })
  .nullable();

const entrySchema = z.object({
  kind: z.enum(['operation', 'staged-choice', 'local-effect']),
  value: z.record(z.string(), z.unknown()),
});

type Entry = z.infer<typeof entrySchema>;

const itemSideSchema = z.union([
  z.object({ kind: z.literal('document'), text: z.string() }),
  z.object({
    kind: z.literal('asset'),
    digest: z.string(),
    byteLength: z.number(),
    contentType: z.string().nullable(),
  }),
  z.object({ kind: z.literal('absent') }),
  z.object({ kind: z.literal('too-large'), byteLength: z.number() }),
  z.object({ kind: z.literal('unavailable'), reason: z.string() }),
]);

type ItemSide = z.infer<typeof itemSideSchema>;

const itemResultSchema = z.union([
  z.object({ ok: z.literal(true), local: itemSideSchema, cloud: itemSideSchema }),
  z.object({ ok: z.literal(false), reason: z.string(), message: z.string() }),
]);

const CONFLICT_PATH = 'docName';
const conflictSchema = z
  .object({ [CONFLICT_PATH]: z.string(), relPath: z.string(), revision: z.string() })
  .nullable();

function reviewSchemas(safety: z.ZodType<FolderSyncSafety>) {
  const refusal = z.object({
    ok: z.literal(false),
    reason: z.string(),
    message: z.string(),
    failureCode: z.string().optional().catch(undefined),
    status: safety.nullable(),
    review: summarySchema.nullable(),
    staleReasons: z.array(staleReasonSchema).default([]),
    missingVariants: z.array(z.string()).default([]),
  });
  const ok = z.object({ ok: z.literal(true), status: safety, review: summarySchema.nullable() });
  return {
    refusal,
    plain: z.union([ok, refusal]),
    status: z.union([
      ok.extend({
        freshness: freshnessSchema,
        settling: settlingSchema,
        history: z.array(z.object({ revision: z.string(), sequence: z.number() })),
      }),
      refusal,
    ]),
    page: z.union([
      ok.extend({
        page: z.object({
          reviewId: z.string(),
          revision: z.string(),
          start: z.number(),
          entries: z.array(entrySchema),
          next: z.string().nullable(),
          complete: z.boolean(),
          totals: z.object({
            operations: z.number(),
            stagedChoices: z.number(),
            localEffects: z.number(),
          }),
        }),
      }),
      refusal,
    ]),
    keepPaused: z.union([ok.extend({ keptPausedAtMs: z.number() }), refusal]),
    stage: z.union([
      z.object({
        ok: z.literal(true),
        status: safety,
        staged: z
          .object({ conflictId: z.string(), strategy: z.string(), stagedAtMs: z.number() })
          .nullable(),
      }),
      z.object({
        ok: z.literal(false),
        reason: z.string(),
        message: z.string(),
        status: safety.nullable(),
      }),
    ]),
  };
}

type ReviewRefusal = z.infer<ReturnType<typeof reviewSchemas>['refusal']>;

function entryKey(entry: Entry): string {
  const key =
    entry.kind === 'operation'
      ? entry.value.operationId
      : entry.kind === 'staged-choice'
        ? entry.value.conflictId
        : entry.value.effectId;
  return typeof key === 'string' ? key : '';
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function entryJson(entry: Entry) {
  return { itemKey: entryKey(entry), entry: entry.kind, ...entry.value };
}

function entryLine(entry: Entry): string {
  const key = entryKey(entry);
  const value = entry.value;
  if (entry.kind === 'operation') {
    const from = text(value.sourcePath);
    const to = text(value.destinationPath);
    const path = value.kind === 'rename' ? `${from ?? ''} -> ${to ?? ''}` : (to ?? from ?? '');
    const cloudPath = text(value.cloudPath);
    const notes = [
      value.derived === true ? 'link update' : null,
      value.outsideBinding === true ? 'outside this folder' : null,
      cloudPath === null ? null : `moved in the cloud to ${cloudPath}`,
    ].filter((note) => note !== null);
    return `${key}  ${String(value.kind)}  cloud  ${String(value.lane)}  ${path}${notes.length > 0 ? `  (${notes.join(', ')})` : ''}`;
  }
  if (entry.kind === 'staged-choice')
    return `${key}  conflict-choice:${String(value.strategy)}  choice  ${text(value.path) ?? ''}`;
  const from = text(value.fromPath);
  const path = text(value.path) ?? '';
  return `${key}  ${String(value.kind)}  this-computer  ${from === null ? path : `${from} -> ${path}`}`;
}

function reviewJson(review: ReviewSummary | null) {
  if (review === null) return null;
  return {
    reviewId: review.reviewId,
    revision: review.revision,
    sequence: review.sequence,
    createdAtMs: review.createdAtMs,
    counts: review.counts,
    zeroChange: review.zeroChange,
    stale: review.stale,
    dependenciesPending: review.dependenciesPending,
    keptPausedAtMs: review.keptPausedAtMs,
  };
}

function countsText(review: ReviewSummary): string[] {
  const { byClass, byLane } = review.counts;
  const row = (label: string, key: keyof typeof byClass) =>
    `${label}: ${byClass[key]} (${byLane.document[key]} documents, ${byLane.asset[key]} attachments)`;
  const lines = [
    row('Additions', 'additions'),
    row('Edits', 'edits'),
    row('Renames', 'renames'),
    row('Deletions', 'deletions'),
  ];
  const counts = review.counts;
  if (counts.relatedEdits > 0)
    lines.push(
      `Link updates in other cloud documents: ${counts.relatedEdits} (${counts.outsideBinding} outside this folder)`,
    );
  if (counts.stagedChoices > 0) lines.push(`Conflict choices staged: ${counts.stagedChoices}`);
  const local =
    counts.localEffects.restores +
    counts.localEffects.replacements +
    counts.localEffects.renames +
    counts.localEffects.deletions;
  if (local > 0) lines.push(`Changes on this computer only: ${local}`);
  return lines;
}

function fileRepairReasons(reasons: readonly StaleReason[]): StaleReason[] {
  return reasons.filter(
    ({ code }) => isCloudFolderReviewStaleCode(code) && cloudFolderReviewStaleNeedsFileRepair(code),
  );
}

const STALE_TEXT: Readonly<Record<CloudFolderReviewStaleCode, string>> = {
  'binding-changed': 'the folder sync setup changed',
  'generation-changed': 'folder sync paused or restarted since the review was made',
  'coverage-changed': 'the Git repositories or branches changed',
  'detector-changed': 'OpenKnowledge was updated and checks changes differently',
  'root-changed': 'the folder was replaced',
  'root-unavailable': 'the synced folder is unavailable',
  'cloud-version-changed': 'a reviewed item changed in the cloud',
  'cloud-item-missing': 'a reviewed item was removed from the cloud',
  'cloud-path-occupied': 'a path the review adds now exists in the cloud',
  'cloud-unobserved': 'part of the cloud could not be checked',
  'local-changed': 'a reviewed file changed on this computer',
  'local-path-refused':
    'a reviewed file cannot be read safely. Remove the file from the synced folder or exclude it before reviewing again',
  'local-unreadable':
    'a reviewed document is not valid UTF-8 text. Save it as UTF-8 before reviewing again',
  'unsupported-attachment':
    'an attachment has an unsupported file type. Use a supported type or remove it from the synced folder before reviewing again',
  'dependencies-incomplete':
    'related link updates are incomplete. Undo the renames before reviewing again',
  'local-unobserved': 'a reviewed file could not be read',
  'new-candidate': 'a new change is not in the review',
  'candidate-removed': 'a reviewed change is no longer in the folder',
  'staged-choice-changed': 'a conflict choice was staged, changed or removed',
};

function dependencyNeedsRefresh(reason: StaleReason): boolean {
  if (reason.dependency === undefined) return false;
  const remedy = cloudFolderReviewDependencyRemedy(reason.dependency.reason);
  return remedy === 'refresh' || remedy === 'repair-then-refresh';
}

function staleText(reason: StaleReason): string {
  if (reason.code === 'dependencies-incomplete' && reason.dependency !== undefined)
    return `${reason.dependency.path}: ${DEPENDENCY_TEXT[reason.dependency.reason]}`;
  const base = isCloudFolderReviewStaleCode(reason.code)
    ? STALE_TEXT[reason.code]
    : `unrecognized review safety reason (${reason.code}); update the CLI before continuing`;
  return reason.subject === null ? base : `${reason.subject}: ${base}`;
}

function refusalExit(reason: string, exits: FolderSyncCommandKit['exits']): number {
  switch (reason) {
    case 'stale':
    case 'wrong-binding':
    case 'busy':
    case 'stopping':
    case 'settling':
    case 'review-stale':
    case 'review-mismatch':
    case 'stale-cursor':
    case 'invalid-cursor':
    case 'stale-review':
    case 'conflict-changed':
      return exits.retry;
    case 'invalid-request':
      return exits.usage;
    case 'unreadable-answer':
      return exits.service;
    default:
      return exits.refused;
  }
}

function lineDiff(before: string, after: string): string[] | null {
  const a = before.split('\n');
  const b = after.split('\n');
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) return null;
  const width = b.length + 1;
  const table = new Int32Array((a.length + 1) * width);
  const at = (i: number, j: number) => table[i * width + j] ?? 0;
  for (let i = a.length - 1; i >= 0; i -= 1)
    for (let j = b.length - 1; j >= 0; j -= 1)
      table[i * width + j] =
        a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push(`  ${a[i]}`);
      i += 1;
      j += 1;
    } else if (i < a.length && (j >= b.length || at(i + 1, j) >= at(i, j + 1))) {
      lines.push(`- ${a[i]}`);
      i += 1;
    } else {
      lines.push(`+ ${b[j]}`);
      j += 1;
    }
  }
  return lines;
}

function sideText(label: string, side: ItemSide): string {
  switch (side.kind) {
    case 'absent':
      return `${label}: not present`;
    case 'too-large':
      return `${label}: too large to show (${side.byteLength} bytes)`;
    case 'unavailable':
      return `${label}: cannot be shown right now (${side.reason})`;
    case 'asset':
      return `${label}: ${side.byteLength} bytes, ${side.contentType ?? 'unknown type'}, sha256 ${side.digest}`;
    case 'document':
      return `${label}: ${side.text.length} characters`;
  }
}

export function folderReviewCommands(kit: FolderSyncCommandKit): readonly [Command, Command] {
  const schemas = reviewSchemas(kit.safetySchema);
  const { exits } = kit;
  const brainFlag = (brainUrl: string) => `--brain ${brainUrl}`;

  const bindingIdOf = (json: boolean, safety: FolderSyncSafety): string => {
    if (safety.bindingId !== null) return safety.bindingId;
    return kit.fail(
      json,
      'not-bound',
      'This folder has no folder sync binding yet.',
      exits.refused,
    );
  };

  const exactCommand = (
    verb: 'approve' | 'reject' | 'resume',
    brainUrl: string,
    review: ReviewSummary,
    generation: number,
  ) =>
    `${kit.command} review ${verb} ${brainFlag(brainUrl)} --review ${review.reviewId} --revision ${review.revision} --generation ${generation}`;

  const otherHoldStep = (brainUrl: string) => {
    const command = `${kit.command} status ${brainFlag(brainUrl)}`;
    return {
      action: 'resolve-holds',
      command,
      text: `Folder sync has active pauses. Check each pause and its next step: ${command}`,
    };
  };

  const checkNextStep = (
    brainUrl: string,
    safety: FolderSyncSafety,
    freshness: Freshness,
  ): { readonly action: string; readonly command: string | null; readonly text: string } | null => {
    const refresh = `${kit.command} review refresh ${brainFlag(brainUrl)}`;
    if (freshness !== null && !freshness.checked && freshness.failureCode !== undefined)
      return {
        action: isCloudFolderReviewFailureCode(freshness.failureCode) ? 'retry-check' : 'update',
        command: isCloudFolderReviewFailureCode(freshness.failureCode) ? refresh : null,
        text: isCloudFolderReviewFailureCode(freshness.failureCode)
          ? `${FAILURE_TEXT[freshness.failureCode]}. Once resolved, check again: ${refresh}`
          : 'The host reported a newer review check failure. Update the CLI before continuing.',
      };
    if (freshness !== null && !freshness.checked && freshness.why === 'check-failed')
      return {
        action: 'retry-check',
        command: refresh,
        text: `${FAILURE_TEXT['check-failed']}. Check again: ${refresh}`,
      };
    if (freshness !== null && !freshness.checked && freshness.why === 'settling')
      return {
        action: 'wait',
        command: refresh,
        text: `Waiting for local changes to finish; all uploads for this folder wait until they stop. Then run: ${refresh}`,
      };
    if (safety.holds.some((hold) => hold.kind === 'root-missing')) {
      const command = `${kit.command} reconnect ${brainFlag(brainUrl)}`;
      return {
        action: 'reconnect',
        command,
        text: `The folder is missing, so the review cannot be checked. Reconnect it first: ${command}`,
      };
    }
    return null;
  };

  const reviewNextStep = (
    brainUrl: string,
    safety: FolderSyncSafety,
    review: ReviewSummary | null,
    freshness: Freshness,
  ): { readonly action: string; readonly command: string | null; readonly text: string } => {
    const check = checkNextStep(brainUrl, safety, freshness);
    const otherHolds = orderCloudFolderHolds(safety.holds).filter(
      (hold) => hold.kind !== 'bulk-review-required' && hold.kind !== 'batch-interrupted',
    );
    if (otherHolds.length > 0 && otherHolds[0]?.kind !== 'root-missing') {
      const next = otherHoldStep(brainUrl);
      return check === null ? next : { ...next, text: `${next.text}\n${check.text}` };
    }
    if (check !== null) return check;
    const refresh = `${kit.command} review refresh ${brainFlag(brainUrl)}`;
    const held = safety.holds.some(
      (hold) => hold.kind === 'bulk-review-required' || hold.kind === 'batch-interrupted',
    );
    if (review === null)
      return held
        ? { action: 'refresh', command: refresh, text: `Build the review: ${refresh}` }
        : { action: 'none', command: null, text: 'No review is waiting for this folder.' };
    if (
      freshness?.checked === true &&
      freshness.reasons.some(({ code }) => !isCloudFolderReviewStaleCode(code))
    )
      return {
        action: 'update',
        command: null,
        text: 'The host reported a newer review safety reason. Update the CLI before continuing.',
      };
    const repairs = freshness?.checked === true ? fileRepairReasons(freshness.reasons) : [];
    const gaps =
      freshness?.checked === true
        ? freshness.reasons.filter(
            ({ code }) =>
              isCloudFolderReviewStaleCode(code) &&
              cloudFolderReviewStaleRemedy(code) === 'resolve-dependencies',
          )
        : [];
    if (repairs.length > 0 || gaps.length > 0)
      return {
        action:
          repairs.length === 0
            ? 'resolve-dependencies'
            : repairs.every((reason) => reason.code === 'local-path-refused')
              ? 'remove-or-exclude'
              : 'repair-files',
        command: gaps.some(dependencyNeedsRefresh) ? refresh : null,
        text:
          [...repairs, ...gaps].map(staleText).join('; ') +
          (gaps.some(dependencyNeedsRefresh) ? `. After the remedy, run: ${refresh}` : ''),
      };
    const stale = review.stale === true || (freshness?.checked === true && freshness.stale);
    if (stale || freshness === null || !freshness.checked) {
      const rejectable =
        !review.zeroChange &&
        freshness?.checked === true &&
        !(freshness.stale && freshness.reasons.length === 0) &&
        freshness.reasons.every(
          ({ code }) =>
            isCloudFolderReviewStaleCode(code) && !cloudFolderReviewStaleBlocksReject(code),
        );
      const reject = rejectable
        ? `\nOr put the folder back the way the cloud has it: ${exactCommand('reject', brainUrl, review, safety.generation)}`
        : '';
      return {
        action: 'refresh',
        command: refresh,
        text: `This review cannot be applied as it is. Refresh it: ${refresh}${reject}`,
      };
    }
    if (review.zeroChange) {
      const resume = exactCommand('resume', brainUrl, review, safety.generation);
      return {
        action: 'resume',
        command: resume,
        text: `No local changes to apply. Resume sync: ${resume}`,
      };
    }
    const approve = exactCommand('approve', brainUrl, review, safety.generation);
    const reject = exactCommand('reject', brainUrl, review, safety.generation);
    return {
      action: 'approve',
      command: approve,
      text: `Apply exactly these reviewed changes: ${approve}\nOr put the folder back the way the cloud has it: ${reject}\nOr keep the folder paused: ${kit.command} review keep-paused ${brainFlag(brainUrl)}`,
    };
  };

  const nextStep = (
    brainUrl: string,
    safety: FolderSyncSafety,
    review: ReviewSummary | null,
    freshness: Freshness,
  ): { readonly action: string; readonly command: string | null; readonly text: string } => {
    const holds = orderCloudFolderHolds(safety.holds);
    const recovery = holds
      .map(folderRecoveryText)
      .filter((text) => text !== null)
      .join('\n');
    if (recovery === '') return reviewNextStep(brainUrl, safety, review, freshness);
    if (onlyFolderRecovery(holds) && checkNextStep(brainUrl, safety, freshness) === null)
      return { action: 'wait', command: null, text: recovery };
    const otherHolds = holds.filter((hold) => cloudFolderRecoveryCause(hold) === null);
    let next = reviewNextStep(brainUrl, { ...safety, holds: otherHolds }, review, freshness);
    if (next.action === 'approve' || next.action === 'resume') {
      const command = `${kit.command} review refresh ${brainFlag(brainUrl)}`;
      next = {
        action: 'refresh',
        command,
        text: `Changes are also waiting for review. Build or refresh the review: ${command}`,
      };
    }
    return { ...next, text: `${next.text}\n${recovery}` };
  };

  const reviewRequiredAction = (
    reason: string,
    brainUrl: string,
    status: FolderSyncSafety | null,
    verb: 'approve' | 'reject',
  ): string => {
    const refresh = `\`${kit.command} review refresh ${brainFlag(brainUrl)}\``;
    const show = `\`${kit.command} review ${brainFlag(brainUrl)}\``;
    switch (reason) {
      case 'review-stale':
        return `The folder or the cloud changed since this review. Run ${refresh}, check ${show}, then ${verb} the new revision.`;
      case 'review-mismatch':
      case 'stale':
      case 'wrong-binding':
        return `Check ${show} for the current review, generation and revision, then run the command it shows.`;
      case 'settling':
        return `Local changes are still being made. Run ${refresh} once they stop.`;
      case 'upgrade-required':
        return `Nothing was changed and folder sync stays paused. The cloud must be updated before these changes can be applied; keep the folder paused or undo the changes in the folder and run ${refresh}.`;
      case 'too-large':
        return `Nothing was changed and folder sync stays paused. The cloud applies one review as one batch, and this one is larger than a batch may be; move some of the changes out of the folder, then run ${refresh}.`;
      case 'interrupted':
        return verb === 'reject'
          ? `To review the changes again, run ${refresh}.`
          : `Changes already applied stay applied. Run ${refresh} for a fresh review of the rest.`;
      case 'not-zero-change':
        return `This review has changes to apply; use the approve command shown by ${show}.`;
      case 'no-review':
        return `No review is waiting. Check \`${kit.command} status ${brainFlag(brainUrl)}\`.`;
      case 'root-unavailable':
        return status === null || status.holds.length === 0
          ? otherHoldStep(brainUrl).text
          : reviewNextStep(brainUrl, status, null, null).text;
      case 'stale-cursor':
      case 'invalid-cursor':
        return `The review changed while listing it; start again with \`${kit.command} review list ${brainFlag(brainUrl)}\`.`;
      case 'busy':
      case 'stopping':
        return 'Try again in a moment.';
      default:
        return `Check ${show}.`;
    }
  };

  const refusedReview = (
    json: boolean,
    result: ReviewRefusal,
    brainUrl: string,
    verb: 'approve' | 'reject' = 'approve',
  ): never => {
    const repairs = fileRepairReasons(result.staleReasons);
    const gaps = result.staleReasons.filter(
      ({ code }) =>
        isCloudFolderReviewStaleCode(code) &&
        cloudFolderReviewStaleRemedy(code) === 'resolve-dependencies',
    );
    const remedies = [...repairs, ...gaps];
    const unknownReason = result.staleReasons.some(
      ({ code }) => !isCloudFolderReviewStaleCode(code),
    );
    const action = unknownReason
      ? 'Update the CLI before continuing.'
      : remedies.length > 0
        ? remedies.map(staleText).join('; ') +
          (gaps.some(dependencyNeedsRefresh)
            ? `. After the remedy, run: ${kit.command} review refresh ${brainFlag(brainUrl)}`
            : '')
        : reviewRequiredAction(result.reason, brainUrl, result.status, verb);
    const message =
      remedies.length > 0
        ? gaps.length > 0
          ? 'Some reviewed dependencies need attention'
          : 'Some reviewed files need attention'
        : result.reason === 'root-unavailable'
          ? 'The synced folder is unavailable for review'
          : result.reason === 'failed' &&
              isCloudFolderReviewFailureCode(result.failureCode) &&
              !(verb === 'reject' && result.failureCode === 'held')
            ? FAILURE_TEXT[result.failureCode]
            : result.message.replace(/\.$/, '');
    const reasons = result.staleReasons
      .filter((reason) => !remedies.includes(reason))
      .map(staleText);
    const missing =
      result.missingVariants.length > 0
        ? ` The cloud cannot yet apply: ${result.missingVariants.join(', ')}.`
        : '';
    return kit.fail(
      json,
      result.reason,
      `${message}.${missing}${reasons.length > 0 ? ` Changed: ${reasons.join('; ')}.` : ''} ${action}`,
      refusalExit(result.reason, exits),
      {
        status: result.status === null ? null : kit.safetyJson(result.status),
        review: reviewJson(result.review),
        staleReasons: result.staleReasons,
        missingVariants: result.missingVariants,
        ...(result.failureCode === undefined ? {} : { failureCode: result.failureCode }),
        action,
      },
    );
  };

  const target = async (json: boolean, host: FolderSyncControl, brain: string | undefined) => {
    const resolved = await kit.resolveProject(json, host, brain);
    kit.requireBinding(json, resolved);
    const safety = await kit.readSafety(json, host, resolved.projectUrl);
    return { projectUrl: resolved.projectUrl, binding: resolved.binding, safety };
  };

  const exactIds = (
    json: boolean,
    options: { readonly review?: string; readonly revision?: string },
    verb: string,
  ): { readonly reviewId: string; readonly revision: string } => {
    if (options.review === undefined || options.revision === undefined)
      return kit.fail(
        json,
        'review-required',
        `${verb} needs the exact --review and --revision shown by \`${kit.command} review\`. It acts only on a revision that was reviewed. ${AGENT_ASKS_USER}`,
        exits.usage,
      );
    if (!/^[0-9a-f]{64}$/.test(options.revision))
      return kit.fail(
        json,
        'invalid-revision',
        `--revision must be the 64-character review revision shown by \`${kit.command} review\`.`,
        exits.usage,
      );
    return { reviewId: options.review, revision: options.revision };
  };

  interface ReviewOptions extends OutputFormatOptions {
    readonly project?: string;
    readonly generation?: string;
  }

  const review = new Command('review').description(
    'Review bulk changes in a paused folder: show, list, refresh, approve or reject one exact revision, keep paused or resume.',
  );

  const reviewStatus = new Command('status')
    .description(
      'Show the bulk change review for a paused folder: counts of additions, edits, renames and deletions, whether it is current, and the exact command that applies it.',
    )
    .addOption(kit.projectOption())
    .action(async (options: ReviewOptions) => {
      const json = outputFormat(options) === 'json';
      const host = await kit.runningControl(json);
      const { projectUrl: brainUrl, binding, safety } = await target(json, host, options.project);
      const result = kit.parsed(
        json,
        schemas.status,
        await kit.callValue(json, host, 'reviewStatus', [
          brainUrl,
          { bindingId: bindingIdOf(json, safety), generation: safety.generation },
        ]),
        'the review',
      );
      if (!result.ok) return refusedReview(json, result, brainUrl);
      const next = nextStep(brainUrl, result.status, result.review, result.freshness);
      const lines = [`Folder sync review for ${brainUrl}`, `Folder: ${binding?.folder ?? ''}`];
      if (result.review !== null) {
        lines.push(
          `Review ${result.review.reviewId}, revision ${result.review.revision}, generation ${result.status.generation}`,
          ...countsText(result.review),
        );
        if (result.freshness?.checked === true && result.freshness.stale) {
          const reasons = result.freshness.reasons.filter(
            (reason) =>
              !isCloudFolderReviewStaleCode(reason.code) ||
              cloudFolderReviewStaleRemedy(reason.code) === 'refresh',
          );
          lines.push(
            reasons.length === 0
              ? 'This review is out of date.'
              : `This review is out of date: ${reasons.map(staleText).join('; ')}.`,
          );
        }
      }
      if (result.settling?.activePath) lines.push(`Still changing: ${result.settling.activePath}`);
      lines.push(next.text);
      kit.print(
        json,
        {
          brainUrl,
          folder: binding?.folder ?? null,
          safety: kit.safetyJson(result.status),
          review: reviewJson(result.review),
          freshness: result.freshness,
          settling: result.settling,
          next: { action: next.action, command: next.command },
        },
        lines.join('\n'),
      );
    });
  review.addCommand(reviewStatus, { isDefault: true });

  review
    .command('list')
    .description(
      'List the changes in the review one page at a time. The list is complete only when it says so.',
    )
    .addOption(kit.projectOption())
    .option('--revision <revision>', 'The review revision to list. Defaults to the current review.')
    .option('--cursor <cursor>', 'The cursor printed at the end of the previous page.')
    .action(
      async (options: ReviewOptions & { readonly revision?: string; readonly cursor?: string }) => {
        const json = outputFormat(options) === 'json';
        const host = await kit.runningControl(json);
        const { projectUrl: brainUrl, safety } = await target(json, host, options.project);
        const result = kit.parsed(
          json,
          schemas.page,
          await kit.callValue(json, host, 'reviewPage', [
            brainUrl,
            {
              bindingId: bindingIdOf(json, safety),
              generation: safety.generation,
              ...(options.revision === undefined ? {} : { revision: options.revision }),
              cursor: options.cursor ?? null,
            },
          ]),
          'the review page',
        );
        if (!result.ok) return refusedReview(json, result, brainUrl);
        const page = result.page;
        const total = page.totals.operations + page.totals.stagedChoices + page.totals.localEffects;
        const end = page.start + page.entries.length;
        const more =
          page.next === null
            ? null
            : `${kit.command} review list ${brainFlag(brainUrl)} --revision ${page.revision} --cursor ${page.next}`;
        kit.print(
          json,
          {
            brainUrl,
            reviewId: page.reviewId,
            revision: page.revision,
            start: page.start,
            total,
            entries: page.entries.map(entryJson),
            next: page.next,
            complete: page.complete,
          },
          [
            ...page.entries.map(entryLine),
            page.complete
              ? `Changes ${total === 0 ? 0 : page.start + 1}-${end} of ${total}. This is the whole review.`
              : `Changes ${page.start + 1}-${end} of ${total}. More: ${more}`,
          ].join('\n'),
        );
      },
    );

  review
    .command('show')
    .description(
      'Show one change in the review: a line comparison for documents, size, type and digest for attachments.',
    )
    .argument('<itemKey>', 'The key printed by `folder-sync review list`.')
    .addOption(kit.projectOption())
    .option('--review <reviewId>', 'The review id. Defaults to the current review.')
    .option('--revision <revision>', 'The review revision. Defaults to the current review.')
    .action(
      async (
        itemKey: string,
        options: ReviewOptions & { readonly review?: string; readonly revision?: string },
      ) => {
        const json = outputFormat(options) === 'json';
        const host = await kit.runningControl(json);
        const { projectUrl: brainUrl, safety } = await target(json, host, options.project);
        const bindingId = bindingIdOf(json, safety);
        let reviewId = options.review;
        let revision = options.revision;
        if (reviewId === undefined || revision === undefined) {
          const first = kit.parsed(
            json,
            schemas.page,
            await kit.callValue(json, host, 'reviewPage', [
              brainUrl,
              {
                bindingId,
                generation: safety.generation,
                ...(revision === undefined ? {} : { revision }),
                cursor: null,
              },
            ]),
            'the review page',
          );
          if (!first.ok) return refusedReview(json, first, brainUrl);
          reviewId = first.page.reviewId;
          revision = first.page.revision;
        }
        const result = kit.parsed(
          json,
          itemResultSchema,
          await kit.callValue(json, host, 'reviewItemContent', [
            brainUrl,
            { bindingId, generation: safety.generation, reviewId, revision, itemKey },
          ]),
          'the change',
        );
        if (!result.ok)
          return kit.fail(
            json,
            result.reason,
            `${result.message}. ${result.reason === 'stale-review' ? `The review changed; run \`${kit.command} review ${brainFlag(brainUrl)}\`.` : `Check the key with \`${kit.command} review list ${brainFlag(brainUrl)}\`.`}`,
            refusalExit(result.reason, exits),
          );
        const lines = [
          `Change ${itemKey} in review ${reviewId} (revision ${revision})`,
          sideText('On this computer', result.local),
          sideText('In the cloud', result.cloud),
        ];
        if (result.local.kind === 'document' || result.cloud.kind === 'document') {
          const before = result.cloud.kind === 'document' ? result.cloud.text : '';
          const after = result.local.kind === 'document' ? result.local.text : '';
          const diff =
            (result.cloud.kind === 'document' || result.cloud.kind === 'absent') &&
            (result.local.kind === 'document' || result.local.kind === 'absent')
              ? lineDiff(before, after)
              : null;
          if (diff !== null) lines.push('--- in the cloud', '+++ on this computer', ...diff);
        }
        kit.print(
          json,
          {
            brainUrl,
            itemKey,
            reviewId,
            revision,
            local: result.local,
            cloud: result.cloud,
          },
          lines.join('\n'),
        );
      },
    );

  review
    .command('refresh')
    .description(
      'Rebuild the review from the folder as it is now. It waits for local changes to stop and approves nothing.',
    )
    .addOption(kit.projectOption())
    .addOption(kit.generationOption())
    .action(async (options: ReviewOptions) => {
      const json = outputFormat(options) === 'json';
      const host = await kit.runningControl(json);
      const { projectUrl: brainUrl, safety } = await target(json, host, options.project);
      const generation = kit.expectGeneration(json, options.generation, safety, brainUrl);
      const result = kit.parsed(
        json,
        schemas.plain,
        await kit.callValue(
          json,
          host,
          'reviewRefresh',
          [brainUrl, { bindingId: bindingIdOf(json, safety), generation }],
          { timeoutMs: REVIEW_REFRESH_TIMEOUT_MS },
        ),
        'the refreshed review',
      );
      if (!result.ok) return refusedReview(json, result, brainUrl);
      const next = nextStep(
        brainUrl,
        result.status,
        result.review,
        result.review === null ? null : { checked: true, stale: false, reasons: [] },
      );
      kit.print(
        json,
        {
          brainUrl,
          safety: kit.safetyJson(result.status),
          review: reviewJson(result.review),
          next: { action: next.action, command: next.command },
        },
        [
          'Refreshed the review.',
          ...(result.review === null ? [] : countsText(result.review)),
          next.text,
        ].join('\n'),
      );
    });

  review
    .command('approve')
    .description(
      'Apply exactly one reviewed set of changes, named by its review id and revision. It never approves later changes.',
    )
    .addOption(kit.projectOption())
    .option('--review <reviewId>', 'The review id shown by `folder-sync review`.')
    .option('--revision <revision>', 'The review revision shown by `folder-sync review`.')
    .addOption(kit.generationOption())
    .action(
      async (options: ReviewOptions & { readonly review?: string; readonly revision?: string }) => {
        const json = outputFormat(options) === 'json';
        const ids = exactIds(json, options, 'approve');
        const host = await kit.runningControl(json);
        const { projectUrl: brainUrl, safety } = await target(json, host, options.project);
        const generation = kit.expectGeneration(json, options.generation, safety, brainUrl);
        const result = kit.parsed(
          json,
          schemas.plain,
          await kit.callValue(
            json,
            host,
            'reviewApprove',
            [brainUrl, { bindingId: bindingIdOf(json, safety), generation, ...ids }],
            { timeoutMs: REVIEW_APPLY_TIMEOUT_MS },
          ),
          'the approval',
        );
        if (!result.ok) return refusedReview(json, result, brainUrl);
        kit.print(
          json,
          { brainUrl, applied: true, safety: kit.safetyJson(result.status) },
          `Applied the reviewed changes. Other reasons sync is paused stay until they are resolved.\n${kit.safetyText(result.status, brainUrl)}`,
        );
      },
    );

  review
    .command('reject')
    .description(
      'Put the folder back the way the cloud has it, undoing exactly one reviewed set of changes named by its review id and revision. Removed or replaced files go to the sync trash, and sync resumes.',
    )
    .addOption(kit.projectOption())
    .option('--review <reviewId>', 'The review id shown by `folder-sync review`.')
    .option('--revision <revision>', 'The review revision shown by `folder-sync review`.')
    .addOption(kit.generationOption())
    .action(
      async (options: ReviewOptions & { readonly review?: string; readonly revision?: string }) => {
        const json = outputFormat(options) === 'json';
        const ids = exactIds(json, options, 'reject');
        const host = await kit.runningControl(json);
        const { projectUrl: brainUrl, safety } = await target(json, host, options.project);
        const generation = kit.expectGeneration(json, options.generation, safety, brainUrl);
        const result = kit.parsed(
          json,
          schemas.plain,
          await kit.callValue(
            json,
            host,
            'reviewReject',
            [brainUrl, { bindingId: bindingIdOf(json, safety), generation, ...ids }],
            { timeoutMs: REVIEW_APPLY_TIMEOUT_MS },
          ),
          'the rejection',
        );
        if (!result.ok) return refusedReview(json, result, brainUrl, 'reject');
        kit.print(
          json,
          { brainUrl, rejected: true, safety: kit.safetyJson(result.status) },
          `Put the folder back the way the cloud has it. Removed or replaced files are in the sync trash. Other reasons sync is paused stay until they are resolved.\n${kit.safetyText(result.status, brainUrl)}`,
        );
      },
    );

  review
    .command('keep-paused')
    .description('Record that the folder stays paused with its review unapplied. Nothing changes.')
    .addOption(kit.projectOption())
    .addOption(kit.generationOption())
    .action(async (options: ReviewOptions) => {
      const json = outputFormat(options) === 'json';
      const host = await kit.runningControl(json);
      const { projectUrl: brainUrl, safety } = await target(json, host, options.project);
      const generation = kit.expectGeneration(json, options.generation, safety, brainUrl);
      const result = kit.parsed(
        json,
        schemas.keepPaused,
        await kit.callValue(json, host, 'reviewKeepPaused', [
          brainUrl,
          { bindingId: bindingIdOf(json, safety), generation },
        ]),
        'the keep-paused answer',
      );
      if (!result.ok) return refusedReview(json, result, brainUrl);
      kit.print(
        json,
        {
          brainUrl,
          keptPausedAtMs: result.keptPausedAtMs,
          review: reviewJson(result.review),
          safety: kit.safetyJson(result.status),
        },
        'Folder sync stays paused. Nothing was applied.',
      );
    });

  review
    .command('resume')
    .description(
      'Resume sync after a review that has no local changes to apply, named by its review id and revision. Other pauses stay.',
    )
    .addOption(kit.projectOption())
    .option('--review <reviewId>', 'The review id shown by `folder-sync review`.')
    .option('--revision <revision>', 'The review revision shown by `folder-sync review`.')
    .addOption(kit.generationOption())
    .action(
      async (options: ReviewOptions & { readonly review?: string; readonly revision?: string }) => {
        const json = outputFormat(options) === 'json';
        const ids = exactIds(json, options, 'resume');
        const host = await kit.runningControl(json);
        const { projectUrl: brainUrl, safety } = await target(json, host, options.project);
        const generation = kit.expectGeneration(json, options.generation, safety, brainUrl);
        const result = kit.parsed(
          json,
          schemas.plain,
          await kit.callValue(json, host, 'reviewResume', [
            brainUrl,
            { bindingId: bindingIdOf(json, safety), generation, ...ids },
          ]),
          'the resume answer',
        );
        if (!result.ok) return refusedReview(json, result, brainUrl);
        kit.print(
          json,
          { brainUrl, resumed: true, safety: kit.safetyJson(result.status) },
          `Resumed sync after the review. Other reasons sync is paused stay until they are resolved.\n${kit.safetyText(result.status, brainUrl)}`,
        );
      },
    );

  const stageRequiredAction = (reason: string, brainUrl: string, conflictId: string) => {
    switch (reason) {
      case 'local-unavailable':
        return 'Restore read access and a regular page file inside this folder and within its size limit, then choose again.';
      case 'not-held':
        return 'Folder sync is not paused, so nothing needs staging; resolve the conflict in the app.';
      case 'conflict-changed':
        return `The conflict changed since its revision was read. Run \`${kit.command} conflicts stage ${conflictId} ${brainFlag(brainUrl)}\` again without --revision to stage against the current one.`;
      case 'not-found':
        return 'No conflict is tracked for that document.';
      case 'stale':
      case 'wrong-binding':
        return `Check \`${kit.command} status ${brainFlag(brainUrl)}\`, then retry with the current generation.`;
      default:
        return `Check \`${kit.command} status ${brainFlag(brainUrl)}\`.`;
    }
  };

  interface StageOptions extends ReviewOptions {
    readonly strategy?: string;
    readonly contentFile?: string;
    readonly revision?: string;
  }

  const conflicts = new Command('conflicts').description(
    'Stage or unstage a conflict choice while folder sync is paused. A staged choice applies only after the review is applied.',
  );

  conflicts
    .command('stage')
    .description(
      'Stage how to resolve one conflict while folder sync is paused. It changes nothing until the review that includes it is applied.',
    )
    .argument('<conflictId>', 'The conflicted document (its document name).')
    .addOption(kit.projectOption())
    .addOption(new Option('--strategy <strategy>', 'How to resolve it.').choices([...STRATEGIES]))
    .option('--content-file <path>', 'With --strategy content: a file holding the merged text.')
    .option(
      '--revision <revision>',
      'The conflict revision you looked at. Defaults to the current one.',
    )
    .addOption(kit.generationOption())
    .action(async (conflictId: string, options: StageOptions) => {
      const json = outputFormat(options) === 'json';
      const strategy = options.strategy;
      if (strategy === undefined)
        return kit.fail(
          json,
          'strategy-required',
          `Choose how to resolve it with --strategy ${STRATEGIES.join('|')}.`,
          exits.usage,
        );
      if ((strategy === 'content') !== (options.contentFile !== undefined))
        return kit.fail(
          json,
          'content-file',
          '--content-file is required with --strategy content and not allowed otherwise.',
          exits.usage,
        );
      let manualContent: string | undefined;
      if (options.contentFile !== undefined) {
        try {
          manualContent = await readFile(resolve(kit.cwd, options.contentFile), 'utf8');
        } catch (error) {
          return kit.fail(
            json,
            'content-file-unreadable',
            `${options.contentFile} could not be read: ${error instanceof Error ? error.message : String(error)}`,
            exits.usage,
          );
        }
      }
      const host = await kit.runningControl(json);
      const { projectUrl: brainUrl, safety } = await target(json, host, options.project);
      const generation = kit.expectGeneration(json, options.generation, safety, brainUrl);
      const conflict = kit.parsed(
        json,
        conflictSchema,
        await kit.callValue(json, host, 'conflictContent', [brainUrl, conflictId]),
        'the conflict',
      );
      if (conflict === null)
        return kit.fail(
          json,
          'not-found',
          `No conflict is tracked for ${conflictId}.`,
          exits.refused,
        );
      if (options.revision !== undefined && options.revision !== conflict.revision)
        return kit.fail(
          json,
          'conflict-changed',
          `The conflict on ${conflict.relPath} changed since revision ${options.revision}; it is at revision ${conflict.revision} now. ${stageRequiredAction('conflict-changed', brainUrl, conflictId)}`,
          exits.retry,
          { conflictRevision: conflict.revision },
        );
      const result = kit.parsed(
        json,
        schemas.stage,
        await kit.callValue(json, host, 'stageConflictChoice', [
          brainUrl,
          {
            bindingId: bindingIdOf(json, safety),
            generation,
            conflictId,
            conflictRevision: conflict.revision,
            strategy,
            ...(manualContent === undefined ? {} : { manualContent }),
          },
        ]),
        'the staged choice',
      );
      if (!result.ok) {
        const action = stageRequiredAction(result.reason, brainUrl, conflictId);
        return kit.fail(
          json,
          result.reason,
          `${result.message}. ${action}`,
          refusalExit(result.reason, exits),
          {
            status: result.status === null ? null : kit.safetyJson(result.status),
            action,
          },
        );
      }
      kit.print(
        json,
        {
          brainUrl,
          staged: result.staged,
          applied: false,
          safety: kit.safetyJson(result.status),
        },
        `Staged ${strategy} for ${conflict.relPath}. It is not applied yet: it applies only when the folder's review that includes it is applied (\`${kit.command} review ${brainFlag(brainUrl)}\`).`,
      );
    });

  conflicts
    .command('unstage')
    .description('Remove a staged conflict choice. The conflict stays as it is.')
    .argument('<conflictId>', 'The conflicted document (its document name).')
    .addOption(kit.projectOption())
    .addOption(kit.generationOption())
    .action(async (conflictId: string, options: ReviewOptions) => {
      const json = outputFormat(options) === 'json';
      const host = await kit.runningControl(json);
      const { projectUrl: brainUrl, safety } = await target(json, host, options.project);
      const generation = kit.expectGeneration(json, options.generation, safety, brainUrl);
      const result = kit.parsed(
        json,
        schemas.stage,
        await kit.callValue(json, host, 'unstageConflictChoice', [
          brainUrl,
          { bindingId: bindingIdOf(json, safety), generation, conflictId },
        ]),
        'the unstage answer',
      );
      if (!result.ok) {
        const action = stageRequiredAction(result.reason, brainUrl, conflictId);
        return kit.fail(
          json,
          result.reason,
          `${result.message}. ${action}`,
          refusalExit(result.reason, exits),
          {
            status: result.status === null ? null : kit.safetyJson(result.status),
            action,
          },
        );
      }
      kit.print(
        json,
        { brainUrl, conflictId, staged: null, safety: kit.safetyJson(result.status) },
        `Unstaged the choice for ${conflictId}. The conflict stays unresolved.`,
      );
    });

  return [review, conflicts];
}

export async function reviewForStatus(
  kit: FolderSyncCommandKit,
  json: boolean,
  host: FolderSyncControl,
  brainUrl: string,
  safety: FolderSyncSafety,
): Promise<ReturnType<typeof reviewJson> | null> {
  if (
    safety.bindingId === null ||
    onlyFolderRecovery(safety.holds) ||
    !safety.holds.some(
      (hold) => hold.kind === 'bulk-review-required' || hold.kind === 'batch-interrupted',
    )
  )
    return null;
  const read = reviewSchemas(kit.safetySchema).status.safeParse(
    await kit.callValue(json, host, 'reviewStatus', [
      brainUrl,
      { bindingId: safety.bindingId, generation: safety.generation },
    ]),
  );
  return read.success && read.data.ok ? reviewJson(read.data.review) : null;
}

const FAILURE_TEXT: Readonly<Record<CloudFolderReviewFailureCode, string>> = {
  'folder-unavailable':
    'The synced folder could not be checked. Restore access to the folder and make sure it is available, then try again. Nothing in this batch was applied',
  'check-failed': 'The review could not be checked. Try again. Nothing in this batch was applied',
  'cloud-retryable':
    'The cloud is not ready to apply this review. Wait a moment, then try again. Nothing in this batch was applied',
  'local-unreadable':
    'The reviewed files could not be read. Check file and folder access, then refresh the review. Nothing in this batch was applied',
  'cloud-access-refused':
    'The cloud refused access to the reviewed items. Check your brain access with its owner before trying again. Nothing in this batch was applied',
  'client-update-required':
    'Update OpenKnowledge before applying this review. Nothing in this batch was applied',
  'binding-refused':
    "This folder's cloud connection is no longer valid. Contact support before reviewing again. Nothing in this batch was applied",
  'cloud-incompatible':
    'The review is not compatible with the cloud service. Update OpenKnowledge or contact support before trying again. Nothing in this batch was applied',
  'cloud-refused':
    'The cloud refused this review. Check your brain in the cloud before trying again. Nothing in this batch was applied',
  'registration-pending':
    'The cloud has not confirmed this batch registration. Its changes have not been sent or applied. Folder sync retries automatically',
  'cloud-unavailable':
    'The cloud could not be reached. Check your connection and try again. Nothing in this batch was applied',
  'authentication-required':
    'Sign in again, then try applying the review. Nothing in this batch was applied',
  'admission-changed':
    "A reviewed file is excluded or can't be checked safely. Check the ignore rules and file access, then refresh the review. Nothing in this batch was applied",
  held: 'Another folder sync pause needs attention. Resolve it, then try applying the review. Nothing in this batch was applied',
  'unsupported-local-choice':
    'A staged conflict choice cannot be applied. Change or remove it, then refresh the review. Nothing in this batch was applied',
  'registration-incompatible':
    'Update OpenKnowledge before applying this review. Nothing in this batch was applied',
  'registration-refused':
    'The cloud could not register this batch. Refresh the review and try again. Nothing in this batch was applied',
  'start-failed':
    'The reviewed changes could not start applying. Try again. Nothing in this batch was applied',
};

const DEPENDENCY_TEXT: Readonly<Record<CloudFolderReviewDependencyGapReason, string>> = {
  'too-large': 'Too many related documents need checking. Undo this rename before reviewing again',
  busy: 'A related document is still changing. Wait for it to finish, then refresh the review',
  missing:
    'The renamed item is missing in the cloud. Restore it or undo this rename before reviewing again',
  unsupported:
    'The cloud service cannot check related links. Update the cloud service or undo this rename before reviewing again',
  unanswered:
    'The cloud did not return related links. Check your connection, then refresh the review',
  'renamed-document-also-edited':
    'This renamed document was also edited. Undo its rename or its edits, then refresh the review',
  'linking-document-also-changed':
    'This linking document also has reviewed changes. Undo those changes or the related rename, then refresh the review',
  unknown: 'Related links cannot be checked safely. Undo the renames before reviewing again',
};
