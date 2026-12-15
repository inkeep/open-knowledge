import { type CloudFolderPauseReason, orderCloudFolderHolds } from '../../desktop-bridge.ts';
import type { BrainServerStartFailureKind } from '../control/brain-server.ts';
import { BACKGROUND_COPY, backgroundCopy, counted } from '../presentation/copy.ts';
import type {
  LocalStartFailure,
  MenuFolderSync,
  MenuMcpState,
  MenuModel,
  MenuServingState,
} from './model.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function relativeTime(at: number, now: number): string {
  const elapsed = Math.max(0, now - at);
  if (elapsed < MINUTE) return 'just now';
  if (elapsed < HOUR)
    return backgroundCopy('minutesAgo', { minutes: Math.floor(elapsed / MINUTE) });
  if (elapsed < DAY) return backgroundCopy('hoursAgo', { hours: Math.floor(elapsed / HOUR) });
  return backgroundCopy('daysAgo', { days: Math.floor(elapsed / DAY) });
}

export function agentIsActive(lastSeen: number, now: number): boolean {
  return now - lastSeen < MINUTE;
}

export function agentRecency(lastSeen: number, now: number): string {
  return agentIsActive(lastSeen, now) ? BACKGROUND_COPY.activeNow : relativeTime(lastSeen, now);
}

export function servingText(serving: MenuServingState): string {
  switch (serving) {
    case 'running':
      return 'In use';
    case 'starting':
      return 'Starting';
    case 'crashed':
      return 'Stopped unexpectedly';
    case 'idle':
    case 'stopped':
      return 'Ready';
  }
}

export const LOCAL_START_FAILED_STATUS = 'Couldn’t open';

const LOCAL_START_FAILED_GENERIC = 'OpenKnowledge couldn’t start it. Open it to try again.';

const LOCAL_START_FAILURE_SHOWN = {
  'other-channel-holder': 'message',
  'stale-lock-holder': 'message',
  'older-server-stopping': null,
  'start-timeout': 'generic',
  'project-database-missing': 'message',
  'project-folder-copy': 'message',
  'project-open-elsewhere': 'message',
  'project-open-refused': 'message',
  'project-not-found': 'message',
  'project-folder-missing': 'message',
  'project-folder-changed': 'message',
  'project-converted': 'message',
  'crash-loop': null,
  'spawn-error': 'generic',
  canceled: null,
  'holder-changed': 'message',
  'holder-stop-refused': 'message',
} as const satisfies Record<BrainServerStartFailureKind, 'message' | 'generic' | null>;

export function localStartProblem(failure: LocalStartFailure): string | null {
  switch (LOCAL_START_FAILURE_SHOWN[failure.kind]) {
    case 'message':
      return failure.message;
    case 'generic':
      return LOCAL_START_FAILED_GENERIC;
    case null:
      return null;
  }
}

function pauseText(reason: CloudFolderPauseReason | null): string {
  switch (reason) {
    case null:
      return 'Paused';
    case 'signed-out':
    case 'auth':
      return 'Sign in to continue';
    case 'locked':
      return 'Another OpenKnowledge process is using this folder';
    case 'folder-missing':
      return 'Folder not found; locate it to continue';
    case 'cap':
      return 'Too many documents for a local folder';
    case 'disk-full':
      return 'Free up disk space to continue';
    case 'crashed':
      return 'Sync stopped unexpectedly';
    case 'host-too-old':
      return 'Update OpenKnowledge to keep syncing';
    case 'sync-state-outdated':
      return 'Needs a fresh copy from the cloud';
    case 'sync-state-damaged':
      return 'Sync records are damaged';
  }
}

function holdText(kind: string, sync: MenuFolderSync): string {
  switch (kind) {
    case 'binding-disabled':
      return 'Folder still linked but paused; choose Stop syncing, then this folder again';
    case 'state-repair-needed':
      return 'Sync state needs repair';
    case 'root-missing':
      return 'Folder not found; locate it to continue';
    case 'root-replaced':
      return 'Folder was replaced; choose a folder to continue';
    case 'access-unavailable':
      return sync.requiresEditAccess
        ? 'Folder sync needs edit access'
        : 'Access to this brain is unavailable';
    case 'protocol-upgrade-required':
      return 'Update OpenKnowledge to keep syncing';
    case 'submodule-unsupported':
      return 'Git submodules in this folder are not supported';
    case 'git-unverified':
      return 'Git repositories could not be checked';
    case 'branch-selection-required':
      return 'Sync the checked-out branch instead to resume';
    case 'branch-mismatch':
      return 'A repository is on a different branch';
    case 'outcome-checking':
      return 'Checking whether earlier changes were applied';
    case 'batch-interrupted':
      return 'Applying changes paused; check folder sync status';
    case 'bulk-review-required':
      return 'Changes are waiting for review';
    default:
      return 'Paused';
  }
}

