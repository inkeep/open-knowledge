import {
  type CloudFolderBranchProblem,
  type CloudFolderGitAssociationEligibility,
  type CloudFolderGitBlocker,
  type CloudFolderGitEligibilityState,
  type CloudFolderGitHead,
  type CloudFolderGitRefusalReason,
  type CloudFolderRecoveryCause,
  type CloudFolderSafety,
  type CloudFolderSafetyHold,
  type CloudFolderSafetyRefusalReason,
  type CloudFolderState,
  cloudFolderDiagnostic,
  cloudFolderGitPause,
  cloudFolderGitUnverifiedRows,
  cloudFolderHoldCauseLabel,
  cloudFolderHoldCauses,
  cloudFolderHoldGuide,
  cloudFolderLeadHoldCause,
  cloudFolderRecoveryCause,
  cloudFolderRepairCategory,
  folderSyncNeedsEditAccess,
  folderSyncOutcomeNeedsEditAccess,
  isFolderSyncConnectingHold,
  isFolderSyncRegistrationPendingHold,
  isFolderSyncUnregisteredHold,
  orderCloudFolderHolds,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { i18n } from '@lingui/core';
import { plural, t } from '@lingui/core/macro';
import { folderNotFoundExplanation, folderStatusLabel } from './folder-link';

export type CloudFolderHoldAction = 'choose-branches' | 'resume-sync' | 'review-changes' | null;

const FOLDER_NOT_FOUND_HOLD_KINDS: ReadonlySet<string> = new Set(['root-missing', 'root-replaced']);

export interface CloudFolderHoldCopy {
  readonly title: string;
  readonly explanation: string;
  readonly action: CloudFolderHoldAction;
  readonly helpUrl?: string;
  readonly helpLabel?: string;
}

const BRANCH_REF_PREFIX = 'refs/heads/';

const GIT_ROW_STATES: ReadonlySet<string> = new Set<CloudFolderGitEligibilityState>([
  'eligible',
  'selection-required',
  'branch-mismatch',
  'detached',
  'established-ref-missing',
  'repository-unavailable',
  'unverified',
  'submodule-unsupported',
]);

export function branchName(ref: string | null): string | null {
  if (ref === null) return null;
  return ref.startsWith(BRANCH_REF_PREFIX) ? ref.slice(BRANCH_REF_PREFIX.length) : ref;
}

export function repositoryLabel(coverageRoot: string | null): string {
  if (coverageRoot === null) return t`This folder`;
  return coverageRoot === '' ? t`This folder` : coverageRoot;
}

export function headLabel(head: CloudFolderGitHead): string {
  switch (head.kind) {
    case 'branch':
      return branchName(head.ref) ?? head.ref;
    case 'detached':
      return t`No branch checked out (detached HEAD)`;
    case 'unreadable':
      return t`Unreadable`;
  }
}

export function safetyHolds(safety: CloudFolderSafety | null | undefined): CloudFolderSafetyHold[] {
  if (safety === null || safety === undefined) return [];
  return orderCloudFolderHolds(safety.holds);
}

export function safetyNoticeHolds(
  safety: CloudFolderSafety | null | undefined,
): CloudFolderSafetyHold[] {
  return safetyHolds(safety).filter(
    (hold) => !isFolderSyncConnectingHold(hold) && !FOLDER_NOT_FOUND_HOLD_KINDS.has(hold.kind),
  );
}

export function folderRemovalChanges(
  state: CloudFolderState,
): 'nothing-waiting' | 'may-have-changes' {
  const safety = state.safety;
  const counts = safety?.review?.counts;
  const settling = safety?.settling;
  const somethingWaiting =
    state.pending > 0 ||
    state.stuck.length > 0 ||
    (safety?.pendingOutcomeCount ?? 0) > 0 ||
    (counts?.affected ?? 0) > 0 ||
    (counts?.stagedChoices ?? 0) > 0 ||
    safety?.review?.zeroChange === false ||
    (settling?.hintCount ?? 0) > 0;
  const settled =
    state.phase === 'up-to-date' &&
    safety?.phase === 'ready' &&
    safety.holds.length === 0 &&
    !safety.rescanRequired &&
    (settling == null ||
      (settling.phase === 'settled' &&
        settling.pendingRelevance === 0 &&
        !settling.rescanRequired));
  return settled && !somethingWaiting ? 'nothing-waiting' : 'may-have-changes';
}

function detailText(hold: CloudFolderSafetyHold, key: string): string | null {
  const value = hold.detail[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

export type CloudFolderReviewCause =
  | { readonly kind: 'bulk-change' | 'staged-choices' | 'other' }
  | { readonly kind: 'link-held' | 'link-cloud-not-empty'; readonly path: string };

const REVIEW_CAUSE_OTHER: CloudFolderReviewCause = { kind: 'other' };

export function reviewHoldCause(hold: CloudFolderSafetyHold): CloudFolderReviewCause {
  const cause = detailText(hold, 'cause');
  if (cause === 'bulk-change' || cause === 'staged-choices') return { kind: cause };
  if (cause !== 'link-held' && cause !== 'link-cloud-not-empty') return REVIEW_CAUSE_OTHER;
  const path = detailText(hold, 'path');
  return path === null ? REVIEW_CAUSE_OTHER : { kind: cause, path };
}

export function safetyReviewCause(safety: CloudFolderSafety): CloudFolderReviewCause | null {
  const hold = safety.holds.find((current) => current.kind === 'bulk-review-required');
  if (hold !== undefined) return reviewHoldCause(hold);
  return safety.holds.some((current) => current.kind === 'batch-interrupted')
    ? REVIEW_CAUSE_OTHER
    : null;
}

function reviewHoldExplanation(cause: CloudFolderReviewCause): string {
  switch (cause.kind) {
    case 'bulk-change':
      return t`Many files in this folder were deleted or edited at once. Nothing syncs until you review them.`;
    case 'staged-choices':
      return t`Conflict choices you made while sync was paused need to be applied. Nothing syncs until you review them.`;
    case 'link-held': {
      const linkPath = cause.path;
      return t`${linkPath} became a link while it still held files that aren't synced. Nothing syncs until the changes are reviewed.`;
    }
    case 'link-cloud-not-empty': {
      const linkPath = cause.path;
      return t`The cloud folder ${linkPath} still has pages, so the link can't replace it. Move or delete those pages, or remove the link, then choose Apply changes.`;
    }
    case 'other':
      return t`Nothing syncs until these changes are reviewed.`;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nullableText(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function holdAssociations(
  hold: CloudFolderSafetyHold,
): readonly CloudFolderGitAssociationEligibility[] {
  const raw = detailText(hold, 'associations');
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return (parsed as readonly unknown[]).flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.state !== 'string' || !GIT_ROW_STATES.has(entry.state))
      return [];
    return [
      {
        coverageRoot: nullableText(entry.coverageRoot),
        state: entry.state as CloudFolderGitEligibilityState,
        expectedRef: nullableText(entry.expectedRef),
        actualRef: nullableText(entry.actualRef),
        cause: nullableText(entry.cause),
        path: nullableText(entry.path),
      },
    ];
  });
}

function unverifiedCauseCopy(cause: string | null, path: string | null): string {
  switch (cause) {
    case 'git-unavailable':
      return t`Git isn't available on this device, so the repositories can't be checked.`;
    case 'git-settling':
      return t`Git is changing in this folder. Sync waits for it to settle.`;
    case 'operation-in-progress':
      return path === null
        ? t`A Git operation is still in progress. Sync waits until it finishes.`
        : t`A Git operation is still in progress (${path} exists). Sync waits until it finishes.`;
    case 'watch-failed':
    case 'watch-limit':
      return t`Git changes in this folder can't be watched right now.`;
    case 'limit-exceeded':
      return t`This folder is too large to check for Git repositories.`;
    case 'unsafe-ownership':
      return t`Git refuses to read a repository here because of its file ownership.`;
    case 'metadata-unreadable':
    case 'metadata-malformed':
    case 'head-unreadable':
      return path === null
        ? t`Git data in this folder can't be read.`
        : t`Git data at ${path} can't be read.`;
    case 'directory-unreadable':
      return path === null ? t`Part of this folder can't be read.` : t`${path} can't be read.`;
    case 'changed-during-scan':
      return t`Files in this folder changed while Git was being checked.`;
    case 'aborted':
      return t`The Git check stopped before it finished.`;
    default:
      return t`The Git repositories in this folder couldn't be checked.`;
  }
}

type UnverifiedRow = ReturnType<typeof cloudFolderGitUnverifiedRows>[number];

function unverifiedRowCopy(row: UnverifiedRow, appUpdateRequired: boolean): string {
  const cause = `${repositoryLabel(row.coverageRoot)}: ${unverifiedCauseCopy(row.cause, row.path)}`;
  const remedy = unverifiedRemedyCopy(row.cause, appUpdateRequired);
  return remedy === null ? cause : `${cause} ${remedy}`;
}

function unverifiedRemedyCopy(cause: string | null, appUpdateRequired: boolean): string | null {
  switch (cause) {
    case 'git-unavailable':
      return t`Install Git or fix its installation. Sync stays paused until Git is usable.`;
    case 'limit-exceeded':
      return t`Git checks allow at most 25,000 folders and 256 repositories, with depth and time limits. Reduce the included folders or add exclusions to .gitignore.`;
    case 'unsafe-ownership':
      return t`Fix the repository's ownership or mark it safe in Git after checking that you trust it.`;
    case 'watch-limit':
      return t`Git monitoring allows at most 512 watched directories and 512 polled paths. Reduce the included repositories or add exclusions to .gitignore.`;
    case 'watch-failed':
      return t`Check file permissions and the system's file watcher limit, then restart the app.`;
    case 'directory-unreadable':
    case 'root-unavailable':
    case 'metadata-unreadable':
    case 'metadata-malformed':
    case 'head-unreadable':
    case 'git-error':
    case 'submodule-metadata-disagreement':
      return t`Check folder permissions and repair the repository's Git data. Sync stays paused until the check succeeds.`;
    case 'operation-in-progress':
    case 'git-settling':
    case 'changed-during-scan':
    case 'aborted':
      return appUpdateRequired ? null : t`Sync resumes on its own once the check succeeds.`;
    default:
      return t`Sync stays paused until Git can be checked. Check Git and folder permissions if this continues.`;
  }
}

function associationLine(row: CloudFolderGitAssociationEligibility): string | null {
  const repo = repositoryLabel(row.coverageRoot);
  const expected = branchName(row.expectedRef);
  const actual = branchName(row.actualRef);
  switch (row.state) {
    case 'eligible':
      return expected === null ? null : t`${repo} is on ${expected}, as synced`;
    case 'branch-mismatch':
      return expected !== null && actual !== null
        ? t`${repo} is on ${actual}, expected ${expected}`
        : t`${repo} is on a different branch than the one this brain syncs from`;
    case 'detached':
      return expected === null
        ? t`${repo} has no branch checked out`
        : t`${repo} has no branch checked out, expected ${expected}`;
    case 'established-ref-missing':
      return expected === null
        ? t`${repo}: the branch this brain syncs from no longer exists`
        : t`${repo}: the branch ${expected} this brain syncs from no longer exists`;
    case 'repository-unavailable':
      return t`${repo} can't be found or read`;
    case 'selection-required':
      return t`${repo} is a different repository than the one this brain syncs from`;
    case 'unverified':
      return `${repo}: ${unverifiedCauseCopy(row.cause, row.path)}`;
    case 'submodule-unsupported':
      return t`${repo} is a Git submodule, which folder sync doesn't support`;
  }
}

function gitRowsOf(hold: CloudFolderSafetyHold): readonly CloudFolderGitAssociationEligibility[] {
  return holdAssociations(hold);
}

function branchMismatchCount(hold: CloudFolderSafetyHold): number {
  return gitRowsOf(hold).filter(
    (row) =>
      row.state === 'branch-mismatch' ||
      row.state === 'detached' ||
      row.state === 'established-ref-missing' ||
      row.state === 'repository-unavailable',
  ).length;
}

export function holdCopy(
  hold: CloudFolderSafetyHold,
  appUpdateRequired = false,
): CloudFolderHoldCopy {
  const copy = holdCopyOf(hold, appUpdateRequired);
  const guide = cloudFolderHoldGuide(hold);
  return guide === undefined
    ? copy
    : {
        ...copy,
        helpUrl: guide.url,
        helpLabel:
          guide.label === "This folder couldn't be scanned"
            ? t`This folder couldn't be scanned`
            : t`Ignore rules for folder sync`,
      };
}

function editAccessExplanation(): string {
  return t`To sync this folder, you need edit access to this brain.`;
}

function holdCopyOf(hold: CloudFolderSafetyHold, appUpdateRequired: boolean): CloudFolderHoldCopy {
  switch (hold.kind) {
    case 'root-missing': {
      const cause = detailText(hold, 'cause') === 'unreadable' ? 'unreadable' : 'missing';
      return {
        title: folderStatusLabel({ kind: 'not-found', cause }),
        explanation: folderNotFoundExplanation(cause),
        action: null,
      };
    }
    case 'root-replaced':
      return {
        title: folderStatusLabel({ kind: 'not-found', cause: 'replaced' }),
        explanation: folderNotFoundExplanation('replaced'),
        action: null,
      };
    case 'branch-selection-required':
      return {
        title: t`Sync the checked-out branch instead to resume`,
        explanation: t`A repository in this folder isn't the one this brain syncs from. Nothing syncs in either direction until you switch the brain to the checked-out branch.`,
        action: 'choose-branches',
      };
    case 'branch-mismatch': {
      const pause = cloudFolderGitPause(hold);
      if (pause?.pauses.some(({ kind }) => kind === 'detached'))
        return {
          title: t`A repository has no branch checked out`,
          explanation: appUpdateRequired
            ? t`Sync is paused because a repository has no branch checked out. Check out a branch in Git: the branch this brain syncs from, or another branch you can then switch the brain to.`
            : t`Sync is paused because a repository has no branch checked out. Check out a branch in Git: on the branch this brain syncs from, sync resumes on its own; on another branch, you can then switch the brain to it.`,
          action: null,
        };
      if (pause?.action === 'resume')
        return {
          title: t`A Git repository was removed`,
          explanation: t`Sync is paused because a repository's Git data was removed while sync was paused. Restore it, or resume sync with the folder as it is.`,
          action: 'resume-sync',
        };
      const count = Math.max(1, branchMismatchCount(hold));
      return {
        title: t`A repository is on a different branch`,
        explanation: appUpdateRequired
          ? t`Sync is paused because ${plural(count, { one: '# repository is', other: '# repositories are' })} not on the branch this brain syncs from. Check that branch out, or switch the brain to the checked-out branch.`
          : t`Sync is paused because ${plural(count, { one: '# repository is', other: '# repositories are' })} not on the branch this brain syncs from. It resumes on its own when every repository is back on that branch, or you can switch the brain to the checked-out branch.`,
        action: pause?.action === null ? null : 'choose-branches',
      };
    }
    case 'git-unverified': {
      const row = cloudFolderGitUnverifiedRows(hold)[0];
      return {
        title: t`Git repositories couldn't be checked`,
        explanation:
          row === undefined
            ? t`The Git repositories in this folder couldn't be checked.`
            : unverifiedRowCopy(row, appUpdateRequired),
        action: null,
      };
    }
    case 'submodule-unsupported': {
      const path = detailText(hold, 'coverageRoot') ?? detailText(hold, 'path');
      return {
        title: t`Git submodules aren't supported`,
        explanation:
          path === null
            ? t`This folder includes a Git submodule. Folder sync doesn't support submodules, so it stays paused. Nothing was deleted and Git wasn't changed.`
            : t`This folder includes a Git submodule at ${path}. Folder sync doesn't support submodules, so it stays paused. Nothing was deleted and Git wasn't changed.`,
        action: null,
      };
    }
    case 'binding-disabled':
      return {
        title: t`Syncing was stopped for this folder`,
        explanation: t`This folder is still linked, but syncing is paused. Choose Stop syncing to release it, then Choose folder and pick this folder to resume syncing.`,
        action: null,
      };
    case 'bulk-review-required':
      return {
        title: t`Changes are waiting for review`,
        explanation: reviewHoldExplanation(reviewHoldCause(hold)),
        action: 'review-changes',
      };
    case 'batch-interrupted':
      {
        const recovery = cloudFolderRecoveryCause(hold);
        if (recovery !== null) {
          const path = detailText(hold, 'path');
          const explanation = {
            'local-recovery':
              path === null
                ? t`A reviewed file couldn't be read on this device. Restore access. Folder sync will check again.`
                : t`${path} couldn't be read on this device. Restore access. Folder sync will check again.`,
            'recovery-pending':
              path === null
                ? t`Recovery of reviewed changes is waiting. Folder sync will check again. If this continues, check your Cloud sign-in and file access, then contact support.`
                : t`Recovery for ${path} is waiting. Folder sync will check again. If this continues, check your Cloud sign-in and file access, then contact support.`,
          } satisfies Readonly<Record<CloudFolderRecoveryCause, string>>;
          return {
            title: t`Applying changes stopped partway`,
            explanation: explanation[recovery],
            action: null,
          };
        }
      }
      return {
        title: t`Applying changes stopped partway`,
        explanation: t`Some reviewed changes were applied and others weren't. The remaining changes need a fresh review.`,
        action: 'review-changes',
      };
    case 'outcome-checking':
      if (isFolderSyncRegistrationPendingHold(hold))
        return {
          title: t`Waiting for the cloud to register changes`,
          explanation: t`The cloud hasn't confirmed this batch's registration. Its changes haven't been sent or applied. Folder sync retries automatically.`,
          action: null,
        };
      return {
        title: t`Checking whether earlier changes were applied`,
        explanation: t`A change was sent to the cloud but its result hasn't arrived. Sync waits until the result is known.`,
        action: null,
      };
    case 'protocol-upgrade-required':
      return {
        title: t`Update OpenKnowledge to keep syncing`,
        explanation: t`The cloud needs a newer version of OpenKnowledge to sync this folder safely.`,
        action: null,
      };
    case 'access-unavailable':
      if (folderSyncNeedsEditAccess(hold))
        return {
          title: t`Folder sync needs edit access`,
          explanation: editAccessExplanation(),
          action: null,
        };
      return {
        title: t`Access to this brain is unavailable`,
        explanation: t`The account that linked this folder can't reach this brain right now. Sign in with that account to continue.`,
        action: null,
      };
    case 'state-repair-needed': {
      const cause = cloudFolderLeadHoldCause(hold).detail.cause;
      if (cause === 'classification-failed')
        return {
          title: t`This folder couldn't be scanned`,
          explanation: t`This folder couldn't be scanned. Sync stays paused in both directions and resumes once the scan succeeds.`,
          action: null,
        };
      if (cloudFolderRepairCategory(cause) === 'version')
        return {
          title: t`Update OpenKnowledge to keep syncing`,
          explanation: t`This folder's sync state was written by a newer version of OpenKnowledge.`,
          action: null,
        };
      const category = cloudFolderRepairCategory(cause);
      if (category === 'damaged')
        return {
          title: t`Sync state needs repair`,
          explanation: t`This folder's saved sync state is missing or damaged. Keep the local folder and saved state intact, and contact support before resuming.`,
          action: null,
        };
      if (category === 'identity')
        return {
          title: t`Sync state needs repair`,
          explanation: t`This saved sync setup belongs to a different brain address. Open the original brain and keep the local folder and saved state intact.`,
          action: null,
        };
      if (category === 'revoked')
        return {
          title: t`Sync state needs repair`,
          explanation: t`The cloud revoked this folder's sync setup. Keep local files and retained edits, and contact support to restore syncing.`,
          action: null,
        };
      if (category === 'replacement')
        return {
          title: t`Sync state needs repair`,
          explanation: t`This folder's sync setup conflicts with another one for this brain. To keep working, change folder or stop syncing this one. Its files are kept.`,
          action: null,
        };
      if (category === 'registration')
        return {
          title: t`Sync state needs repair`,
          explanation: t`The cloud returned a sync setup it had just refused. Keep local files and retained edits, and contact support to repair it.`,
          action: null,
        };

      return {
        title: t`Sync state needs repair`,
        explanation:
          category === 'custody'
            ? t`This folder's saved sync state couldn't be read or saved, so sync stays paused to keep both sides unchanged. Check disk space and folder permissions, then restart the app.`
            : t`This folder's sync setup needs attention. Sync stays paused to keep both sides unchanged. Check the reported cause before continuing.`,
        action: null,
      };
    }
    default:
      return {
        title: t`Sync is paused`,
        explanation: t`Sync is paused for a reason this version of OpenKnowledge doesn't recognize.`,
        action: null,
      };
  }
}

function pausedSinceTime(sinceMs: number, now: number): string {
  const at = new Date(sinceMs);
  const today = at.toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(
    i18n.locale || undefined,
    today ? { timeStyle: 'short' } : { dateStyle: 'medium', timeStyle: 'short' },
  ).format(at);
}

export function holdDetailLines(
  hold: CloudFolderSafetyHold,
  now: number = Date.now(),
  appUpdateRequired = false,
): readonly string[] {
  if (hold.causes !== undefined)
    return cloudFolderHoldCauses(hold).flatMap((cause, index) => {
      const one = { kind: hold.kind, since: cause.since, detail: cause.detail };
      const since = pausedSinceTime(cause.since, now);
      const explanation =
        isFolderSyncUnregisteredHold(one) && folderSyncNeedsEditAccess(hold)
          ? t`Waiting for the cloud to register this folder.`
          : holdCopy(one, appUpdateRequired).explanation;
      return [
        index === 0 ? t`Paused since ${since}` : t`Paused since ${since}: ${explanation}`,
        ...holdDetailLines(one, now, appUpdateRequired),
      ];
    });
  if (folderSyncOutcomeNeedsEditAccess(hold)) return [editAccessExplanation()];
  if (hold.kind === 'access-unavailable' || hold.kind === 'protocol-upgrade-required') {
    const cause = cloudFolderHoldCauseLabel(hold.detail);
    return cause === '' ? [] : [t`Cause: ${cause}`];
  }
  if (hold.kind === 'state-repair-needed') {
    const scan = cloudFolderDiagnostic(hold.detail.scan);
    const error = cloudFolderDiagnostic(hold.detail.error);
    const cause = cloudFolderHoldCauseLabel(hold.detail);
    return hold.detail.cause === 'classification-failed'
      ? [t`Scan: ${scan}`, t`Error: ${error}`]
      : [t`Cause: ${cause}`];
  }
  if (hold.kind === 'git-unverified')
    return cloudFolderGitUnverifiedRows(hold)
      .slice(1)
      .map((row) => unverifiedRowCopy(row, appUpdateRequired));
  if (
    hold.kind !== 'branch-mismatch' &&
    hold.kind !== 'branch-selection-required' &&
    hold.kind !== 'submodule-unsupported'
  )
    return [];
  return gitRowsOf(hold).flatMap((row) => {
    const line = associationLine(row);
    return line === null ? [] : [line];
  });
}

export function safetyRefusalCopy(
  reason: CloudFolderSafetyRefusalReason | CloudFolderGitRefusalReason,
): string {
  switch (reason) {
    case 'stale':
      return t`Folder sync changed since this was shown. The latest state is shown now; check it and try again.`;
    case 'wrong-binding':
      return t`This folder sync setup changed since this was shown. Check the latest state and try again.`;
    case 'not-held':
      return t`That's already resolved.`;
    case 'root-missing':
      return t`The folder still isn't at this location. Choose Locate folder to pick it where it is now.`;
    case 'root-unreadable':
      return t`The folder can't be read. Check its permissions, then try again.`;
    case 'identity-changed':
      return t`A different folder is now at this location. To sync it instead, choose Use this folder.`;
    case 'identity-unknown':
      return t`This folder can't be matched to the one that was linked. To sync the folder that's there now, choose Use this folder.`;
    case 'path-changed':
      return t`The folder now points to a different location. Stop syncing it, then choose it again to use it.`;
    case 'persist-failed':
      return t`The change couldn't be saved on this device. Nothing changed; try again.`;
    case 'wrong-account':
      return t`Only the account that linked this folder can do that.`;
    case 'stopping':
      return t`Folder sync is stopping. Try again in a moment.`;
    case 'not-bound':
      return t`This folder isn't syncing right now`;
    case 'busy':
      return t`Folder sync is busy. Try again in a moment.`;
    case 'root-unavailable':
      return t`The folder is missing or was replaced, so its repositories can't be checked.`;
    case 'coverage-changed':
      return t`The Git repositories in this folder changed since they were shown. Review the updated list.`;
    case 'selection-rejected':
      return t`Those branches can't be confirmed. Review the problems below.`;
    case 'invalid-request':
    case 'unreadable-answer':
      return t`Folder sync couldn't do that. Try again.`;
  }
}

export function blockerCopy(blocker: CloudFolderGitBlocker): string {
  switch (blocker.kind) {
    case 'detached': {
      const repo = repositoryLabel(blocker.coverageRoot);
      return t`${repo} has no branch checked out. Check one out in Git, then try again.`;
    }
    case 'submodule':
      return blocker.containsRoot
        ? t`This folder is inside a Git submodule, which folder sync doesn't support.`
        : t`${blocker.path} is a Git submodule, which folder sync doesn't support.`;
    case 'unverified':
      return unverifiedCauseCopy(blocker.cause, blocker.path);
  }
}

export function branchProblemCopy(problem: CloudFolderBranchProblem): string {
  const repo = repositoryLabel(problem.coverageRoot);
  const branch = branchName(problem.branchRef) ?? '';
  switch (problem.kind) {
    case 'blocked':
      return t`${repo} can't be synced as it is.`;
    case 'missing-selection':
      return t`${repo} has no branch checked out.`;
    case 'unknown-coverage':
      return t`${repo} is no longer in this folder.`;
    case 'duplicate-selection':
      return t`${repo} was chosen twice.`;
    case 'invalid-ref':
      return t`${branch} isn't a valid branch name for ${repo}.`;
    case 'ref-not-found':
      return t`${repo} has no branch named ${branch}.`;
  }
}
