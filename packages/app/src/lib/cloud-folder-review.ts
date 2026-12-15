import type {
  CloudFolderConflictStrategy,
  CloudFolderReviewCounts,
  CloudFolderReviewDependencyGapReason,
  CloudFolderReviewEntry,
  CloudFolderReviewFailureCode,
  CloudFolderReviewFreshness,
  CloudFolderReviewItemRefusalReason,
  CloudFolderReviewOperation,
  CloudFolderReviewRefusalReason,
  CloudFolderReviewStaleReason,
  CloudFolderStageRefusalReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  cloudFolderReviewStaleNeedsFileRepair,
  cloudFolderReviewStaleRemedy,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { MessageDescriptor } from '@lingui/core';
import { msg, plural, t } from '@lingui/core/macro';
import type { CloudFolderReviewCause } from './cloud-folder-safety';

export type ReviewEffectSide = 'cloud' | 'local' | 'choice';

export function reviewEntryKey(entry: CloudFolderReviewEntry): string {
  switch (entry.kind) {
    case 'operation':
      return entry.value.operationId;
    case 'staged-choice':
      return entry.value.conflictId;
    case 'local-effect':
      return entry.value.effectId;
  }
}

export function reviewEntrySide(entry: CloudFolderReviewEntry): ReviewEffectSide {
  switch (entry.kind) {
    case 'operation':
      return 'cloud';
    case 'staged-choice':
      return 'choice';
    case 'local-effect':
      return 'local';
  }
}

export function reviewEntryPaths(entry: CloudFolderReviewEntry): {
  readonly from: string | null;
  readonly to: string | null;
} {
  switch (entry.kind) {
    case 'operation': {
      const { kind, sourcePath, destinationPath } = entry.value;
      if (kind === 'rename') return { from: sourcePath, to: destinationPath };
      return { from: null, to: destinationPath ?? sourcePath };
    }
    case 'staged-choice':
      return { from: null, to: entry.value.path };
    case 'local-effect':
      return entry.value.kind === 'rename'
        ? { from: entry.value.fromPath, to: entry.value.path }
        : { from: null, to: entry.value.path };
  }
}

export function reviewEntryCloudPath(entry: CloudFolderReviewEntry): string | null {
  return entry.kind === 'operation' ? (entry.value.cloudPath ?? null) : null;
}

export function reviewEntryMatches(entry: CloudFolderReviewEntry, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (needle === '') return true;
  const { from, to } = reviewEntryPaths(entry);
  return [from, to, reviewEntryCloudPath(entry)].some(
    (path) => path?.toLocaleLowerCase().includes(needle) === true,
  );
}

export function reviewEntryDeletes(entry: CloudFolderReviewEntry): boolean {
  if (entry.kind === 'operation') return entry.value.kind === 'delete';
  if (entry.kind === 'local-effect') return entry.value.kind === 'delete';
  return false;
}

function operationLabel(operation: CloudFolderReviewOperation): string {
  const labels: Record<CloudFolderReviewOperation['kind'], () => string> = {
    create: () => t`Added`,
    update: () => (operation.derived ? t`Link update` : t`Edited`),
    rename: () => t`Renamed`,
    delete: () => t`Deleted`,
  };
  return labels[operation.kind]();
}

export function reviewEntryLabel(entry: CloudFolderReviewEntry): string {
  switch (entry.kind) {
    case 'operation':
      return operationLabel(entry.value);
    case 'staged-choice':
      return t`Conflict choice`;
    case 'local-effect':
      switch (entry.value.kind) {
        case 'restore':
          return t`Restore`;
        case 'replace':
          return t`Replace`;
        case 'rename':
          return t`Rename`;
        case 'delete':
          return t`Delete`;
      }
  }
  return t`Change`;
}

export function reviewSideLabel(side: ReviewEffectSide): string {
  switch (side) {
    case 'cloud':
      return t`In the cloud`;
    case 'local':
      return t`On this device`;
    case 'choice':
      return t`Conflict choice`;
  }
}

export function reviewLaneLabel(entry: CloudFolderReviewEntry): string | null {
  if (entry.kind !== 'operation') return null;
  return entry.value.lane === 'asset' ? t`Attachment` : t`Document`;
}

export function conflictStrategyLabel(strategy: CloudFolderConflictStrategy): string {
  switch (strategy) {
    case 'mine':
      return t`Keep this device's version`;
    case 'cloud':
      return t`Use the cloud version`;
    case 'both':
      return t`Keep both as separate files`;
    case 'content':
      return t`Use the merged version`;
  }
}

export function documentsAndAttachments(documents: number, attachments: number): string {
  const docs = t`${plural(documents, { one: '# document', other: '# documents' })}`;
  const files = t`${plural(attachments, { one: '# attachment', other: '# attachments' })}`;
  return `${docs} · ${files}`;
}

export function reviewRefusalCopy(
  reason: CloudFolderReviewRefusalReason,
  staleReasons: readonly CloudFolderReviewStaleReason[] = [],
): string {
  const repairs = staleReasons.filter((stale) => cloudFolderReviewStaleNeedsFileRepair(stale.code));
  if (
    repairs.length > 0 ||
    staleReasons.some(({ code }) => cloudFolderReviewStaleRemedy(code) === 'resolve-dependencies')
  )
    return t`This review is out of date`;
  switch (reason) {
    case 'stopping':
      return t`Folder sync is stopping. Try again in a moment.`;
    case 'wrong-binding':
      return t`This folder sync setup changed since this was shown. Check the latest state and try again.`;
    case 'stale':
      return t`Folder sync changed since this was shown. The latest state is shown now; check it and try again.`;
    case 'no-review':
      return t`No review is waiting for this folder.`;
    case 'review-mismatch':
      return t`A newer review replaced this one. The newer review is shown now.`;
    case 'review-stale':
      return t`The folder or the cloud changed since this review was made. It updates with the current changes.`;
    case 'settling':
      return t`Local changes are still being made. This review updates once they stop.`;
    case 'not-zero-change':
      return t`This review has changes to apply, so sync can't simply resume.`;
    case 'root-unavailable':
      return t`The folder is missing, so this review can't be checked.`;
    case 'upgrade-required':
      return t`The cloud needs an update before it can apply these changes. Nothing was changed, and folder sync stays paused.`;
    case 'too-large':
      return t`This review has more changes than the cloud can apply at once. Nothing was changed, and folder sync stays paused. Reduce the changes in the folder and this review updates.`;
    case 'interrupted':
      return t`Applying stopped partway. Changes already applied stay applied; the rest need a fresh review.`;
    case 'invalid-cursor':
    case 'stale-cursor':
      return t`The review changed while it was loading, so it was loaded again.`;
    case 'persist-failed':
      return t`The change couldn't be saved on this device. Nothing changed; try again.`;
    case 'not-bound':
      return t`This folder isn't syncing right now`;
    case 'busy':
      return t`Folder sync is busy. Try again in a moment.`;
    case 'failed':
    case 'invalid-request':
    case 'unreadable-answer':
      return t`Folder sync couldn't do that. Try again.`;
  }
}

export function reviewItemRefusalCopy(reason: CloudFolderReviewItemRefusalReason): string {
  switch (reason) {
    case 'stale-review':
      return t`This review changed. It updates with the current changes.`;
    case 'not-found':
      return t`This change isn't in the review anymore.`;
    case 'busy':
      return t`Folder sync is busy. Try again in a moment.`;
    default:
      return t`Couldn't load this change.`;
  }
}

export function stageRefusalCopy(reason: CloudFolderStageRefusalReason): string {
  switch (reason) {
    case 'local-unavailable':
      return t`Restore read access and a regular page file inside this folder and within its size limit, then choose again.`;
    case 'conflict-changed':
      return t`This file changed since you opened it; the sides were refreshed`;
    case 'not-found':
      return t`No conflict is tracked for this path.`;
    case 'not-held':
      return t`That's already resolved.`;
    case 'stale':
      return t`Folder sync changed since this was shown. The latest state is shown now; check it and try again.`;
    case 'wrong-binding':
      return t`This folder sync setup changed since this was shown. Check the latest state and try again.`;
    case 'stopping':
      return t`Folder sync is stopping. Try again in a moment.`;
    case 'persist-failed':
      return t`The change couldn't be saved on this device. Nothing changed; try again.`;
    case 'not-bound':
      return t`This folder isn't syncing right now`;
    case 'busy':
      return t`This change couldn't be read yet. Try again in a moment.`;
    case 'invalid-request':
    case 'unreadable-answer':
      return t`Folder sync couldn't do that. Try again.`;
  }
}

export function reviewStaleReasonCopy(reason: CloudFolderReviewStaleReason): string {
  const path = reason.subject;
  switch (reason.code) {
    case 'binding-changed':
      return t`The folder sync setup changed.`;
    case 'generation-changed':
      return t`Folder sync paused or restarted since this review was made.`;
    case 'coverage-changed':
      return t`The Git repositories or branches in the folder changed.`;
    case 'detector-changed':
      return t`OpenKnowledge was updated and now checks changes differently.`;
    case 'root-changed':
      return t`The folder was replaced.`;
    case 'root-unavailable':
      return t`The folder is missing.`;
    case 'cloud-version-changed':
      return t`A document or attachment in this review changed in the cloud.`;
    case 'cloud-item-missing':
      return t`A document or attachment in this review was removed from the cloud.`;
    case 'cloud-path-occupied':
      return path === null
        ? t`Something now exists in the cloud where this review adds a file.`
        : t`${path} now exists in the cloud.`;
    case 'cloud-unobserved':
      return t`Part of the cloud couldn't be checked.`;
    case 'local-changed':
      return path === null ? t`A file changed on this device.` : t`${path} changed on this device.`;
    case 'local-path-refused':
      return path === null
        ? t`A file can't be read safely. Remove it from the synced folder or exclude it before reviewing again.`
        : t`${path} can't be read safely. Remove this file from the synced folder or exclude it before reviewing again.`;
    case 'local-unreadable':
      return path === null
        ? t`A document isn't valid UTF-8 text. Save it as UTF-8 before reviewing again.`
        : t`${path} isn't valid UTF-8 text. Save it as UTF-8 before reviewing again.`;
    case 'unsupported-attachment':
      return path === null
        ? t`An attachment has an unsupported file type. Use a supported type or remove it from the synced folder before reviewing again.`
        : t`${path} has an unsupported file type. Use a supported type or remove it from the synced folder before reviewing again.`;
    case 'local-unobserved':
      return path === null
        ? t`A file couldn't be read on this device.`
        : t`${path} couldn't be read on this device.`;
    case 'new-candidate':
      return path === null
        ? t`A new change isn't in this review.`
        : t`${path} has a new change that isn't in this review.`;
    case 'candidate-removed':
      return path === null
        ? t`A reviewed change is no longer in the folder.`
        : t`${path} no longer has the reviewed change.`;
    case 'staged-choice-changed':
      return t`A conflict choice was staged, changed or removed.`;
    case 'dependencies-incomplete':
      return reason.dependency === undefined
        ? path === null
          ? t`Related link updates are incomplete. Undo the renames before reviewing again.`
          : t`${path}: Related link updates are incomplete. Undo the renames before reviewing again.`
        : reviewDependencyGapCopy(reason.dependency.path, reason.dependency.reason);
  }
}

export interface ReviewSummaryPart {
  readonly key: 'deletions' | 'edits' | 'additions' | 'renames';
  readonly text: string;
}

export function reviewSummaryParts(
  counts: CloudFolderReviewCounts,
  translate: (message: MessageDescriptor) => string,
): readonly ReviewSummaryPart[] {
  const { additions, renames, deletions } = counts.byClass;
  const edits = counts.byClass.edits - counts.relatedEdits;
  const parts = [
    {
      key: 'deletions',
      count: deletions,
      text: translate(msg`${plural(deletions, { one: '# deleted', other: '# deleted' })}`),
    },
    {
      key: 'edits',
      count: edits,
      text: translate(msg`${plural(edits, { one: '# edited', other: '# edited' })}`),
    },
    {
      key: 'additions',
      count: additions,
      text: translate(msg`${plural(additions, { one: '# added', other: '# added' })}`),
    },
    {
      key: 'renames',
      count: renames,
      text: translate(msg`${plural(renames, { one: '# renamed', other: '# renamed' })}`),
    },
  ] as const;
  return parts.filter((part) => part.count > 0).map(({ key, text }) => ({ key, text }));
}

export function reviewPauseDescription(cause: CloudFolderReviewCause): string {
  switch (cause.kind) {
    case 'bulk-change':
      return t`Sync paused because many files in this folder were deleted or edited at once. Nothing syncs in either direction until you decide.`;
    case 'staged-choices':
      return t`Sync paused to apply the conflict choices you made. Nothing syncs in either direction until you decide.`;
    case 'link-held':
    case 'link-cloud-not-empty': {
      const path = cause.path;
      return t`Sync paused because ${path} became a link. Nothing syncs in either direction until you decide.`;
    }
    case 'other':
      return t`Nothing syncs in either direction until you decide what to do with these changes.`;
  }
}

export function reviewFreshnessNote(freshness: CloudFolderReviewFreshness | null): string | null {
  if (freshness === null || freshness.checked) return null;
  if (freshness.failureCode !== undefined) return reviewFailureCopy(freshness.failureCode);
  switch (freshness.why) {
    case 'settling':
      return t`Waiting for local changes to finish`;
    case 'root-unavailable':
      return t`The folder is missing, so this review can't be checked.`;
    case 'check-failed':
      return reviewFailureCopy('check-failed');
    case 'no-snapshot':
      return t`This review needs to be rebuilt from the current changes.`;
  }
}

const VARIANT_COPY: Readonly<Record<string, () => string>> = {
  document_create: () => t`Adding documents`,
  document_update: () => t`Editing documents`,
  document_rename: () => t`Renaming documents`,
  document_delete: () => t`Deleting documents`,
  asset_create: () => t`Adding attachments`,
  asset_update: () => t`Editing attachments`,
  asset_rename: () => t`Renaming attachments`,
  asset_delete: () => t`Deleting attachments`,
};

export function missingVariantCopy(variant: string): string {
  return VARIANT_COPY[variant]?.() ?? variant;
}

export function checkingOutcomeCopy(count: number): string {
  return t`Checking whether ${plural(count, { one: '# change was applied', other: '# changes were applied' })}`;
}

export function formatByteSize(bytes: number, locale: string | undefined): string {
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte'] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit: units[unit],
    unitDisplay: 'short',
    maximumFractionDigits: unit === 0 ? 0 : 1,
  }).format(value);
}

