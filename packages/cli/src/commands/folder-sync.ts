import { posix, resolve } from 'node:path';
import { AGENT_ASKS_USER, selectedCloudServer } from '@inkeep/openknowledge-core/brain-discovery';
import {
  currentCloudBrainUrl,
  parseCloudBrainUrl,
} from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  CLOUD_FOLDER_COMMAND_FAILURE_REASONS,
  CLOUD_FOLDER_UPLOAD_RECHECK_RESULTS,
  type CloudFolderRecoveryLifecycle,
  type CloudFolderStuckOwner,
  type CloudFolderStuckReason,
  type CloudFolderStuckStanding,
  cloudFolderDiagnostic,
  cloudFolderGitPause,
  cloudFolderGitUnverifiedRows,
  cloudFolderHoldCauseLabel,
  cloudFolderHoldCauses,
  cloudFolderHoldGuide,
  cloudFolderLeadHoldCause,
  cloudFolderRecoveryCause,
  cloudFolderRepairCategory,
  cloudFolderStuckStanding,
  cloudFolderSyncOf,
  folderSyncAction,
  folderSyncNeedsAppUpdate,
  folderSyncNeedsEditAccess,
  folderSyncOutcomeWaitsForAppUpdate,
  hasHoldBesideAppUpdate,
  isCarriedHold,
  isCloudFolderLockUnreadable,
  isFolderSyncConnectingHold,
  isFolderSyncRegistrationPendingHold,
  isFolderSyncUnregisteredHold,
  orderCloudFolderHolds,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { FolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import { Command, Option } from 'commander';
import { z } from 'zod';
import {
  type FolderSyncRecordsGuidance,
  type FolderSyncRecordsProblem,
  folderSyncRecordsGuidance,
  folderSyncRecordsText,
} from '../background-host/sync/folder-sync-records.ts';
import {
  commandWord,
  FOLDER_SYNC_NOT_RUNNING,
  FOLDER_SYNC_NOT_RUNNING_APP_ACCOUNT,
  NO_FOLDER_KEPT_IN_STEP,
  SAVED_STATE_FOLDER_METHODS,
} from '../background-host/sync/folder-sync-running.ts';
import { inheritedBrainOptionValue } from '../brain/brain-option.ts';
import { bindingOnServer } from '../brain/folder-binding.ts';
import { EXIT, exitWith } from '../brain/generator/exit-codes.ts';
import { brainCliProduct } from '../brain/running-product.ts';
import {
  addOutputFormatOptions,
  type OutputFormatOptions,
  outputFormat,
} from '../output-format.ts';
import { confirmDestructive } from '../ui/confirm.ts';
import { asSentence } from '../utils/as-sentence.ts';
import { folderRecoveryText } from './folder-recovery.ts';
import {
  type FolderSyncCommandKit,
  folderReviewCommands,
  reviewForStatus,
} from './folder-review.ts';
import type { lookupFolderSyncName } from './folder-sync-name.ts';
import {
  checkedOutBranches,
  FOLDER_SYNC_BRANCH_COMMAND,
  FOLDER_SYNC_BRANCHES_DESCRIPTION,
  FOLDER_SYNC_COMMAND,
  folderSyncBranchCommandBase,
  notCheckedOutText,
  switchConfirmText,
} from './folder-sync-text.ts';

const folderSyncCommandLine = () => `${brainCliProduct().cliCommandName} ${FOLDER_SYNC_COMMAND}`;

const firstSync = () =>
  `Start syncing a folder with \`${brainCliProduct().cliCommandName} brains create_from_folder\` for a new Cloud brain or \`${brainCliProduct().cliCommandName} brains bind_folder\` for an existing one, or from the app.`;

function linkFolderStep(brainUrl: string): string {
  const { cliCommandName, productName } = brainCliProduct();
  const address = parseCloudBrainUrl(brainUrl);
  const brain = address === null ? '<ID or scope/name>' : commandWord(address.projectId);
  return `To sync a folder with this brain, choose one in the ${productName} app or run \`${cliCommandName} brains bind_folder --brain ${brain} --op.folder <folder>\`.`;
}

const BRANCH_REF_PREFIX = 'refs/heads/';

export interface FolderSyncStuckFile {
  readonly rechecksAutomatically?: boolean;
  readonly relPath: string;
  readonly reason: CloudFolderStuckReason | null;
  readonly detail: string | null;
  readonly owner: CloudFolderStuckOwner;
  readonly recovery?: {
    readonly lifecycle: CloudFolderRecoveryLifecycle;
    readonly localCopy?: 'present' | 'absent' | undefined;
    readonly unsentLocalChange?: 'deletion' | undefined;
  };
}

export type FolderSyncState =
  | { readonly readable: false }
  | {
      readonly readable: true;
      readonly phase: string;
      readonly pending: number;
      readonly stuck: readonly FolderSyncStuckFile[];
      readonly unreadableStuck: number;
      readonly recordsProblem?: FolderSyncRecordsProblem;
    };

export interface FolderSyncBinding {
  readonly projectUrl: string;
  readonly folder: string;
  readonly syncState?: FolderSyncState;
}

export type FolderSyncUnavailable = {
  readonly unavailable: 'not-running' | 'too-new' | 'too-old' | 'unverified' | 'stopping';
  readonly message: string;
};

export interface FolderSyncControl {
  running(): Promise<boolean | FolderSyncUnavailable>;
  folders(): Promise<readonly FolderSyncBinding[] | FolderSyncUnavailable>;
  call(
    method: string,
    args: readonly unknown[],
    options?: { readonly timeoutMs?: number },
  ): Promise<{ readonly value: unknown } | FolderSyncUnavailable>;
}

export interface FolderSyncDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly cwd: string;
  readonly lookupName: (selector: string) => ReturnType<typeof lookupFolderSyncName>;
  readonly bindingAt: (cwd: string) => string | null;
  readonly control: () => Promise<FolderSyncControl>;
  readonly appOwnsSync?: () => Promise<boolean>;
  readonly confirm?: (prompt: string) => Promise<boolean>;
}

const holdCauseSchema = z.object({
  since: z.number(),
  detail: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
});
const holdSchema = z.object({
  causes: z.array(holdCauseSchema).min(1).optional(),
  kind: z.string(),
  since: z.number(),
  detail: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
});

const safetySchema = z.object({
  bindingId: z.string().nullable(),
  generation: z.number().int().nonnegative(),
  phase: z.string(),
  holds: z.array(holdSchema),
  rescanRequired: z.boolean(),
});

type Safety = z.infer<typeof safetySchema>;
type Hold = z.infer<typeof holdSchema>;

export type FolderSyncSafety = Safety;

const refusalSchema = z.object({
  ok: z.literal(false),
  reason: z.string(),
  message: z.string(),
  status: safetySchema.nullable(),
});

const safetyResultSchema = z.union([
  z.object({ ok: z.literal(true), status: safetySchema }),
  refusalSchema,
]);

const retiredSchema = z.array(
  z.object({
    projectUrl: z.string(),
    folder: z.string(),
    cause: z.string(),
    retiredAt: z.number(),
    sync: z.literal('off'),
    recovery: z.string(),
  }),
);

type Retired = z.infer<typeof retiredSchema>[number];

