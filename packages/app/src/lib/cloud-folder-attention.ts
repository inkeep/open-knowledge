import {
  type CloudFolderActivityRow,
  type CloudFolderInfoReason,
  type CloudFolderState,
  type CloudFolderStuckStanding,
  cloudFolderActivityKeptUntilDismissed,
  cloudFolderStuckNeedsAttention,
  cloudFolderStuckStanding,
  isCloudFolderInfoReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { plural, t } from '@lingui/core/macro';
import { timeAgo } from '@/lib/time-display';
import { type FolderLinkStatus, folderLinkOfCloud } from './folder-link';
import { isPauseReason, pauseReasonLabel } from './folder-pause';

const NOTICE_ROW_LIMIT = 20;

export function withoutDismissed(
  state: CloudFolderState,
  dismissed: ReadonlySet<string>,
): CloudFolderState {
  const stuck = state.stuck.filter((doc) => !dismissed.has(doc.incidentId));
  if (stuck.length === state.stuck.length) return state;
  if (
    state.phase !== 'needs-attention' ||
    stuck.some((doc) => cloudFolderStuckNeedsAttention(doc))
  ) {
    return { ...state, stuck };
  }
  return { ...state, stuck, phase: phaseWithoutAttention(state, stuck) };
}

// WARN: mirrors the tail of derivePhase after needs-attention in packages/daemon/src/bindings/folder-bindings.ts
function phaseWithoutAttention(
  state: CloudFolderState,
  stuck: CloudFolderState['stuck'],
): CloudFolderState['phase'] {
  if (!state.reachable) return 'offline';
  if (state.pending > 0) return 'syncing';
  if (stuck.some((doc) => cloudFolderStuckStanding(doc) === 'retrying')) return 'repairing';
  return 'up-to-date';
}

function stuckCount(state: CloudFolderState, standing: CloudFolderStuckStanding): number {
  return state.stuck.filter((doc) => cloudFolderStuckStanding(doc) === standing).length;
}

export function attentionSummary(state: CloudFolderState): string | null {
  const waiting = stuckCount(state, 'needs-you');
  const stopped = stuckCount(state, 'stopped');
  const needYou = plural(waiting, { one: '# file needs you', other: '# files need you' });
  const couldNot = plural(stopped, { one: "# file couldn't sync", other: "# files couldn't sync" });
  if (waiting > 0 && stopped > 0) return t`${needYou} · ${couldNot}`;
  if (waiting > 0) return needYou;
  if (stopped > 0) return couldNot;
  return null;
}

export function formatRelative(ms: number, now: number, locale: string): string {
  return timeAgo(ms, locale, now) ?? '';
}

function isNotice(row: CloudFolderActivityRow): boolean {
  return row.kind === 'info' || row.kind === 'error';
}

function restatesStatus(
  row: CloudFolderActivityRow,
  state: CloudFolderState,
  status: FolderLinkStatus,
): boolean {
  const reason = row.reason;
  if (row.kind !== 'error' || reason === null) return false;
  return (
    reason === state.pauseReason || (reason === 'folder-missing' && status.kind === 'not-found')
  );
}

export function listedNotices(state: CloudFolderState): CloudFolderActivityRow[] {
  const link = folderLinkOfCloud(state);
  if (link.folder === null) return [];
  const status = link.status;
  return state.activity
    .filter(
      (row) =>
        isNotice(row) &&
        !cloudFolderActivityKeptUntilDismissed(row) &&
        !restatesStatus(row, state, status),
    )
    .slice(0, NOTICE_ROW_LIMIT);
}

export function lossNotices(state: CloudFolderState): CloudFolderActivityRow[] {
  return state.activity.filter(cloudFolderActivityKeptUntilDismissed);
}

export function unseenNoticeCount(state: CloudFolderState): number {
  return listedNotices(state).filter((row) => row.unseen).length;
}

export function folderNoticeWaiting(state: CloudFolderState): boolean {
  return lossNotices(state).length > 0 || unseenNoticeCount(state) > 0;
}

function presentDetail(detail: string | null): string | null {
  return detail === null || detail.length === 0 ? null : detail;
}

function shownDetail(detail: string | null): string | null {
  const present = presentDetail(detail);
  return present === null ? null : escapeNameForDisplay(present);
}

const INFO_REASON_COPY: Record<
  CloudFolderInfoReason,
  (path: string, detail: string | null) => string | null
> = {
  'delete-lost-to-edit': (path) =>
    t`Brought back ${path} — it changed in the cloud after you deleted it`,
  'link-delete-lost-to-change': (path) =>
    t`Brought back ${path} because its target changed in the cloud`,
  'link-delete-refused': (path) =>
    t`Brought back ${path}: this account can't delete it from this brain. Ask a brain Owner or Editor for edit access.`,
  'link-delete-workspace-read-only': (path) =>
    t`Brought back ${path}: this workspace is read-only until a workspace owner subscribes in Billing.`,
  'create-collision-suffixed': (path, detail) =>
    detail === null ? null : t`Renamed to ${detail} — the cloud already had a ${path}`,
  'unsaved-edits-may-be-lost': () =>
    t`Some unsaved edits may have been lost because folder sync quit before it could save them. Check your recent changes in this folder`,
  'asset-kept-both': (path, detail) =>
    detail === null
      ? t`Kept both your copy and the cloud's version of ${path}`
      : t`Kept your copy as ${detail}. The cloud's version is at ${path}`,
  'asset-rename-lost-to-rename': (path, detail) =>
    detail === null
      ? t`Your rename to ${path} was replaced by a rename in the cloud`
      : t`Used the cloud name ${detail} instead of your local name ${path}`,
  'asset-delete-lost-to-change': (path, detail) =>
    detail === null
      ? t`Brought back ${path} because it changed in the cloud`
      : t`Brought back ${detail} as ${path} because it was renamed in the cloud`,
  'asset-cloud-delete-reversed': (path) =>
    t`Uploaded your local file ${path} because its cloud copy was deleted`,
  'asset-uploads-waiting': () => t`The cloud is busy. Uploads will resume on their own`,
  'asset-storage-full': () =>
    t`The cloud is out of storage. New files will upload once there's room`,
  'asset-storage-quota-exceeded': (path, detail) =>
    detail === null
      ? t`${path} is waiting to upload. This brain has reached its storage limit`
      : t`${path} is waiting to upload. This brain has reached its ${detail} storage limit`,
  'asset-storage-limit-reached': (path) =>
    t`${path} is waiting to upload. This workspace is over its storage limit for assets. Delete assets or upgrade the workspace plan`,
  'asset-uploads-resumed': () => t`Uploads resumed. The cloud has room again`,
  'asset-rename-target-occupied': (path, detail) =>
    detail === null
      ? t`Couldn't move a file to ${path} because another file is already there`
      : t`Couldn't move ${detail} to ${path} because another file is already there`,
  'asset-path-held-by-document': (path) =>
    t`The cloud has a document and a file both named ${path}. Only the document syncs here`,
  'asset-path-contested': (path) =>
    t`Couldn't tell which cloud file ${path} belongs to, so it won't sync. Rename it to sync it as a new file`,
  'asset-trashed': (path) => t`${path} was deleted in the cloud. A copy is in the sync trash`,
};

export function infoRowCopy(row: CloudFolderActivityRow): string {
  const reason = row.reason;
  const copy = isCloudFolderInfoReason(reason)
    ? INFO_REASON_COPY[reason](escapeNameForDisplay(row.path), shownDetail(row.detail))
    : null;
  return copy ?? t`Handled automatically`;
}

export function errorRowText(row: CloudFolderActivityRow): string {
  const reason = row.reason;
  if (isPauseReason(reason)) return pauseReasonLabel(reason);
  const detail = row.detail?.trim() ?? '';
  return /\s/.test(detail) ? escapeNameForDisplay(detail) : t`Folder sync ran into a problem`;
}