function heldText(sync: MenuFolderSync): string | null {
  const holds = orderCloudFolderHolds((sync.holds ?? []).map((kind) => ({ kind })));
  const lead = holds[0];
  if (lead === undefined) return null;
  const leadText =
    lead.kind === 'state-repair-needed' && sync.pauseReason === 'host-too-old'
      ? pauseText('host-too-old')
      : lead.kind === 'outcome-checking' && sync.registrationPending === true
        ? 'Waiting for the cloud to register changes'
        : holdText(lead.kind, sync);
  const others = holds.length - 1;
  return others === 0 ? leadText : `${leadText} (+${others} more)`;
}

const RETRYING_TEXT = 'Trying again on its own';

function withHeldFiles(sync: MenuFolderSync, progress: string): string {
  const held = sync.stuck?.length ?? 0;
  return held === 0
    ? progress
    : backgroundCopy('rowLine', {
        label: progress,
        detail: `${counted(held, 'file', 'files')} not synced`,
      });
}

export function syncText(sync: MenuFolderSync | null, now: number): string {
  if (sync === null) return 'Cloud only';
  switch (sync.phase) {
    case 'needs-attention':
      return 'Needs attention';
    case 'error':
      return sync.retrying === true ? RETRYING_TEXT : 'Needs attention';
    case 'offline':
      return sync.pending > 0 ? `${sync.pending} edits waiting to upload` : 'Offline';
    case 'paused':
      if (sync.connecting === true)
        return sync.registrationPending === true
          ? 'Waiting for the cloud to register changes'
          : 'Connecting';
      return (
        heldText(sync) ??
        (sync.retrying === true
          ? backgroundCopy('rowLine', { label: pauseText(sync.pauseReason), detail: RETRYING_TEXT })
          : pauseText(sync.pauseReason))
      );
    case 'repairing':
      return 'Repairing';
    case 'syncing':
    case 'downloading':
      return withHeldFiles(sync, sync.pending > 0 ? `Syncing ${sync.pending} files` : 'Syncing');
    case 'up-to-date':
      return sync.lastSyncedAt === null
        ? 'In sync'
        : `In sync · last synced ${relativeTime(sync.lastSyncedAt, now)}`;
    case 'starting':
      return 'Starting';
  }
}

export function machineName(platform: string): string {
  return platform === 'darwin' ? 'this Mac' : 'this computer';
}

function brainCount(count: number): string {
  return counted(count, 'brain', 'brains');
}

function mcpText(state: MenuMcpState): string {
  return state === 'ready' ? 'MCP server ready' : 'MCP port in use';
}

function countsSummary(model: MenuModel, machine: string): string {
  const agents = model.agents.length;
  const agentText =
    agents === 0 ? 'no active agents' : `${agents} active ${agents === 1 ? 'agent' : 'agents'}`;
  const local = model.local.length;
  switch (model.cloud.reach) {
    case 'offline':
      return `Offline · brains on ${machine} still work · ${agentText}`;
    case 'unknown':
      return `Agents can use ${brainCount(local)} on ${machine} · checking Cloud · ${agentText}`;
    case 'unavailable':
      return `Agents can use ${brainCount(local)} on ${machine} · Cloud brains could not be listed · retrying · ${agentText}`;
    case 'signed-out':
      return `Agents can use ${brainCount(local)} on ${machine} · sign in to use Cloud brains · ${agentText}`;
    case 'online':
      return `Agents can use ${brainCount(local + model.cloud.projects.length)} · ${agentText}`;
  }
}

export function reachSummary(model: MenuModel, machine = 'this Mac'): string {
  const counts = countsSummary(model, machine);
  return model.mcp === undefined
    ? counts
    : `${mcpText(model.mcp.state)} · ${counts.charAt(0).toLowerCase()}${counts.slice(1)}`;
}