const headSchema = z.union([
  z.object({ kind: z.literal('branch'), ref: z.string(), resolved: z.boolean() }),
  z.object({ kind: z.literal('detached') }),
  z.object({ kind: z.literal('unreadable'), reason: z.string(), detail: z.string().nullable() }),
]);

const coverageSchema = z.object({
  coverageRevision: z.string(),
  policyRevision: z.number(),
  policyState: z.string(),
  confirmable: z.boolean(),
  eligibility: z.string(),
  repositories: z.array(
    z.object({
      coverageRoot: z.string(),
      relation: z.string(),
      layout: z.string(),
      worktreeRoot: z.string(),
      head: headSchema,
      suggestedRef: z.string().nullable(),
      chosenRef: z.string().nullable(),
      selectableRefs: z.array(z.string()),
      omittedRefs: z.number(),
    }),
  ),
  blockers: z.array(z.record(z.string(), z.unknown())),
  associations: z.array(
    z.object({
      coverageRoot: z.string().nullable(),
      state: z.string(),
      expectedRef: z.string().nullable(),
      actualRef: z.string().nullable(),
      cause: z.string().nullable(),
      path: z.string().nullable(),
    }),
  ),
});

type Coverage = z.infer<typeof coverageSchema>;

const coverageResultSchema = z.union([
  z.object({ ok: z.literal(true), status: safetySchema, coverage: coverageSchema }),
  refusalSchema,
]);

const confirmResultSchema = z.union([
  z.object({ ok: z.literal(true), status: safetySchema, policyRevision: z.number() }),
  refusalSchema.extend({
    problems: z.array(z.record(z.string(), z.unknown())).default([]),
    coverageRevision: z.string().nullable().default(null),
  }),
]);

const HOLD_TEXT: Readonly<Record<string, string>> = {
  'root-missing':
    'The synced folder is missing. Nothing syncs in either direction until it is back.',
  'root-replaced':
    'The folder at this location is not the folder that was synced. Nothing syncs until it is confirmed as a replacement.',
  'branch-selection-required':
    'A repository in this folder is not the one this brain syncs from. Nothing syncs until the brain is switched to the checked-out branch.',
  'branch-mismatch':
    'A repository is not on the branch this brain syncs from. Check that branch out and sync resumes on its own, or switch the brain to the checked-out branch.',
  'git-unverified': 'The Git repositories in this folder could not be checked.',
  'submodule-unsupported':
    'This folder includes a Git submodule, which folder sync does not support. Nothing was deleted and Git was not changed.',
  'binding-disabled':
    'Folder sync was turned off for this folder and stays paused until turned back on.',
  'bulk-review-required': 'Changes are waiting for review. Nothing syncs until they are reviewed.',
  'batch-interrupted':
    'Applying reviewed changes stopped partway. The remaining changes need a fresh review.',
  'outcome-checking':
    'A change was sent to the cloud and its result has not arrived. Sync waits until the result is known.',
  'protocol-upgrade-required':
    'The cloud needs a newer version of OpenKnowledge to sync this folder.',
  'access-unavailable': 'The account that synced this folder cannot reach this brain right now.',
};

const orderedHolds = orderCloudFolderHolds;

function holdAction(hold: Hold): string | null {
  if (cloudFolderRecoveryCause(hold) !== null) return null;
  switch (hold.kind) {
    case 'root-missing':
      return 'reconnect';
    case 'root-replaced':
      return 'replace-root --confirm';
    case 'branch-selection-required':
    case 'branch-mismatch':
      return cloudFolderGitPause(hold)?.action === null ? null : 'branch';
    case 'binding-disabled':
      return 'on';
    case 'bulk-review-required':
    case 'batch-interrupted':
      return 'review';
    default:
      return null;
  }
}

function branchLabel(ref: string | null): string | null {
  if (ref === null) return null;
  return ref.startsWith(BRANCH_REF_PREFIX) ? ref.slice(BRANCH_REF_PREFIX.length) : ref;
}

function repoLabel(coverageRoot: string | null): string {
  return coverageRoot === null || coverageRoot === '' ? '.' : coverageRoot;
}

function brainFlag(brainUrl: string): string {
  return `--brain ${brainUrl}`;
}

function gitUnverifiedCauseCopy(cause: string | null, path: string | null): string {
  switch (cause) {
    case 'git-unavailable':
      return `Git isn't available on this computer, so the repositories can't be checked.`;
    case 'git-settling':
      return `Git is changing in this folder. Sync waits for it to settle.`;
    case 'operation-in-progress':
      return path === null
        ? `A Git operation is still in progress. Sync waits until it finishes.`
        : `A Git operation is still in progress (${path} exists). Sync waits until it finishes.`;
    case 'watch-failed':
    case 'watch-limit':
      return `Git changes in this folder can't be watched right now.`;
    case 'limit-exceeded':
      return `This folder is too large to check for Git repositories.`;
    case 'unsafe-ownership':
      return `Git refuses to read a repository here because of its file ownership.`;
    case 'metadata-unreadable':
    case 'metadata-malformed':
    case 'head-unreadable':
      return path === null
        ? `Git data in this folder can't be read.`
        : `Git data at ${path} can't be read.`;
    case 'directory-unreadable':
      return path === null ? `Part of this folder can't be read.` : `${path} can't be read.`;
    case 'changed-during-scan':
      return `Files in this folder changed while Git was being checked.`;
    case 'aborted':
      return `The Git check stopped before it finished.`;
    default:
      return `The Git repositories in this folder couldn't be checked.`;
  }
}

function gitUnverifiedRowText(
  row: ReturnType<typeof cloudFolderGitUnverifiedRows>[number],
  needsUpdate: boolean,
): string {
  const cause = `${row.coverageRoot || 'This folder'}: ${gitUnverifiedCauseCopy(row.cause, row.path)}`;
  const remedy = gitUnverifiedRemedyCopy(row.cause, needsUpdate);
  return remedy === null ? cause : `${cause} ${remedy}`;
}

function gitUnverifiedRemedyCopy(cause: string | null, needsUpdate: boolean): string | null {
  switch (cause) {
    case 'git-unavailable':
      return `Install Git or fix its installation. Sync stays paused until Git is usable.`;
    case 'limit-exceeded':
      return `Git checks allow at most 25,000 folders and 256 repositories, with depth and time limits. Reduce the included folders or add exclusions to .gitignore.`;
    case 'unsafe-ownership':
      return `Fix the repository's ownership or mark it safe in Git after checking that you trust it.`;
    case 'watch-limit':
      return `Git monitoring allows at most 512 watched directories and 512 polled paths. Reduce the included repositories or add exclusions to .gitignore.`;
    case 'watch-failed':
      return `Check file permissions and the system's file watcher limit, then restart the app.`;
    case 'directory-unreadable':
    case 'root-unavailable':
    case 'metadata-unreadable':
    case 'metadata-malformed':
    case 'head-unreadable':
    case 'git-error':
    case 'submodule-metadata-disagreement':
      return `Check folder permissions and repair the repository's Git data. Sync stays paused until the check succeeds.`;
    case 'operation-in-progress':
    case 'git-settling':
    case 'changed-during-scan':
    case 'aborted':
      return needsUpdate ? null : `Sync resumes on its own once the check succeeds.`;
    default:
      return `Sync stays paused until Git can be checked. Check Git and folder permissions if this continues.`;
  }
}

