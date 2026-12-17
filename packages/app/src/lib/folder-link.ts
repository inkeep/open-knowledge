import {
  type CloudFolderSafetyHold,
  type CloudFolderState,
  type CloudFolderStuckDoc,
  cloudFolderStuckNeedsAttention,
  cloudFolderStuckRetryingSlowly,
  cloudFolderStuckStanding,
  cloudFolderWaitingForOpenDocument,
  isFolderSyncConnectingHold,
  orderCloudFolderHolds,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { t } from '@lingui/core/macro';

export type FolderLinkWork =
  | 'connecting'
  | 'starting'
  | 'downloading'
  | 'syncing'
  | 'settling'
  | 'checking'
  | 'applying'
  | 'repairing'
  | 'waiting-for-open-documents'
  | 'waiting-for-cloud'
  | 'retrying';

export type FolderNotFoundCause = 'missing' | 'unreadable' | 'replaced';

export type FolderPauseCause = 'review' | 'branch' | 'git' | 'account' | 'update' | 'other';

export type FolderLinkStatus =
  | { readonly kind: 'in-sync' }
  | { readonly kind: 'working'; readonly work: FolderLinkWork }
  | { readonly kind: 'offline' }
  | { readonly kind: 'paused'; readonly cause: FolderPauseCause }
  | { readonly kind: 'not-found'; readonly cause: FolderNotFoundCause }
  | { readonly kind: 'needs-attention'; readonly count: number }
  | { readonly kind: 'error' };

export type FolderLink =
  | { readonly folder: null }
  | { readonly folder: string; readonly status: FolderLinkStatus };

export type LinkedFolder = Extract<FolderLink, { readonly folder: string }>;

export type FolderIndicatorTone = 'quiet' | 'working' | 'warning' | 'danger';

export type FolderIndicatorFace =
  | { readonly kind: 'icon' }
  | { readonly kind: 'labelled'; readonly tone: 'warning' | 'danger' };

export function folderIssueHolds(state: CloudFolderState): CloudFolderSafetyHold[] {
  return orderCloudFolderHolds(state.safety?.holds ?? []).filter(
    (hold) => !isFolderSyncConnectingHold(hold),
  );
}

function notFoundCause(state: CloudFolderState): FolderNotFoundCause | null {
  const holds = state.safety?.holds ?? [];
  if (holds.some((hold) => hold.kind === 'root-replaced')) return 'replaced';
  const missing = holds.find((hold) => hold.kind === 'root-missing');
  if (missing !== undefined)
    return missing.detail.cause === 'unreadable' ? 'unreadable' : 'missing';
  return state.phase === 'paused' && state.pauseReason === 'folder-missing' ? 'missing' : null;
}

function holdPauseCause(hold: CloudFolderSafetyHold): FolderPauseCause {
  switch (hold.kind) {
    case 'bulk-review-required':
    case 'batch-interrupted':
      return 'review';
    case 'branch-selection-required':
    case 'branch-mismatch':
      return 'branch';
    case 'git-unverified':
    case 'submodule-unsupported':
      return 'git';
    case 'access-unavailable':
      return 'account';
    case 'protocol-upgrade-required':
      return 'update';
    default:
      return 'other';
  }
}

function reasonPauseCause(reason: CloudFolderState['pauseReason']): FolderPauseCause {
  switch (reason) {
    case 'signed-out':
    case 'auth':
      return 'account';
    case 'host-too-old':
      return 'update';
    default:
      return 'other';
  }
}

function settledStatus(state: CloudFolderState): FolderLinkStatus {
  switch (state.safety?.phase) {
    case 'settling':
      return { kind: 'working', work: 'settling' };
    case 'checking':
      return { kind: 'working', work: 'checking' };
    case 'applying':
      return { kind: 'working', work: 'applying' };
    case 'pausing':
    case 'paused':
      return { kind: 'paused', cause: 'other' };
    default:
      return state.phase === 'syncing' ? { kind: 'working', work: 'syncing' } : { kind: 'in-sync' };
  }
}

export function retryingStuck(state: CloudFolderState): readonly CloudFolderStuckDoc[] {
  return state.stuck.filter((doc) => cloudFolderStuckStanding(doc) === 'retrying');
}

function cloudStatus(state: CloudFolderState): FolderLinkStatus {
  const gone = notFoundCause(state);
  if (gone !== null) return { kind: 'not-found', cause: gone };
  const lead = folderIssueHolds(state)[0];
  if (lead !== undefined) return { kind: 'paused', cause: holdPauseCause(lead) };
  switch (state.phase) {
    case 'paused':
      if (state.pauseReason === 'crashed') return { kind: 'error' };
      return state.pauseReason === null && (state.safety?.holds.length ?? 0) > 0
        ? { kind: 'working', work: 'connecting' }
        : { kind: 'paused', cause: reasonPauseCause(state.pauseReason) };
    case 'error':
      return { kind: 'error' };
    case 'needs-attention':
      return {
        kind: 'needs-attention',
        count: Math.max(1, state.stuck.filter(cloudFolderStuckNeedsAttention).length),
      };
    case 'offline':
      return { kind: 'offline' };
    case 'starting':
      return { kind: 'working', work: 'starting' };
    case 'downloading':
      return { kind: 'working', work: 'downloading' };
    case 'repairing': {
      const retrying = retryingStuck(state);
      const waiting = retrying.filter(cloudFolderWaitingForOpenDocument).length;
      const slow = retrying.filter(cloudFolderStuckRetryingSlowly).length;
      if (waiting === 0 && slow === 0) return { kind: 'working', work: 'repairing' };
      if (waiting === retrying.length)
        return { kind: 'working', work: 'waiting-for-open-documents' };
      if (slow === retrying.length) return { kind: 'working', work: 'waiting-for-cloud' };
      return { kind: 'working', work: 'retrying' };
    }
    case 'syncing':
    case 'up-to-date':
      return settledStatus(state);
  }
}

export function folderLinkOfCloud(state: CloudFolderState | null): FolderLink {
  if (state === null) return { folder: null };
  return { folder: state.folder, status: cloudStatus(state) };
}

export function folderIndicatorTone(link: FolderLink): FolderIndicatorTone | null {
  if (link.folder === null) return null;
  switch (link.status.kind) {
    case 'in-sync':
    case 'offline':
      return 'quiet';
    case 'working':
      return 'working';
    case 'paused':
    case 'needs-attention':
      return 'warning';
    case 'not-found':
    case 'error':
      return 'danger';
  }
}

export function folderIndicatorFace(
  link: FolderLink,
  noticeWaiting: boolean,
): FolderIndicatorFace | null {
  const tone = folderIndicatorTone(link);
  switch (tone) {
    case null:
      return null;
    case 'quiet':
    case 'working':
      return noticeWaiting ? { kind: 'icon' } : null;
    case 'warning':
    case 'danger':
      return { kind: 'labelled', tone };
  }
}

export const FOLDER_ATTENTION_DELAY_MS = 500;

export interface ShownFolderLink {
  readonly link: LinkedFolder;
  readonly face: FolderIndicatorFace;
}

export interface FolderHeader {
  readonly shown: ShownFolderLink | null;
  readonly waiting: { readonly shown: ShownFolderLink | null; readonly since: number } | null;
}

function statusLook(status: FolderLinkStatus): string {
  switch (status.kind) {
    case 'paused':
      return status.cause === 'review' ? 'review' : 'paused';
    case 'not-found':
      return `not-found ${status.cause}`;
    default:
      return status.kind;
  }
}

function headerLook(shown: ShownFolderLink): string {
  return shown.face.kind === 'icon' ? 'icon' : statusLook(shown.link.status);
}

function looksAlike(a: ShownFolderLink | null, b: ShownFolderLink | null): boolean {
  if (a === null || b === null) return a === b;
  return headerLook(a) === headerLook(b);
}

export function liveFolderHeader(link: FolderLink, noticeWaiting: boolean): ShownFolderLink | null {
  if (link.folder === null) return null;
  const face = folderIndicatorFace(link, noticeWaiting);
  return face === null ? null : { link, face };
}

export function folderHeaderKey(live: ShownFolderLink | null): string {
  return live === null
    ? ''
    : `${live.link.folder}\n${headerLook(live)}\n${statusLook(live.link.status)}`;
}

function holdsInstead(header: FolderHeader, live: ShownFolderLink | null): boolean {
  return live?.face.kind === 'labelled' && !looksAlike(header.shown, live);
}

export function folderHeaderShows(
  header: FolderHeader | null,
  live: ShownFolderLink | null,
): ShownFolderLink | null {
  return header !== null && holdsInstead(header, live) ? header.shown : live;
}

export function nextFolderHeader(
  previous: FolderHeader | null,
  live: ShownFolderLink | null,
  now: number,
): FolderHeader {
  if (previous === null || !holdsInstead(previous, live)) return { shown: live, waiting: null };
  const waiting = previous.waiting;
  const since = waiting !== null && looksAlike(waiting.shown, live) ? waiting.since : now;
  return now - since >= FOLDER_ATTENTION_DELAY_MS
    ? { shown: live, waiting: null }
    : { shown: previous.shown, waiting: { shown: live, since } };
}

export function folderHeaderWakeAt(header: FolderHeader): number | null {
  return header.waiting === null ? null : header.waiting.since + FOLDER_ATTENTION_DELAY_MS;
}

function workLabel(work: FolderLinkWork): string {
  switch (work) {
    case 'connecting':
      return t`Connecting`;
    case 'starting':
      return t`Starting`;
    case 'downloading':
      return t`Downloading`;
    case 'syncing':
      return t`Syncing`;
    case 'settling':
      return t`Waiting for changes to finish`;
    case 'checking':
      return t`Checking the folder`;
    case 'applying':
      return t`Applying reviewed changes`;
    case 'repairing':
      return t`Fixing files`;
    case 'waiting-for-open-documents':
      return t`Waiting for the cloud to open more documents`;
    case 'waiting-for-cloud':
      return t`Waiting for the cloud`;
    case 'retrying':
      return t`Retrying sync`;
  }
}

function notFoundLabel(cause: FolderNotFoundCause): string {
  switch (cause) {
    case 'missing':
      return t`Folder not found`;
    case 'unreadable':
      return t`Folder can't be read`;
    case 'replaced':
      return t`Folder was replaced`;
  }
}

export function folderStatusLabel(status: FolderLinkStatus): string {
  switch (status.kind) {
    case 'in-sync':
      return t`In sync`;
    case 'working':
      return workLabel(status.work);
    case 'offline':
      return t`Offline`;
    case 'paused':
      return status.cause === 'review' ? t`Review changes` : t`Paused`;
    case 'not-found':
      return notFoundLabel(status.cause);
    case 'needs-attention':
      return t`Needs attention`;
    case 'error':
      return t`Folder sync stopped`;
  }
}

export function folderNotFoundExplanation(cause: FolderNotFoundCause): string {
  switch (cause) {
    case 'missing':
      return t`When OpenKnowledge last looked, this brain's folder wasn't at this location. It may have been moved, renamed or deleted, its drive may not be connected, or a different folder may be there now. Nothing syncs, and nothing is deleted in the cloud.`;
    case 'unreadable':
      return t`When OpenKnowledge last looked, it couldn't read this folder. Nothing syncs, and nothing is deleted in the cloud. Check its permissions or reconnect its drive.`;
    case 'replaced':
      return t`When OpenKnowledge last looked, a different folder was at this location. Nothing syncs, and nothing is deleted in the cloud, until you choose what to do.`;
  }
}

export function folderNotFoundNextStep(cause: FolderNotFoundCause): string {
  switch (cause) {
    case 'missing':
    case 'unreadable':
      return t`Check again looks now: if the folder is back, syncing resumes, and if a different folder is there you're asked before it's used. If the folder moved on the same drive, choose Locate folder and pick it, or pick an empty folder to download this brain into.`;
    case 'replaced':
      return t`To keep the original folder, choose Locate folder and pick it, or pick an empty folder to download this brain into. To sync the folder that's there now instead, choose Use this folder; you confirm before anything changes.`;
  }
}