export function reviewFailureCopy(code: CloudFolderReviewFailureCode): string {
  switch (code) {
    case 'folder-unavailable':
      return t`The synced folder couldn't be checked. Restore access to the folder and make sure it is available, then try again. Nothing in this batch was applied.`;
    case 'check-failed':
      return t`The review couldn't be checked. Try again. Nothing in this batch was applied.`;
    case 'cloud-retryable':
      return t`The cloud isn't ready to apply this review. Wait a moment, then try again. Nothing in this batch was applied.`;
    case 'local-unreadable':
      return t`The reviewed files couldn't be read. Check file and folder access, then try again. Nothing in this batch was applied.`;
    case 'cloud-access-refused':
      return t`The cloud refused access to the reviewed items. Check your brain access with its owner before trying again. Nothing in this batch was applied.`;
    case 'client-update-required':
      return t`Update OpenKnowledge before applying this review. Nothing in this batch was applied.`;
    case 'binding-refused':
      return t`This folder's cloud connection is no longer valid. Contact support before reviewing again. Nothing in this batch was applied.`;
    case 'cloud-incompatible':
      return t`The review isn't compatible with the cloud service. Update OpenKnowledge or contact support before trying again. Nothing in this batch was applied.`;
    case 'cloud-refused':
      return t`The cloud refused this review. Check your brain in the cloud before trying again. Nothing in this batch was applied.`;
    case 'registration-pending':
      return t`The cloud hasn't confirmed this batch's registration. Its changes haven't been sent or applied. Folder sync retries automatically.`;
    case 'cloud-unavailable':
      return t`The cloud couldn't be reached. Check your connection and try again. Nothing in this batch was applied.`;
    case 'authentication-required':
      return t`Sign in again, then try applying the review. Nothing in this batch was applied.`;
    case 'admission-changed':
      return t`A reviewed file is excluded or can't be checked safely. Check the ignore rules and file access, then try again. Nothing in this batch was applied.`;
    case 'held':
      return t`Another folder sync pause needs attention. Resolve it, then try applying the review. Nothing in this batch was applied.`;
    case 'unsupported-local-choice':
      return t`A staged conflict choice can't be applied. Change or remove the choice, then try again. Nothing in this batch was applied.`;
    case 'registration-incompatible':
      return t`Update OpenKnowledge before applying this review. Nothing in this batch was applied.`;
    case 'registration-refused':
      return t`The cloud couldn't register this batch. Try again. Nothing in this batch was applied.`;
    case 'start-failed':
      return t`The reviewed changes couldn't start applying. Try again. Nothing in this batch was applied.`;
  }
}

function reviewDependencyGapCopy(
  path: string,
  reason: CloudFolderReviewDependencyGapReason,
): string {
  switch (reason) {
    case 'too-large':
      return t`${path}: Too many related documents need checking. Undo this rename before reviewing again.`;
    case 'busy':
      return t`${path}: A related document is still changing. Wait for it to finish, then check again.`;
    case 'missing':
      return t`${path}: The renamed item is missing in the cloud. Restore it or undo this rename before reviewing again.`;
    case 'unsupported':
      return t`${path}: The cloud service can't check related links. Update the cloud service or undo this rename before reviewing again.`;
    case 'unanswered':
      return t`${path}: The cloud didn't return related links. Check your connection, then check again.`;
    case 'renamed-document-also-edited':
      return t`${path}: This renamed document was also edited. Undo its rename or its edits, then check again.`;
    case 'linking-document-also-changed':
      return t`${path}: This linking document also has reviewed changes. Undo those changes or the related rename, then check again.`;
    case 'unknown':
      return t`${path}: Related links can't be checked safely. Undo the renames before reviewing again.`;
  }
}