function holdExplanation(hold: Hold, needsUpdate: boolean): string {
  if (folderSyncNeedsEditAccess(hold))
    return 'To sync this folder, you need edit access to this brain.';
  const recovery = folderRecoveryText(hold);
  if (recovery !== null) return recovery;
  if (hold.kind === 'bulk-review-required' && hold.detail.cause === 'bulk-change')
    return 'Many files were deleted or edited at once. Nothing syncs until they are reviewed.';
  if (hold.kind === 'outcome-checking' && isFolderSyncRegistrationPendingHold(hold))
    return `The cloud has not confirmed this batch registration. Its changes have not been sent or applied. ${needsUpdate ? 'Registration waits until OpenKnowledge is updated.' : 'Folder sync retries automatically.'}`;

  if (hold.kind === 'state-repair-needed') {
    const cause = cloudFolderLeadHoldCause(hold).detail.cause;
    if (cause === 'classification-failed')
      return "This folder couldn't be scanned. Sync stays paused in both directions and resumes once the scan succeeds.";
    if (cloudFolderRepairCategory(cause) === 'version')
      return "This folder's sync state was written by a newer version of OpenKnowledge.";
    const category = cloudFolderRepairCategory(cause);
    if (category === 'damaged')
      return "This folder's saved sync state is missing or damaged. Keep the local folder and saved state intact, and contact support before resuming.";
    if (category === 'identity')
      return 'This saved sync setup belongs to a different brain address. Open the original brain and keep the local folder and saved state intact.';
    if (category === 'revoked')
      return "The cloud revoked this folder's sync registration. Keep local files and retained edits, and contact support to restore syncing.";
    if (category === 'replacement')
      return "The cloud already has a different replacement for this folder's sync registration. Keep local files and retained edits, and contact support before replacing the setup.";
    if (category === 'registration')
      return 'The cloud returned a sync registration it had just refused. Keep local files and retained edits, and contact support to repair the registration.';

    return category === 'custody'
      ? "This folder's saved sync state couldn't be read or saved, so sync stays paused to keep both sides unchanged. Check disk space and folder permissions, then restart the app."
      : "This folder's sync setup needs attention. Sync stays paused to keep both sides unchanged. Check the reported cause before continuing.";
  }
  if (hold.kind === 'branch-mismatch') return branchHoldText(hold, needsUpdate);
  if (hold.kind !== 'git-unverified') return HOLD_TEXT[hold.kind] ?? 'Folder sync is paused.';
  const row = cloudFolderGitUnverifiedRows(hold)[0];
  return row === undefined
    ? "The Git repositories in this folder couldn't be checked."
    : gitUnverifiedRowText(row, needsUpdate);
}

function branchHoldText(hold: Hold, needsUpdate: boolean): string {
  const pause = cloudFolderGitPause(hold);
  if (pause?.pauses.some(({ kind }) => kind === 'detached'))
    return needsUpdate
      ? 'A repository has no branch checked out (a detached HEAD). Check out a branch in Git: the branch this brain syncs from, or another branch you can then switch the brain to.'
      : 'A repository has no branch checked out (a detached HEAD). Check out a branch in Git: on the branch this brain syncs from, sync resumes on its own; on another branch, you can then switch the brain to it.';
  if (pause?.action === 'resume')
    return "A repository's Git data was removed while sync was paused. Restore it, or resume sync with the folder as it is.";
  if (pause?.action === null)
    return needsUpdate
      ? 'A repository is not on the branch this brain syncs from. Check that branch out.'
      : 'A repository is not on the branch this brain syncs from. Check that branch out and sync resumes on its own.';
  if (needsUpdate)
    return 'A repository is not on the branch this brain syncs from. Check that branch out, or switch the brain to the checked-out branch.';
  return HOLD_TEXT['branch-mismatch'] ?? 'Folder sync is paused.';
}

function holdDetails(hold: Hold, needsUpdate: boolean): string[] {
  if (hold.kind === 'access-unavailable' || hold.kind === 'protocol-upgrade-required') {
    const cause = cloudFolderHoldCauseLabel(hold.detail);
    return cause === '' ? [] : [`Cause: ${cause}`];
  }
  if (hold.kind === 'state-repair-needed')
    return hold.detail.cause === 'classification-failed'
      ? [
          `Scan: ${cloudFolderDiagnostic(hold.detail.scan)}`,
          `Error: ${cloudFolderDiagnostic(hold.detail.error)}`,
        ]
      : [`Cause: ${cloudFolderHoldCauseLabel(hold.detail)}`];
  if (hold.kind === 'git-unverified')
    return cloudFolderGitUnverifiedRows(hold)
      .slice(1)
      .map((row) => gitUnverifiedRowText(row, needsUpdate));
  return [];
}

function causeExplanation(hold: Hold, cause: Hold, needsUpdate: boolean): string {
  return isFolderSyncUnregisteredHold(cause) && folderSyncNeedsEditAccess(hold)
    ? 'Waiting for the cloud to register this folder.'
    : holdExplanation(cause, needsUpdate);
}

function holdJson(hold: Hold, needsUpdate: boolean) {
  const action = holdAction(hold);
  const lead = cloudFolderLeadHoldCause(hold);
  const guide = cloudFolderHoldGuide(hold);
  return {
    kind: hold.kind,
    ...lead,
    diagnosticLines: holdDetails({ kind: hold.kind, ...lead }, needsUpdate),
    ...(guide === undefined ? {} : { helpUrl: guide.url, helpLabel: guide.label }),
    ...(cloudFolderHoldCauses(hold).length > 1
      ? {
          causes: cloudFolderHoldCauses(hold).map((cause) => {
            const one = { kind: hold.kind, ...cause };
            return {
              ...cause,
              explanation: causeExplanation(hold, one, needsUpdate),
              diagnosticLines: holdDetails(one, needsUpdate),
            };
          }),
        }
      : {}),
    explanation: holdExplanation(hold, needsUpdate),
    action,
  };
}

function safetyJson(safety: Safety) {
  const needsUpdate = folderSyncNeedsAppUpdate(safety.holds);
  return {
    bindingId: safety.bindingId,
    generation: safety.generation,
    phase: safety.phase,
    rescanRequired: safety.rescanRequired,
    holds: orderedHolds(safety.holds).map((hold) => holdJson(hold, needsUpdate)),
  };
}

function safetyText(safety: Safety, brainUrl: string): string {
  const lines = [`Safety phase: ${safety.phase} (generation ${safety.generation})`];
  const holds = orderedHolds(safety.holds);
  if (holds.length === 0) {
    if (safety.phase === 'settling')
      lines.push(
        'Waiting for local changes to finish; all uploads for this folder wait until they stop.',
      );
    return lines.join('\n');
  }
  const needsUpdate = folderSyncNeedsAppUpdate(holds);
  lines.push(
    holds.length === 1
      ? 'Paused because:'
      : !folderSyncOutcomeWaitsForAppUpdate(holds)
        ? `Paused for ${holds.length} reasons; each needs its own fix:`
        : hasHoldBesideAppUpdate(holds)
          ? `Paused for ${holds.length} reasons; sync stays paused until every one is resolved:`
          : `Paused for ${holds.length} reasons:`,
  );
  for (const hold of holds) {
    const action = holdAction(hold);
    lines.push(`  - ${hold.kind}: ${holdExplanation(hold, needsUpdate)}`);
    const guide = cloudFolderHoldGuide(hold);
    if (guide !== undefined) lines.push(`    ${guide.label}: ${guide.url}`);
    for (const [index, cause] of cloudFolderHoldCauses(hold).entries()) {
      const one = { kind: hold.kind, ...cause };
      lines.push(
        `    Paused since ${new Date(cause.since).toISOString()}${index === 0 ? '' : `: ${causeExplanation(hold, one, needsUpdate)}`}`,
      );
      for (const line of holdDetails(one, needsUpdate)) lines.push(`    ${line}`);
    }
    if (action === 'review')
      lines.push(`    Run: ${folderSyncCommandLine()} review ${brainFlag(brainUrl)}`);
    else if (action !== null)
      lines.push(
        `    Run: ${folderSyncCommandLine()} ${action} ${brainFlag(brainUrl)} --generation ${safety.generation}`,
      );
  }
  return lines.join('\n');
}

const recheckSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.enum(CLOUD_FOLDER_UPLOAD_RECHECK_RESULTS) }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(CLOUD_FOLDER_COMMAND_FAILURE_REASONS),
    message: z.string(),
  }),
]);

const STUCK_LINES = 20;

function stuckRetry(file: FolderSyncStuckFile): CloudFolderStuckStanding {
  const standing = cloudFolderStuckStanding(file);
  return standing === 'needs-you' && file.rechecksAutomatically === true ? 'retrying' : standing;
}

function rechecks(file: FolderSyncStuckFile): boolean {
  return (
    stuckRetry(file) === 'stopped' &&
    file.recovery?.localCopy === 'present' &&
    file.recovery?.unsentLocalChange !== 'deletion'
  );
}

function isSyncedFolderPath(path: string): boolean {
  return (
    path !== '' &&
    !path.includes('\0') &&
    (process.platform !== 'win32' || (!path.includes('\\') && !/^[A-Za-z]:/.test(path))) &&
    !posix.isAbsolute(path) &&
    posix.normalize(path) === path &&
    path !== '..' &&
    !path.startsWith('../')
  );
}

const STUCK_RETRY_TEXT = {
  stopped: 'automatic retries stopped',
  'needs-you': 'needs you to resolve it',
  'stays-local': 'stays on this computer',
  retrying: 'retries automatically',
} as const satisfies Record<CloudFolderStuckStanding, string>;

const CARRIED_HOLD_DETAIL = 'On hold since this brain moved to the cloud';

function stuckDetail(file: FolderSyncStuckFile): string | null {
  return file.reason !== null && isCarriedHold({ reason: file.reason, detail: file.detail })
    ? CARRIED_HOLD_DETAIL
    : file.detail;
}

function syncStateJson(state: FolderSyncState | undefined) {
  if (state === undefined) return null;
  if (!state.readable) return { readable: false };
  return {
    readable: true,
    phase: state.phase,
    pending: state.pending,
    stuck: state.stuck.map((file) => {
      const retry = stuckRetry(file);
      return {
        path: file.relPath,
        reason: file.reason,
        detail: stuckDetail(file),
        retry,
        ...(rechecks(file) && { action: 'recheck' }),
      };
    }),
    unreadableStuck: state.unreadableStuck,
  };
}

function syncStateText(state: FolderSyncState | undefined, brainUrl: string): string[] {
  if (state === undefined) return [];
  if (!state.readable)
    return [
      `Sync: unknown; the background process reported a sync state this CLI cannot read. Update ${brainCliProduct().productName}.`,
    ];
  const lines = [
    state.pending === 0
      ? `Sync: ${state.phase}`
      : `Sync: ${state.phase}, ${state.pending} ${state.pending === 1 ? 'file waits' : 'files wait'} to sync`,
  ];
  const stuck = state.stuck.length + state.unreadableStuck;
  if (stuck === 0) return lines;
  lines.push(stuck === 1 ? '1 file is not syncing:' : `${stuck} files are not syncing:`);
  for (const file of state.stuck.slice(0, STUCK_LINES)) {
    const detail = stuckDetail(file);
    lines.push(
      `  - ${cloudFolderDiagnostic(file.relPath)}${detail === null ? '' : `: ${cloudFolderDiagnostic(detail)}`} (${STUCK_RETRY_TEXT[stuckRetry(file)]})`,
    );
  }
  if (state.stuck.length > STUCK_LINES)
    lines.push(`  and ${state.stuck.length - STUCK_LINES} more; use --json for all of them`);
  if (state.unreadableStuck > 0)
    lines.push(
      `  and ${state.unreadableStuck} more that this CLI cannot read. Update ${brainCliProduct().productName}.`,
    );
  if (state.stuck.some(rechecks))
    lines.push(
      `To check one stopped upload, run \`${folderSyncCommandLine()} recheck <path> ${brainFlag(brainUrl)}\` with the path shown above.`,
    );
  if (state.stuck.some((file) => stuckRetry(file) === 'needs-you'))
    lines.push(
      `Resolve files marked "needs you" in the folder sync settings of the ${brainCliProduct().productName} app.`,
    );
  if (state.stuck.some((file) => stuckRetry(file) === 'stopped' && !rechecks(file)))
    lines.push(
      `Other stopped files are resolved in the folder sync settings of the ${brainCliProduct().productName} app.`,
    );
  return lines;
}

function recordsGuidance(binding: FolderSyncBinding): FolderSyncRecordsGuidance | null {
  const { projectUrl: brainUrl, folder, syncState } = binding;
  if (syncState?.readable !== true || syncState.recordsProblem === undefined) return null;
  const cliCommand = brainCliProduct().cliCommandName;
  return folderSyncRecordsGuidance(syncState.recordsProblem, { brainUrl, folder, cliCommand });
}

function retiredJson(record: Retired) {
  return {
    folder: record.folder,
    cause: record.cause,
    retiredAt: record.retiredAt,
    sync: record.sync,
    recovery: record.recovery,
    resultsPending: record.recovery !== 'settled',
  };
}

function retiredText(records: readonly Retired[]): string[] {
  return records.map(
    (record) =>
      `Folder sync off for ${record.folder} (${record.cause}, ${new Date(record.retiredAt).toISOString()})${record.recovery === 'settled' ? '' : '; previous operation results pending'}.`,
  );
}

function refusalExit(reason: string): number {
  switch (reason) {
    case 'stale':
    case 'busy':
    case 'stopping':
    case 'coverage-changed':
      return EXIT.retry;
    case 'invalid-request':
      return EXIT.usage;
    case 'unreadable-answer':
      return EXIT.service;
    default:
      return EXIT.refused;
  }
}

function requiredAction(reason: string, brainUrl: string, safety: Safety | null): string {
  const generation = safety === null ? '' : ` --generation ${safety.generation}`;
  switch (reason) {
    case 'stale':
    case 'wrong-binding':
      return `Check \`${folderSyncCommandLine()} status ${brainFlag(brainUrl)}\`, then retry with the current generation${generation}.`;
    case 'coverage-changed':
      return `Run \`${folderSyncCommandLine()} branches ${brainFlag(brainUrl)}\` to see the repositories now in the folder, then switch again.`;
    case 'identity-changed':
    case 'identity-unknown':
      return `If the folder there now should replace the synced one, run \`${folderSyncCommandLine()} replace-root --confirm ${brainFlag(brainUrl)}${generation}\`.`;
    case 'busy':
    case 'stopping':
      return 'Try again in a moment.';
    default:
      return `Check \`${folderSyncCommandLine()} status ${brainFlag(brainUrl)}\`.`;
  }
}

interface CommonOptions extends OutputFormatOptions {
  readonly project?: string;
  readonly generation?: string;
}

export function cloudFolderSyncCommand(deps: FolderSyncDeps): Command {
  return cloudFolderSyncCommands(deps).folderSync;
}

function lockedText(folderSync: FolderSync): string {
  const locked = [
    ...new Set(
      folderSync.repositories.flatMap(({ lockedBranch }) =>
        lockedBranch === null ? [] : [lockedBranch],
      ),
    ),
  ];
  return locked.length === 0 ? 'the branch it was set up on' : locked.join(', ');
}

export function cloudFolderSyncCommands(deps: FolderSyncDeps): {
  readonly folderSync: Command;
} {
  const command = new Command(FOLDER_SYNC_COMMAND);
  const commandCwd = () => {
    const { cwd } = command.optsWithGlobals<{ cwd?: string }>();
    return cwd === undefined ? deps.cwd : resolve(deps.cwd, cwd);
  };
  const fail = (
    json: boolean,
    code: string,
    message: string,
    exit: number,
    detail: Record<string, unknown> = {},
  ): never => {
    if (json) deps.out(`${JSON.stringify({ error: { code, message }, ...detail }, null, 2)}\n`);
    else deps.err(`${message}\n`);
    throw exitWith(exit, message);
  };
  const print = (json: boolean, value: unknown, text: string) => {
    deps.out(json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
  };
  const brainOption = () =>
    new Option(
      '--brain <brain>',
      'Select a synced folder by brain URL or ID, or look up scope/name while signed in to Cloud. Defaults to the synced folder at --cwd or the current directory, or the only synced folder; app brain pins are not used.',
    );
  const generationOption = () =>
    new Option(
      '--generation <generation>',
      'The generation shown by `folder-sync status`; the command is refused if folder sync changed since.',
    );

  const unavailable = (json: boolean, value: FolderSyncUnavailable): never =>
    fail(
      json,
      value.unavailable === 'not-running' ? 'host-not-running' : `host-${value.unavailable}`,
      value.message,
      EXIT.service,
    );

  const control = async () => deps.control();

  const syncRunning = async (json: boolean, host: FolderSyncControl): Promise<boolean> => {
    let answer: Awaited<ReturnType<FolderSyncControl['running']>>;
    try {
      answer = await host.running();
    } catch (error) {
      return hostRefused(json, error);
    }
    return typeof answer === 'boolean' ? answer : unavailable(json, answer);
  };

  const notRunning = async (json: boolean): Promise<never> =>
    fail(
      json,
      'folder-sync-not-running',
      (await deps.appOwnsSync?.()) === true
        ? FOLDER_SYNC_NOT_RUNNING_APP_ACCOUNT
        : FOLDER_SYNC_NOT_RUNNING,
      EXIT.service,
    );

  const runningControl = async (json: boolean): Promise<FolderSyncControl> => {
    const host = await control();
    return (await syncRunning(json, host)) ? host : await notRunning(json);
  };

  const refusalCode = (error: unknown): string =>
    typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';

  const hostRefused = (json: boolean, error: unknown): never => {
    const code = refusalCode(error);
    if (code === 'unsupported')
      return fail(
        json,
        'folder-sync-unavailable',
        `The background process does not run folder sync right now. Open the ${brainCliProduct().productName} app and sign in, then try again. ${AGENT_ASKS_USER}`,
        EXIT.service,
      );
    if (code === 'bad-request')
      return fail(
        json,
        'host-refused-request',
        `The background process refused this request as malformed. Update ${brainCliProduct().productName} so this CLI and the background process match.`,
        EXIT.usage,
      );
    return fail(
      json,
      'host-failed',
      `The background process could not answer: ${error instanceof Error ? error.message : String(error)}`,
      EXIT.service,
    );
  };

  const callValue = async (
    json: boolean,
    host: FolderSyncControl,
    method: string,
    args: readonly unknown[],
    options?: { readonly timeoutMs?: number },
  ): Promise<unknown> => {
    let answer: Awaited<ReturnType<FolderSyncControl['call']>>;
    try {
      answer =
        options === undefined
          ? await host.call(method, args)
          : await host.call(method, args, options);
    } catch (error) {
      if (
        refusalCode(error) === 'busy' &&
        !SAVED_STATE_FOLDER_METHODS.has(method) &&
        (await host.running().then(
          (running) => running === false,
          () => false,
        ))
      )
        return await notRunning(json);
      return hostRefused(json, error);
    }
    if ('unavailable' in answer) return unavailable(json, answer);
    return answer.value;
  };

  const parsed = <T>(json: boolean, schema: z.ZodType<T>, value: unknown, what: string): T => {
    const result = schema.safeParse(value);
    if (result.success) return result.data;
    return fail(
      json,
      'host-unreadable',
      `The background process answered ${what} in a form this CLI cannot read. Update ${brainCliProduct().productName}. ${AGENT_ASKS_USER}`,
      EXIT.service,
    );
  };

  const listFolders = async (json: boolean, host: FolderSyncControl) => {
    let answer: Awaited<ReturnType<FolderSyncControl['folders']>>;
    try {
      answer = await host.folders();
    } catch (error) {
      return hostRefused(json, error);
    }
    if ('unavailable' in answer) return unavailable(json, answer);
    return answer;
  };

  const resolveBrain = async (
    json: boolean,
    host: FolderSyncControl,
    selector: string | undefined,
  ): Promise<{ readonly projectUrl: string; readonly binding: FolderSyncBinding | null }> => {
    const listed = await listFolders(json, host);
    const sameBrain = (binding: FolderSyncBinding, address: string) =>
      currentCloudBrainUrl(binding.projectUrl) === currentCloudBrainUrl(address);
    const matches = (binding: FolderSyncBinding, wanted: string) =>
      sameBrain(binding, wanted) || binding.projectUrl.split('/').filter(Boolean).at(-1) === wanted;
    if (selector !== undefined) {
      const binding = listed.find((entry) => matches(entry, selector)) ?? null;
      if (binding !== null) return { projectUrl: binding.projectUrl, binding };
      if (/^https?:\/\//.test(selector)) return { projectUrl: selector, binding: null };
      const lookup = await deps.lookupName(selector);
      switch (lookup.kind) {
        case 'failed':
          return fail(
            json,
            lookup.code,
            `Could not confirm ${selector} with Cloud. ${asSentence(lookup.message)} A brain URL selects the brain without asking Cloud.`,
            lookup.exit,
          );
        case 'missing':
          return fail(
            json,
            'brain-not-found',
            `${selector} is not the ID or \`scope/name\` of a Cloud brain you can open. ${firstSync()}`,
            EXIT.usage,
          );
        case 'found': {
          const current = await listFolders(json, host);
          const bound = current.find((entry) => sameBrain(entry, lookup.projectUrl)) ?? null;
          return { projectUrl: bound?.projectUrl ?? lookup.projectUrl, binding: bound };
        }
        default:
          return lookup satisfies never;
      }
    }
    const here = deps.bindingAt(commandCwd());
    if (here !== null) {
      if (!bindingOnServer(here, selectedCloudServer(deps.env)))
        return fail(
          json,
          'brain-required',
          'Choose a brain on the selected server with --brain.',
          EXIT.usage,
        );
      const binding = listed.find((entry) => sameBrain(entry, here)) ?? null;
      return { projectUrl: binding?.projectUrl ?? here, binding };
    }
    const only = listed.length === 1 ? listed[0] : undefined;
    if (only !== undefined) return { projectUrl: only.projectUrl, binding: only };
    return fail(
      json,
      'brain-required',
      listed.length === 0
        ? 'No folder syncs with a cloud brain on this computer.'
        : `Several folders sync with cloud brains; choose one with --brain: ${listed.map((entry) => entry.projectUrl).join(', ')}`,
      EXIT.usage,
    );
  };

  const readSafety = async (
    json: boolean,
    host: FolderSyncControl,
    brainUrl: string,
  ): Promise<Safety> => {
    const result = parsed(
      json,
      safetyResultSchema,
      await callValue(json, host, 'safetyStatus', [brainUrl]),
      'the folder sync status',
    );
    if (result.ok) return result.status;
    return fail(json, result.reason, result.message, refusalExit(result.reason), {
      status: result.status === null ? null : safetyJson(result.status),
    });
  };

  const readRetired = async (json: boolean, host: FolderSyncControl, brainUrl: string) =>
    parsed(
      json,
      retiredSchema,
      (await callValue(json, host, 'retiredFolders', [brainUrl])) ?? [],
      'the turned-off folders',
    );

  const expectGeneration = (
    json: boolean,
    raw: string | undefined,
    safety: Safety,
    brainUrl: string,
  ): number => {
    if (raw === undefined) return safety.generation;
    const generation = Number(raw);
    if (!Number.isSafeInteger(generation) || generation < 0)
      return fail(
        json,
        'invalid-generation',
        `--generation must be a whole number, not ${raw}.`,
        EXIT.usage,
      );
    if (generation !== safety.generation)
      return fail(
        json,
        'stale',
        `Folder sync changed since generation ${generation}; it is at generation ${safety.generation} now. ${requiredAction('stale', brainUrl, safety)}`,
        EXIT.retry,
        { status: safetyJson(safety), action: 'status' },
      );
    return generation;
  };

  const requireBinding = (
    json: boolean,
    target: { readonly projectUrl: string; readonly binding: FolderSyncBinding | null },
  ): FolderSyncBinding => {
    if (target.binding !== null) return target.binding;
    return fail(
      json,
      'not-bound',
      `Folder sync is off for ${target.projectUrl}. ${linkFolderStep(target.projectUrl)}`,
      EXIT.refused,
    );
  };

  const refused = (
    json: boolean,
    result: z.infer<typeof refusalSchema> & { readonly problems?: readonly unknown[] },
    brainUrl: string,
  ): never => {
    const action = requiredAction(result.reason, brainUrl, result.status);
    return fail(json, result.reason, `${result.message}. ${action}`, refusalExit(result.reason), {
      status: result.status === null ? null : safetyJson(result.status),
      action,
      ...(result.problems === undefined ? {} : { problems: result.problems }),
    });
  };

  const kit: FolderSyncCommandKit = {
    command: folderSyncCommandLine(),
    get cwd() {
      return commandCwd();
    },
    exits: { usage: EXIT.usage, refused: EXIT.refused, service: EXIT.service, retry: EXIT.retry },
    safetySchema,
    fail,
    print,
    projectOption: brainOption,
    generationOption,
    runningControl,
    callValue,
    parsed,
    resolveProject: resolveBrain,
    readSafety,
    expectGeneration,
    requireBinding,
    safetyJson,
    safetyText,
  };

  const status = new Command('status')
    .description(
      'Show folder sync phase, the files that are not syncing, every reason it is paused, and the action that resolves each one.',
    )
    .addOption(brainOption())
    .action(async (options: CommonOptions) => {
      const json = outputFormat(options) === 'json';
      const host = await control();
      const target = await resolveBrain(json, host, options.project);
      const retired = await readRetired(json, host, target.projectUrl);
      if (target.binding === null) {
        print(
          json,
          {
            brainUrl: target.projectUrl,
            folder: null,
            sync: 'off',
            syncState: null,
            safety: null,
            review: null,
            retired: retired.map(retiredJson),
            next: linkFolderStep(target.projectUrl),
          },
          [
            `Folder sync is off for ${target.projectUrl}.`,
            ...retiredText(retired),
            linkFolderStep(target.projectUrl),
          ].join('\n'),
        );
        return;
      }
      if (!(await syncRunning(json, host))) {
        print(
          json,
          {
            brainUrl: target.projectUrl,
            folder: target.binding.folder,
            sync: 'on',
            running: false,
            syncState: null,
            safety: null,
            review: null,
            retired: retired.map(retiredJson),
          },
          [
            `Folder sync for ${target.projectUrl}`,
            `Folder: ${target.binding.folder}`,
            NO_FOLDER_KEPT_IN_STEP,
            ...retiredText(retired),
          ].join('\n'),
        );
        return;
      }
      const problem = recordsGuidance(target.binding);
      if (problem !== null) {
        print(
          json,
          {
            brainUrl: target.projectUrl,
            folder: target.binding.folder,
            sync: 'on',
            running: true,
            syncState: syncStateJson(target.binding.syncState),
            problem,
            safety: null,
            review: null,
            retired: retired.map(retiredJson),
          },
          [
            `Folder sync for ${target.projectUrl}`,
            ...folderSyncRecordsText(problem),
            ...retiredText(retired),
          ].join('\n'),
        );
        return;
      }
      const safety = await readSafety(json, host, target.projectUrl);
      const review = await reviewForStatus(kit, json, host, target.projectUrl, safety);
      print(
        json,
        {
          brainUrl: target.projectUrl,
          folder: target.binding.folder,
          sync: 'on',
          running: true,
          syncState: syncStateJson(target.binding.syncState),
          safety: safetyJson(safety),
          review,
          retired: retired.map(retiredJson),
        },
        [
          `Folder sync for ${target.projectUrl}`,
          `Folder: ${target.binding.folder}`,
          ...syncStateText(target.binding.syncState, target.projectUrl),
          safetyText(safety, target.projectUrl),
          ...(review === null
            ? []
            : [
                `Review ${review.reviewId} waits with ${review.counts.byClass.additions} additions, ${review.counts.byClass.edits - review.counts.relatedEdits} edits, ${review.counts.byClass.renames} renames and ${review.counts.byClass.deletions} deletions.`,
              ]),
          ...retiredText(retired),
        ].join('\n'),
      );
    });

  const recheck = new Command('recheck')
    .description(
      'Check one stopped upload against Cloud. Resume only when safe, or explain when to wait or compare copies.',
    )
    .argument(
      '<path>',
      'The exact path relative to the synced folder, as shown by folder-sync status.',
    )
    .addOption(brainOption())
    .action(async (path: string, options: CommonOptions) => {
      const json = outputFormat(options) === 'json';
      if (!isSyncedFolderPath(path))
        return fail(
          json,
          'invalid-path',
          'Pass the path relative to the synced folder as folder-sync status shows it, with no leading / or .. segments.',
          EXIT.usage,
          { path },
        );
      const host = await runningControl(json);
      const target = await resolveBrain(json, host, options.project);
      const { projectUrl: brainUrl } = requireBinding(json, target);
      const reply = parsed(
        json,
        recheckSchema,
        await callValue(json, host, 'recheckUpload', [brainUrl, path]),
        'the upload recheck',
      );
      const checkStatus = `Run \`${folderSyncCommandLine()} status ${brainFlag(brainUrl)}\` to check the current state.`;
      const wait = 'Wait until folder sync is ready, then recheck this path.';
      if (!reply.ok) {
        const retry = reply.reason === 'busy' || reply.reason === 'offline';
        return fail(
          json,
          reply.reason,
          `${reply.message} ${retry ? wait : checkStatus}`,
          retry ? EXIT.retry : refusalExit(reply.reason),
          {
            brainUrl,
            path,
            action: retry ? 'wait' : 'status',
          },
        );
      }
      const { result } = reply;
      const guidance = {
        synced: { action: 'none', message: 'Synced. No further action needed.' },
        wait: { action: 'wait', message: wait },
        compare: {
          action: 'compare',
          message:
            'A retry could duplicate the page or overwrite changes. Compare the local file with the brain in Cloud, where the page may now be at another path or missing, before changing either copy.',
        },
        'not-stopped': {
          action: 'status',
          message: `No stopped upload at this path. ${checkStatus}`,
        },
      }[result];
      print(
        json,
        { brainUrl, path, result, ...guidance },
        `${cloudFolderDiagnostic(path)}: ${guidance.message}`,
      );
    });

  const rootCommand = (name: 'reconnect' | 'replace-root', method: string, description: string) => {
    const command = new Command(name)
      .description(description)
      .addOption(brainOption())
      .addOption(generationOption());
    if (name === 'replace-root')
      command.option(
        '--confirm',
        'Confirm that the folder now at this location replaces the synced folder. It approves no deletions.',
      );
    return command.action(async (options: CommonOptions & { readonly confirm?: boolean }) => {
      const json = outputFormat(options) === 'json';
      if (name === 'replace-root' && options.confirm !== true)
        return fail(
          json,
          'confirm-required',
          `Replacing the synced folder records the folder now at its location as the one to sync. It is a replacement, not a reconnection, and it approves no deletions: files it lacks are restored from the cloud, and large changes wait for review. Run again with --confirm to replace it. ${AGENT_ASKS_USER}`,
          EXIT.usage,
        );
      const host = await runningControl(json);
      const target = await resolveBrain(json, host, options.project);
      requireBinding(json, target);
      const safety = await readSafety(json, host, target.projectUrl);
      const generation = expectGeneration(json, options.generation, safety, target.projectUrl);
      if (safety.bindingId === null)
        return fail(json, 'not-bound', 'This folder has no folder sync binding yet.', EXIT.refused);
      const result = parsed(
        json,
        safetyResultSchema,
        await callValue(json, host, method, [
          target.projectUrl,
          { bindingId: safety.bindingId, generation },
        ]),
        `the ${name} answer`,
      );
      if (!result.ok) return refused(json, result, target.projectUrl);
      print(
        json,
        { brainUrl: target.projectUrl, safety: safetyJson(result.status) },
        `${name === 'reconnect' ? 'Reconnected the folder.' : 'Recorded the replacement folder; files it lacks are restored from the cloud, and large changes wait for review.'} Other reasons sync is paused stay until they are resolved.\n${safetyText(result.status, target.projectUrl)}`,
      );
    });
  };

  const branches = new Command('branches')
    .description(FOLDER_SYNC_BRANCHES_DESCRIPTION)
    .addOption(brainOption())
    .action(async (options: CommonOptions) => {
      const json = outputFormat(options) === 'json';
      const host = await runningControl(json);
      const target = await resolveBrain(json, host, options.project);
      requireBinding(json, target);
      const read = parsed(
        json,
        coverageResultSchema,
        await callValue(json, host, 'gitCoverage', [target.projectUrl]),
        'the Git repositories',
      );
      if (!read.ok) return refused(json, read, target.projectUrl);
      print(
        json,
        {
          brainUrl: target.projectUrl,
          safety: safetyJson(read.status),
          coverage: read.coverage,
        },
        coverageText(read.coverage, read.status, target.projectUrl),
      );
    });

  const off = new Command('off')
    .description(
      'Turn folder sync off for a brain. The folder keeps its files and earlier results stay visible.',
    )
    .addOption(brainOption())
    .addOption(generationOption())
    .action(async (options: CommonOptions) => {
      const json = outputFormat(options) === 'json';
      const host = await control();
      const target = await resolveBrain(json, host, options.project);
      requireBinding(json, target);
      if (options.generation !== undefined) {
        if (!(await syncRunning(json, host))) return await notRunning(json);
        const safety = await readSafety(json, host, target.projectUrl);
        expectGeneration(json, options.generation, safety, target.projectUrl);
      }
      const linkedFolders = async () =>
        (await listFolders(json, host)).filter((at) => at.projectUrl === target.projectUrl);
      const before = await linkedFolders();
      await callValue(json, host, 'unbind', [target.projectUrl]);
      const after = await linkedFolders();
      const stillLinked = after[0];
      if (stillLinked !== undefined && after.length >= before.length)
        return fail(
          json,
          'already-bound',
          `${stillLinked.folder} is still linked to ${target.projectUrl}.`,
          EXIT.refused,
        );
      const retired = await readRetired(json, host, target.projectUrl);
      print(
        json,
        { brainUrl: target.projectUrl, sync: 'off', retired: retired.map(retiredJson) },
        ['Folder sync is off. The folder keeps its files.', ...retiredText(retired)].join('\n'),
      );
    });

  const on = new Command('on')
    .description(
      'Turn folder sync back on for a folder that was re-added after it was turned off. It checks the folder again first.',
    )
    .addOption(brainOption())
    .addOption(generationOption())
    .action(async (options: CommonOptions) => {
      const json = outputFormat(options) === 'json';
      const host = await runningControl(json);
      const target = await resolveBrain(json, host, options.project);
      requireBinding(json, target);
      const safety = await readSafety(json, host, target.projectUrl);
      const generation = expectGeneration(json, options.generation, safety, target.projectUrl);
      if (safety.bindingId === null)
        return fail(json, 'not-bound', 'This folder has no folder sync binding yet.', EXIT.refused);
      const result = parsed(
        json,
        safetyResultSchema,
        await callValue(json, host, 'reenableFolder', [
          target.projectUrl,
          { bindingId: safety.bindingId, generation },
        ]),
        'the turn-on answer',
      );
      if (!result.ok) return refused(json, result, target.projectUrl);
      print(
        json,
        { brainUrl: target.projectUrl, safety: safetyJson(result.status) },
        `Folder sync is back on. Other reasons sync is paused stay until they are resolved.\n${safetyText(result.status, target.projectUrl)}`,
      );
    });

  const branch = folderSyncBranchCommandBase()
    .addOption(brainOption())
    .addOption(generationOption())
    .action(
      async (name: string | undefined, options: CommonOptions & { readonly yes?: boolean }) => {
        const json = outputFormat(options) === 'json';
        const host = await runningControl(json);
        const target = await resolveBrain(json, host, options.project);
        requireBinding(json, target);
        const read = parsed(
          json,
          coverageResultSchema,
          await callValue(json, host, 'gitCoverage', [target.projectUrl]),
          'the Git repositories',
        );
        if (!read.ok) return refused(json, read, target.projectUrl);
        const folderSync = cloudFolderSyncOf(read.coverage);
        const holds = read.status.holds.filter((hold) => !isFolderSyncConnectingHold(hold));
        const lockUnreadable = holds.some(isCloudFolderLockUnreadable);
        if (folderSync.kind === 'syncing' && !lockUnreadable) {
          if (holds.length > 0)
            return fail(
              json,
              'cannot-switch',
              `Folder sync is paused, but not for a branch change, so there is no branch to switch to. ${orderedHolds(
                holds,
              )
                .map((hold) => holdExplanation(hold, folderSyncNeedsAppUpdate(read.status.holds)))
                .join(
                  ' ',
                )} Run \`${folderSyncCommandLine()} status ${brainFlag(target.projectUrl)}\` for the way out.`,
              EXIT.refused,
              { status: safetyJson(read.status) },
            );
          print(
            json,
            { brainUrl: target.projectUrl, safety: safetyJson(read.status), switched: false },
            `Folder sync is not paused; this brain syncs from ${lockedText(folderSync)}.`,
          );
          return;
        }
        const action =
          folderSync.kind === 'paused'
            ? folderSync.action
            : folderSyncAction([], folderSync.repositories.length);
        if (name !== undefined) {
          const checkedOut = folderSync.repositories.map((entry) => entry.checkedOutBranch);
          if (checkedOut.length === 0 || checkedOut.some((entry) => entry !== name))
            return fail(json, 'not-checked-out', notCheckedOutText(name, checkedOut), EXIT.refused);
        }
        if (action === null)
          return fail(
            json,
            'cannot-switch',
            `Folder sync is paused and cannot switch yet. ${read.status.holds
              .filter(
                (hold) =>
                  hold.kind === 'branch-mismatch' ||
                  hold.kind === 'git-unverified' ||
                  hold.kind === 'submodule-unsupported',
              )
              .map((hold) => holdExplanation(hold, folderSyncNeedsAppUpdate(read.status.holds)))
              .join(' ')}`.trim(),
            EXIT.refused,
            { status: safetyJson(read.status) },
          );
        const generation = expectGeneration(
          json,
          options.generation,
          read.status,
          target.projectUrl,
        );
        if (options.yes !== true) {
          if (json)
            return fail(
              json,
              'confirmation-required',
              `Pass --yes to switch without the prompt. ${switchConfirmText(folderSync, action)}`,
              EXIT.usage,
            );
          deps.out(`${switchConfirmText(folderSync, action)}\n`);
          if (!(await (deps.confirm ?? confirmDestructive)('Continue? [y/N] '))) {
            deps.out('Cancelled.\n');
            return;
          }
        }
        if (read.status.bindingId === null)
          return fail(
            json,
            'not-bound',
            'This folder has no folder sync binding yet.',
            EXIT.refused,
          );
        const selections = read.coverage.repositories.flatMap((repository) =>
          repository.head.kind === 'branch'
            ? [{ coverageRoot: repository.coverageRoot, branchRef: repository.head.ref }]
            : [],
        );
        const result = parsed(
          json,
          confirmResultSchema,
          await callValue(json, host, 'confirmGitCoverage', [
            target.projectUrl,
            {
              bindingId: read.status.bindingId,
              generation,
              coverageRevision: read.coverage.coverageRevision,
              selections,
            },
          ]),
          'the switch',
        );
        if (!result.ok) return refused(json, result, target.projectUrl);
        print(
          json,
          {
            brainUrl: target.projectUrl,
            switched: true,
            policyRevision: result.policyRevision,
            safety: safetyJson(result.status),
          },
          [
            folderSync.repositories.length === 0
              ? 'Folder sync resumed.'
              : `This brain now syncs from ${checkedOutBranches(folderSync).join(', ')}.`,
            ...(result.status.holds.length > 0
              ? [safetyText(result.status, target.projectUrl)]
              : []),
          ].join('\n'),
        );
      },
    );

  const [reviewCommand, conflictsCommand] = folderReviewCommands(kit);
  command
    .description(
      `Inspect and act on folder sync safety: every pause, Reconnect, Git branches, bulk change review, staged conflict choices, off and on. ${firstSync()}`,
    )
    .addCommand(status)
    .addCommand(recheck)
    .addCommand(
      rootCommand(
        'reconnect',
        'reconnectRoot',
        'Reconnect a synced folder that went missing and is back. It approves no deletions and clears no other pause.',
      ),
    )
    .addCommand(
      rootCommand(
        'replace-root',
        'confirmRootReplacement',
        'Confirm the folder now at the synced location as a replacement. It approves no deletions; files it lacks are restored from the cloud.',
      ),
    )
    .addCommand(branches)
    .addCommand(branch)
    .addCommand(reviewCommand)
    .addCommand(conflictsCommand)
    .addCommand(off)
    .addCommand(on)
    .hook('preAction', (_group, action) => {
      const options = action.optsWithGlobals<CommonOptions>();
      const brain = inheritedBrainOptionValue(action);
      if (brain !== undefined) action.setOptionValue('project', brain);
      if (outputFormat(options) === 'json') action.setOptionValue('json', true);
    });
  const addOutputOptions = (target: Command): void => {
    addOutputFormatOptions(target, 'Print the complete structured result.');
    for (const child of target.commands) addOutputOptions(child);
  };
  addOutputOptions(command);
  return { folderSync: command };
}

function coverageText(coverage: Coverage, safety: Safety, brainUrl: string): string {
  const lines = [
    `Coverage revision: ${coverage.coverageRevision} (generation ${safety.generation})`,
  ];
  if (coverage.repositories.length === 0) lines.push('No Git repositories in this folder.');
  for (const repository of coverage.repositories) {
    const head =
      repository.head.kind === 'branch'
        ? (branchLabel(repository.head.ref) ?? repository.head.ref)
        : repository.head.kind === 'detached'
          ? 'detached HEAD'
          : 'unreadable';
    const locked = branchLabel(repository.chosenRef);
    lines.push(
      `  ${repoLabel(repository.coverageRoot)} (${repository.worktreeRoot}): on ${head}; syncs from ${locked ?? 'no branch yet'}`,
    );
  }
  for (const row of coverage.associations) {
    if (row.state === 'eligible') continue;
    const expected = branchLabel(row.expectedRef);
    const actual = branchLabel(row.actualRef);
    lines.push(
      `  ${repoLabel(row.coverageRoot)}: ${row.state}${expected === null ? '' : `, syncs from ${expected}`}${actual === null ? '' : `, on ${actual}`}${row.cause === null ? '' : ` (${row.cause})`}`,
    );
  }
  for (const blocker of coverage.blockers) lines.push(`  blocked: ${JSON.stringify(blocker)}`);
  if (
    coverage.repositories.length > 0 &&
    coverage.confirmable &&
    coverage.eligibility !== 'eligible'
  ) {
    lines.push(
      `Switch the brain to the checked-out branches with: ${brainCliProduct().cliCommandName} ${FOLDER_SYNC_BRANCH_COMMAND} --brain ${brainUrl} --generation ${safety.generation}`,
    );
  }
  return lines.join('\n');
}
