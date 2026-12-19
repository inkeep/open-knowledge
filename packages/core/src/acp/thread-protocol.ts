import type {
  AvailableCommand,
  ContentBlock,
  PermissionOption,
  PromptCapabilities,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
  StopReason,
  ToolCallUpdate,
} from '@agentclientprotocol/sdk';
import type { ComposeSelection } from '../handoff/prompt-composer.ts';
import { IdempotencyKeySchema } from '../resource-ids.ts';
import {
  isValidPassageNote,
  isValidPassageNoteMentions,
  type PassageNoteMention,
} from './passage-note.ts';

export type ThreadStatus =
  | 'installing'
  | 'spawning'
  | 'ready'
  | 'auth_required'
  | 'authenticating'
  | 'running'
  | 'awaiting_permission'
  | 'exited'
  | 'error';

export {
  FIRST_MESSAGE_DROPPING_STATUSES,
  FIRST_MESSAGE_UNSEEN,
  type FirstMessageFate,
  type FirstMessageState,
  firstMessageSettledBy,
  firstMessageState,
  firstMessageWaiting,
  nextFirstMessageState,
  type SettledFirstMessage,
} from './first-message.ts';

export interface LaunchFirstMessage {
  readonly content: string;
  readonly shownAs?: string;
  readonly attachments?: readonly AttachmentPart[];
}

export function launchFirstMessage(launch: {
  readonly prompt?: string | null;
  readonly titleHint?: string | null;
  readonly attachments?: readonly AttachmentPart[];
}): LaunchFirstMessage | null {
  const content = launch.prompt ?? '';
  const attachments =
    launch.attachments !== undefined && launch.attachments.length > 0 ? launch.attachments : null;
  if (content === '' && attachments === null) return null;
  const shownAs =
    launch.titleHint != null && launch.titleHint.trim() !== '' ? launch.titleHint : undefined;
  return {
    content,
    ...(shownAs === undefined ? {} : { shownAs }),
    ...(attachments === null ? {} : { attachments }),
  };
}

export {
  isValidPassageNote,
  isValidPassageNoteMentions,
  PASSAGE_NOTE_MAX_LENGTH,
  PASSAGE_NOTE_MAX_MENTIONS,
  PASSAGE_NOTE_MAX_NAME_LENGTH,
  type PassageNoteMention,
  passageNoteText,
} from './passage-note.ts';

import {
  type ResolvedNewChatSettings,
  resolvedNewChatSettingsSchema,
  type StaleNewChatSetting,
} from './new-chat-settings/index.ts';

export { ACP_PERMISSION_TIMEOUT_MS, permissionRequestExpired } from './permission-expiry.ts';
export { THREAD_TAB_STATES, type ThreadTabState, threadTabState } from './thread-tab-state.ts';

export type ManagedRuntimeKind = 'node' | 'uv';

export type PiBridgeWriteAction =
  | 'unchanged'
  | 'written'
  | 'refreshed'
  | 'refused-foreign'
  | 'refused-unreadable'
  | 'refused-project-path'
  | 'failed';

export type PiTrustWriteAction =
  | 'already-trusted'
  | 'added'
  | 'skipped'
  | 'refused-unreadable'
  | 'failed';

export const THREAD_REOPEN_OP_TIMEOUT_MS = 90_000;
export const UNCLAIMED_AGENT_LIFETIME_MS = 5 * 60 * 1000;

export type PermissionResolutionReason = 'timeout' | 'cancelled' | 'steered' | 'closed' | 'exited';

export type ThreadConsentDecision = 'granted' | 'declined' | 'timeout' | 'closed';

export type PiBridgeThreadState =
  | 'ready'
  | 'foreign-file'
  | 'unreadable-file'
  | 'project-path-unavailable'
  | 'bridge-failed'
  | 'trust-failed';

export interface ThreadAuthTerminalLaunch {
  executable: string;
  args: string[];
  env: Record<string, string>;
  pathPrepend: string[];
}

export interface ThreadAuthMethod {
  id: string;
  name: string;
  description?: string;
  kind?: string;
  terminalLaunchAvailable?: true;
  incompleteClaudeRuntime?: true;
}

export type ThreadExitCause =
  | 'killed'
  | 'stopped'
  | 'signal'
  | 'out-of-memory'
  | 'command-not-found'
  | 'not-executable'
  | 'missing-module'
  | 'clean'
  | 'unknown';

export interface ThreadExitDiagnosis {
  exitCode: number | null;
  signal: string | null;
  cause: ThreadExitCause;
}

export const THREAD_INSTALL_FAILURE_REASONS = [
  'download-failed',
  'package-unavailable',
  'release-too-new',
  'not-approved',
  'timed-out',
  'checksum-mismatch',
  'archive-unusable',
  'disk-or-permission',
  'runtime-unavailable',
  'recent-failure',
  'installer-error',
] as const;

export type ThreadInstallFailureReason = (typeof THREAD_INSTALL_FAILURE_REASONS)[number];

const KNOWN_INSTALL_FAILURE_REASONS: ReadonlySet<string> = new Set(THREAD_INSTALL_FAILURE_REASONS);

export function isThreadInstallFailureReason(value: unknown): value is ThreadInstallFailureReason {
  return typeof value === 'string' && KNOWN_INSTALL_FAILURE_REASONS.has(value);
}

export const THREAD_SAVED_LOG_FAILURE_REASONS = [
  'disk-full',
  'not-writable',
  'write-failed',
] as const;

export type ThreadSavedLogFailureReason = (typeof THREAD_SAVED_LOG_FAILURE_REASONS)[number];

const KNOWN_SAVED_LOG_FAILURE_REASONS: ReadonlySet<string> = new Set(
  THREAD_SAVED_LOG_FAILURE_REASONS,
);

export function isThreadSavedLogFailureReason(
  value: unknown,
): value is ThreadSavedLogFailureReason {
  return typeof value === 'string' && KNOWN_SAVED_LOG_FAILURE_REASONS.has(value);
}

export interface ThreadSavedLogIssue {
  readonly state: 'not-saving' | 'incomplete';
  readonly reason: ThreadSavedLogFailureReason;
  readonly since: number;
}

export type ThreadFailureDetail = {
  agentMessage?: string;
  machineDetail?: string;
  authMethods?: ThreadAuthMethod[];
  exit?: ThreadExitDiagnosis;
} & (
  | { reason: 'connect'; installReason?: ThreadInstallFailureReason }
  | {
      reason: 'session-setup';
      explanation?: 'windows-runtime-omitted';
      installReason?: never;
    }
  | { reason: 'auth-required' | 'prompt' | 'exited'; installReason?: never }
);

export const THREAD_EXIT_STDERR_WINDOW_LINES = 10;

export function exitStderrWindow(tail: string): string {
  return tail.split('\n').slice(-THREAD_EXIT_STDERR_WINDOW_LINES).join('\n');
}

export interface ThreadAgentInfo {
  id: string;
  name: string;
  iconUrl?: string;
  source: 'registry' | 'custom';
  version?: string;
}

export function isTextishMime(mimeType: string | null): boolean {
  if (mimeType === null) return false;
  if (mimeType.startsWith('text/')) return true;
  return (
    mimeType === 'application/json' ||
    mimeType === 'application/xml' ||
    mimeType === 'application/x-yaml' ||
    mimeType === 'application/yaml' ||
    mimeType === 'application/javascript' ||
    mimeType === 'application/typescript' ||
    mimeType === 'application/toml' ||
    mimeType === 'application/x-sh' ||
    mimeType === 'application/sql'
  );
}

export type AttachmentDropReason =
  | 'image-path-only'
  | 'images-not-supported'
  | 'binary-not-supported'
  | 'path-refused'
  | 'file-unavailable'
  | 'file-read-failed';

export type ThreadAttachmentCapabilities = {
  readonly pathOnly: true;
  readonly maxFrameBytes: number;
  readonly sendAcknowledgements?: true;
  readonly projectFiles?: true;
  readonly submissionScope?: string;
  readonly repeatRefusedAfterDelete?: true;
  readonly earlyStart?: true;
};

export type AttachmentPart =
  | {
      readonly kind: 'path';
      readonly path: string;
      readonly name: string;
      readonly attachmentKind: 'file' | 'folder' | 'image';
      readonly sizeBytes: number;
    }
  | {
      readonly kind: 'file';
      readonly path: string;
      readonly name: string;
    }
  | {
      readonly kind: 'folder';
      readonly path: string;
      readonly name: string;
    }
  | {
      readonly kind: 'project-file';
      readonly path: string;
      readonly name: string;
      readonly open?: true;
    }
  | {
      readonly kind: 'image';
      readonly path?: string;
      readonly data: string;
      readonly mimeType: string;
      readonly name: string;
      readonly sizeBytes?: number;
    }
  | {
      readonly kind: 'blob';
      readonly path?: string;
      readonly data: string;
      readonly textPayload: boolean;
      readonly mimeType: string;
      readonly name: string;
      readonly sizeBytes?: number;
      readonly source?: AttachmentSource;
      readonly note?: string;
      readonly noteMentions?: readonly PassageNoteMention[];
    };

export const THREAD_DOCUMENT_PATH = 'docName';

export interface AttachmentSource {
  readonly [THREAD_DOCUMENT_PATH]: string;
  readonly selection: ComposeSelection;
}

export interface QueuedMessage {
  id: string;
  content: string;
  shownAs?: string;
  attachments?: readonly AttachmentPart[];
  resendOfSeq?: number;
  ts: number;
  held?: boolean;
}

export interface SteerMessage {
  content: string;
  shownAs?: string;
  attachments?: readonly AttachmentPart[];
  resendOfSeq?: number;
  ts: number;
}

export type SteerMode = 'into-turn' | 'stop-and-send';

export interface ThreadInfo {
  threadId: string;
  attachmentDraftId?: string;
  agent: ThreadAgentInfo;
  title: string;
  status: ThreadStatus;
  createdAt: number;
  lastActivityAt: number;
  promptCapabilities?: PromptCapabilities | null;
  steerMode?: SteerMode;
  modes?: SessionModeState | null;
  configOptions?: SessionConfigOption[] | null;
  availableCommands?: AvailableCommand[] | null;
  lastSeq: number;
  archived?: boolean;
  resumable?: boolean;
  queue?: QueuedMessage[];
  steer?: SteerMessage;
  stalledSince?: number;
  signInOutput?: string[];
  commentThreadId?: string;
  savedLog?: ThreadSavedLogIssue;
  contextWindow?: number;
  newChatSettingsStale?: StaleNewChatSetting[];
}

export type ThreadEvent =
  | {
      kind: 'attachment_dropped';
      attachmentKind: AttachmentPart['kind'];
      reason: AttachmentDropReason;
      ts: number;
    }
  | {
      kind: 'user_message';
      content: string;
      shownAs?: string;
      attachments?: readonly AttachmentPart[];
      resendOfSeq?: number;
      beforeReady?: true;
      ts: number;
    }
  | { kind: 'session_update'; update: SessionUpdate; ts: number }
  | {
      kind: 'permission_request';
      requestId: string;
      toolCall: ToolCallUpdate;
      options: PermissionOption[];
      ts: number;
    }
  | {
      kind: 'permission_resolved';
      requestId: string;
      optionId: string | null;
      auto: boolean;
      reason?: PermissionResolutionReason;
      ts: number;
    }
  | { kind: 'turn_started'; ts: number }
  | { kind: 'turn_ended'; stopReason: StopReason; ts: number }
  | {
      kind: 'status';
      status: ThreadStatus;
      detail?: string;
      failure?: ThreadFailureDetail;
      ts: number;
    }
  | { kind: 'title_changed'; title: string; ts: number }
  | { kind: 'agent_stderr'; line: string; ts: number }
  | {
      kind: 'binary_consent_request';
      requestId: string;
      agentName: string;
      version: string;
      archive: string;
      ts: number;
    }
  | {
      kind: 'binary_consent_resolved';
      requestId: string;
      decision: ThreadConsentDecision;
      ts: number;
    }
  | {
      kind: 'runtime_consent_request';
      requestId: string;
      runtime: ManagedRuntimeKind;
      displayName: string;
      provides: string;
      version: string;
      approxSizeMB: number;
      sourceHost: string;
      agentName: string;
      reason?: 'missing' | 'broken' | 'damaged';
      ts: number;
    }
  | {
      kind: 'runtime_consent_resolved';
      requestId: string;
      decision: ThreadConsentDecision;
      ts: number;
    }
  | {
      kind: 'pi_bridge_consent_request';
      requestId: string;
      agentName: string;
      bridgePath: string;
      cwd: string;
      otherExtensions?: readonly string[];
      ts: number;
    }
  | {
      kind: 'pi_bridge_consent_resolved';
      requestId: string;
      decision: ThreadConsentDecision;
      ts: number;
    }
  | {
      kind: 'project_trust_consent_request';
      requestId: string;
      agentName: string;
      brainId: string;
      brainName: string;
      found: readonly string[];
      complete: boolean;
      ts: number;
    }
  | {
      kind: 'project_trust_consent_resolved';
      requestId: string;
      decision: ThreadConsentDecision;
      saved?: true;
      ts: number;
    }
  | {
      kind: 'pi_bridge_status';
      requestId?: string;
      state: PiBridgeThreadState;
      bridgePath: string;
      bridge?: PiBridgeWriteAction;
      trust?: PiTrustWriteAction;
      detail?: string;
      ts: number;
    }
  | {
      kind: 'runtime_install_progress';
      runtime: ManagedRuntimeKind;
      phase: 'downloading' | 'verifying' | 'extracting';
      receivedBytes?: number;
      totalBytes?: number;
      ts: number;
    }
  | {
      kind: 'terminal_created';
      terminalId: string;
      command: string;
      args: string[];
      ts: number;
    }
  | {
      kind: 'terminal_output';
      terminalId: string;
      chunk: string;
      ts: number;
    }
  | {
      kind: 'terminal_exit';
      terminalId: string;
      exitCode: number | null;
      signal: string | null;
      ts: number;
    };

export function isChatAttachmentDraftId(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    // oxlint-disable-next-line ok/no-raw-uuid-validator -- a chat attachment draft ID is a token the desktop mints for one upload, never a Cloud resource
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}

export interface ThreadClickLead {
  readonly msToCreateCall: number;
  readonly msToCreateFrame: number;
}

export type ThreadEarlyStart = 'claimed' | 'missed';

export type ThreadClientFrame =
  | {
      op: 'create';
      reqId: string;
      submissionId?: string;
      clickLead?: ThreadClickLead;
      attachmentDraftId?: string;
      agent: { source: 'registry' | 'custom'; id: string };
      prompt?: string;
      attachments?: readonly AttachmentPart[];
      [THREAD_DOCUMENT_PATH]?: string;
      commentThreadId?: string;
      titleHint?: string;
      newChatSettings?: ResolvedNewChatSettings;
    }
  | { op: 'subscribe'; threadId: string; sinceSeq?: number }
  | { op: 'unsubscribe'; threadId: string }
  | {
      op: 'prompt';
      threadId: string;
      reqId: string;
      content: string;
      shownAs?: string;
      attachments?: readonly AttachmentPart[];
      resendOfSeq?: number;
    }
  | {
      op: 'steer';
      threadId: string;
      reqId: string;
      content: string;
      attachments?: readonly AttachmentPart[];
    }
  | {
      op: 'queue_edit';
      threadId: string;
      id: string;
      content: string;
      reqId?: string;
    }
  | {
      op: 'queue_hold';
      threadId: string;
      id: string;
      held: boolean;
      pause?: 'edit';
    }
  | {
      op: 'queue_remove';
      threadId: string;
      id: string;
    }
  | {
      op: 'queue_send_now';
      threadId: string;
      id: string;
    }
  | {
      op: 'permission_response';
      threadId: string;
      requestId: string;
      outcome: { kind: 'selected'; optionId: string } | { kind: 'cancelled' };
    }
  | { op: 'cancel'; threadId: string }
  | {
      op: 'binary_consent_response';
      threadId: string;
      requestId: string;
      outcome: { kind: 'granted' } | { kind: 'declined' };
    }
  | {
      op: 'runtime_consent_response';
      threadId: string;
      requestId: string;
      outcome: { kind: 'granted' } | { kind: 'declined' };
    }
  | {
      op: 'pi_bridge_consent_response';
      threadId: string;
      requestId: string;
      outcome: { kind: 'granted' } | { kind: 'declined' };
    }
  | {
      op: 'project_trust_consent_response';
      threadId: string;
      requestId: string;
      outcome: { kind: 'granted' } | { kind: 'declined' };
    }
  | { op: 'set_mode'; threadId: string; modeId: string; reqId?: string }
  | {
      op: 'set_config_option';
      threadId: string;
      configId: string;
      value: string | boolean;
      reqId?: string;
    }
  | { op: 'close'; threadId: string }
  | {
      op: 'rename';
      threadId: string;
      title: string;
    }
  | {
      op: 'resume';
      threadId: string;
      reqId: string;
      clickLead?: ThreadClickLead;
      prompt?: string;
      attachments?: readonly AttachmentPart[];
    }
  | {
      op: 'retry';
      threadId: string;
      reqId: string;
    }
  | {
      op: 'terminal_auth_launch';
      threadId: string;
      reqId: string;
      methodId: string;
    }
  | {
      op: 'authenticate';
      threadId: string;
      reqId: string;
      methodId: string;
    }
  | {
      op: 'delete';
      threadId: string;
    }
  | { op: 'list' }
  | {
      op: 'intent';
      agent: { source: 'registry' | 'custom'; id: string };
      attachmentDraftId?: string;
      newChatSettings?: ResolvedNewChatSettings;
    }
  | { op: 'intent_withdraw' };

export type ThreadServerFrame =
  | { op: 'message_accepted'; reqId: string }
  | { op: 'created'; reqId: string; info: ThreadInfo; earlyStart?: ThreadEarlyStart }
  | { op: 'resumed'; reqId: string; info: ThreadInfo }
  | { op: 'retried'; reqId: string; info: ThreadInfo }
  | { op: 'terminal_auth_launch_ready'; reqId: string; launch: ThreadAuthTerminalLaunch }
  | { op: 'authenticated'; reqId: string; info: ThreadInfo }
  | { op: 'subscribed'; threadId: string; fromSeq: number; info: ThreadInfo }
  | { op: 'event'; threadId: string; seq: number; event: ThreadEvent }
  | {
      op: 'events';
      threadId: string;
      fromSeq: number;
      events: ThreadEvent[];
    }
  | {
      op: 'queue_edited';
      reqId: string;
      threadId: string;
    }
  | { op: 'configured'; reqId: string; threadId: string; applied: boolean }
  | { op: 'info'; info: ThreadInfo }
  | { op: 'threads'; threads: ThreadInfo[]; attachmentCapabilities?: ThreadAttachmentCapabilities }
  | ({ op: 'error'; message: string; reqId?: string; threadId?: string } & (
      | { code: 'not-ready'; reason?: ThreadRefusalReason; installReason?: never }
      | { code: 'install-failed'; installReason?: ThreadInstallFailureReason; reason?: never }
      | {
          code: Exclude<ThreadErrorCode, 'not-ready' | 'install-failed'>;
          reason?: never;
          installReason?: never;
        }
    ));

export type ThreadErrorCode =
  | 'bad-frame'
  | 'unknown-thread'
  | 'unknown-agent'
  | 'capacity'
  | 'spawn-failed'
  | 'install-failed'
  | 'agent-error'
  | 'not-ready'
  | 'resume-unsupported'
  | 'agent-exited'
  | 'internal';

export const THREAD_REFUSAL_REASONS = [
  'closing',
  'archived',
  'not-archived',
  'resuming',
  'retrying',
  'signing-in',
  'no-session',
  'not-failed',
  'not-awaiting-sign-in',
  'queue-full',
  'closed-during-operation',
  'restarted-during-sign-in',
] as const;

export type ThreadRefusalReason = (typeof THREAD_REFUSAL_REASONS)[number];

const KNOWN_REFUSAL_REASONS: ReadonlySet<string> = new Set(THREAD_REFUSAL_REASONS);

export function isThreadRefusalReason(value: unknown): value is ThreadRefusalReason {
  return typeof value === 'string' && KNOWN_REFUSAL_REASONS.has(value);
}

const CLIENT_OPS = {
  create: true,
  subscribe: true,
  unsubscribe: true,
  prompt: true,
  steer: true,
  queue_edit: true,
  queue_hold: true,
  queue_remove: true,
  queue_send_now: true,
  permission_response: true,
  runtime_consent_response: true,
  binary_consent_response: true,
  pi_bridge_consent_response: true,
  project_trust_consent_response: true,
  cancel: true,
  set_mode: true,
  set_config_option: true,
  close: true,
  rename: true,
  resume: true,
  retry: true,
  terminal_auth_launch: true,
  authenticate: true,
  delete: true,
  list: true,
  intent: true,
  intent_withdraw: true,
} as const satisfies Record<ThreadClientFrame['op'], true>;

function isValidAttachmentPartArray(value: unknown): value is readonly AttachmentPart[] {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  for (const part of value) {
    if (typeof part !== 'object' || part === null) return false;
    const p = part as Record<string, unknown>;
    if (p.path !== undefined && typeof p.path !== 'string') return false;
    if (p.kind === 'path') {
      if (typeof p.path !== 'string' || p.path === '' || typeof p.name !== 'string') return false;
      if (
        p.attachmentKind !== 'file' &&
        p.attachmentKind !== 'folder' &&
        p.attachmentKind !== 'image'
      )
        return false;
      if (!isNonNegativeSafeInteger(p.sizeBytes)) return false;
    } else if (p.kind === 'file' || p.kind === 'folder') {
      if (typeof p.path !== 'string' || typeof p.name !== 'string') return false;
    } else if (p.kind === 'project-file') {
      if (typeof p.path !== 'string' || p.path === '' || typeof p.name !== 'string') return false;
      if (p.open !== undefined && p.open !== true) return false;
    } else if (p.kind === 'image') {
      if (
        typeof p.data !== 'string' ||
        typeof p.mimeType !== 'string' ||
        typeof p.name !== 'string'
      )
        return false;
      if (p.sizeBytes !== undefined && typeof p.sizeBytes !== 'number') return false;
    } else if (p.kind === 'blob') {
      if (
        typeof p.data !== 'string' ||
        typeof p.textPayload !== 'boolean' ||
        typeof p.mimeType !== 'string' ||
        typeof p.name !== 'string'
      ) {
        return false;
      }
      if (p.sizeBytes !== undefined && typeof p.sizeBytes !== 'number') return false;
      if (
        p.source !== undefined &&
        (p.textPayload !== true || !isValidAttachmentSource(p.source))
      ) {
        return false;
      }
      if (p.note !== undefined && (p.source === undefined || !isValidPassageNote(p.note))) {
        return false;
      }
      if (
        p.noteMentions !== undefined &&
        (p.note === undefined || !isValidPassageNoteMentions(p.noteMentions))
      ) {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

function isValidAttachmentSource(value: unknown): value is AttachmentSource {
  if (typeof value !== 'object' || value === null) return false;
  const source = value as Record<string, unknown>;
  if (typeof source[THREAD_DOCUMENT_PATH] !== 'string' || source[THREAD_DOCUMENT_PATH] === '')
    return false;
  if (typeof source.selection !== 'object' || source.selection === null) return false;
  const selection = source.selection as Record<string, unknown>;
  switch (selection.kind) {
    case 'inline':
    case 'anchor':
      return typeof selection.markdown === 'string';
    case 'lines': {
      const { startLine, endLine } = selection;
      return (
        typeof startLine === 'number' &&
        typeof endLine === 'number' &&
        Number.isInteger(startLine) &&
        Number.isInteger(endLine) &&
        startLine >= 1 &&
        startLine <= endLine
      );
    }
    default:
      return false;
  }
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isAgentRef(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const agent = value as Record<string, unknown>;
  return (
    (agent.source === 'registry' || agent.source === 'custom') &&
    typeof agent.id === 'string' &&
    agent.id !== ''
  );
}

function readThreadClickLead(value: unknown): ThreadClickLead | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { msToCreateCall, msToCreateFrame } = value as Record<string, unknown>;
  return isNonNegativeSafeInteger(msToCreateCall) && isNonNegativeSafeInteger(msToCreateFrame)
    ? { msToCreateCall, msToCreateFrame }
    : undefined;
}

function keepReadableClickLead(frame: Record<string, unknown>): void {
  if (frame.clickLead === undefined) return;
  const clickLead = readThreadClickLead(frame.clickLead);
  if (clickLead === undefined) Reflect.deleteProperty(frame, 'clickLead');
  else frame.clickLead = clickLead;
}

export function parseThreadClientFrame(raw: string): ThreadClientFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const frame = value as Record<string, unknown>;
  if (typeof frame.op !== 'string' || !Object.hasOwn(CLIENT_OPS, frame.op)) return null;
  const str = (k: string): boolean => typeof frame[k] === 'string' && frame[k] !== '';
  switch (frame.op) {
    case 'create': {
      if (!str('reqId')) return null;
      if (!isAgentRef(frame.agent)) return null;
      if (frame.prompt !== undefined && typeof frame.prompt !== 'string') return null;
      if (
        frame.submissionId !== undefined &&
        !IdempotencyKeySchema.safeParse(frame.submissionId).success
      )
        return null;
      if (
        frame.attachmentDraftId !== undefined &&
        !isChatAttachmentDraftId(frame.attachmentDraftId)
      )
        return null;
      if (
        frame[THREAD_DOCUMENT_PATH] !== undefined &&
        typeof frame[THREAD_DOCUMENT_PATH] !== 'string'
      )
        return null;
      if (frame.titleHint !== undefined && typeof frame.titleHint !== 'string') return null;
      if (frame.commentThreadId !== undefined && !str('commentThreadId')) return null;
      if (!isValidAttachmentPartArray(frame.attachments)) return null;
      if (
        frame.newChatSettings !== undefined &&
        !resolvedNewChatSettingsSchema.safeParse(frame.newChatSettings).success
      )
        return null;
      keepReadableClickLead(frame);
      return frame as unknown as ThreadClientFrame;
    }
    case 'subscribe':
      if (!str('threadId')) return null;
      if (frame.sinceSeq !== undefined && typeof frame.sinceSeq !== 'number') return null;
      return frame as unknown as ThreadClientFrame;
    case 'prompt':
      if (!str('threadId') || !str('reqId') || typeof frame.content !== 'string') return null;
      if (frame.shownAs !== undefined && typeof frame.shownAs !== 'string') return null;
      if (!isValidAttachmentPartArray(frame.attachments)) return null;
      if (frame.resendOfSeq !== undefined && !isNonNegativeSafeInteger(frame.resendOfSeq))
        return null;
      return frame as unknown as ThreadClientFrame;
    case 'steer': {
      if (!str('threadId') || !str('reqId')) return null;
      if (typeof frame.content !== 'string') return null;
      if (!isValidAttachmentPartArray(frame.attachments)) return null;
      const hasAttachments = Array.isArray(frame.attachments) && frame.attachments.length > 0;
      if (frame.content === '' && !hasAttachments) return null;
      return frame as unknown as ThreadClientFrame;
    }
    case 'queue_edit':
      if (!str('threadId') || !str('id') || !str('content')) return null;
      if (frame.reqId !== undefined && !str('reqId')) return null;
      return frame as unknown as ThreadClientFrame;
    case 'queue_hold':
      if (!str('threadId') || !str('id') || typeof frame.held !== 'boolean') return null;
      if (frame.pause !== undefined && frame.pause !== 'edit') return null;
      return frame as unknown as ThreadClientFrame;
    case 'queue_remove':
    case 'queue_send_now':
      if (!str('threadId') || !str('id')) return null;
      return frame as unknown as ThreadClientFrame;
    case 'permission_response': {
      if (!str('threadId') || !str('requestId')) return null;
      const outcome = frame.outcome as Record<string, unknown> | undefined;
      if (typeof outcome !== 'object' || outcome === null) return null;
      if (outcome.kind === 'selected') {
        if (typeof outcome.optionId !== 'string' || outcome.optionId === '') return null;
      } else if (outcome.kind !== 'cancelled') {
        return null;
      }
      return frame as unknown as ThreadClientFrame;
    }
    case 'binary_consent_response':
    case 'runtime_consent_response': {
      if (!str('threadId') || !str('requestId')) return null;
      const outcome = frame.outcome as Record<string, unknown> | undefined;
      if (typeof outcome !== 'object' || outcome === null) return null;
      if (outcome.kind !== 'granted' && outcome.kind !== 'declined') return null;
      return frame as unknown as ThreadClientFrame;
    }
    case 'pi_bridge_consent_response':
    case 'project_trust_consent_response': {
      if (!str('threadId') || !str('requestId')) return null;
      const outcome = frame.outcome as Record<string, unknown> | undefined;
      if (typeof outcome !== 'object' || outcome === null) return null;
      if (outcome.kind !== 'granted' && outcome.kind !== 'declined') return null;
      return frame as unknown as ThreadClientFrame;
    }
    case 'set_mode':
      if (!str('threadId') || !str('modeId')) return null;
      if (frame.reqId !== undefined && !str('reqId')) return null;
      return frame as unknown as ThreadClientFrame;
    case 'rename':
      if (!str('threadId') || !str('title')) return null;
      return frame as unknown as ThreadClientFrame;
    case 'set_config_option':
      if (!str('threadId') || !str('configId')) return null;
      if (typeof frame.value !== 'string' && typeof frame.value !== 'boolean') return null;
      if (frame.value === '') return null;
      if (frame.reqId !== undefined && !str('reqId')) return null;
      return frame as unknown as ThreadClientFrame;
    case 'resume':
      if (!str('threadId') || !str('reqId')) return null;
      if (frame.prompt !== undefined && typeof frame.prompt !== 'string') return null;
      if (!isValidAttachmentPartArray(frame.attachments)) return null;
      keepReadableClickLead(frame);
      return frame as unknown as ThreadClientFrame;
    case 'retry':
      if (!str('threadId') || !str('reqId')) return null;
      return frame as unknown as ThreadClientFrame;
    case 'terminal_auth_launch':
      if (!str('threadId') || !str('reqId') || !str('methodId')) return null;
      return frame as unknown as ThreadClientFrame;
    case 'authenticate':
      if (!str('threadId') || !str('reqId') || !str('methodId')) return null;
      return frame as unknown as ThreadClientFrame;
    case 'unsubscribe':
    case 'cancel':
    case 'close':
    case 'delete':
      if (!str('threadId')) return null;
      return frame as unknown as ThreadClientFrame;
    case 'list':
    case 'intent_withdraw':
      return frame as unknown as ThreadClientFrame;
    case 'intent': {
      if (!isAgentRef(frame.agent)) return null;
      if (
        frame.attachmentDraftId !== undefined &&
        !isChatAttachmentDraftId(frame.attachmentDraftId)
      )
        return null;
      if (
        frame.newChatSettings !== undefined &&
        !resolvedNewChatSettingsSchema.safeParse(frame.newChatSettings).success
      )
        return null;
      return frame as unknown as ThreadClientFrame;
    }
    default:
      return null;
  }
}

export type {
  AvailableCommand,
  ContentBlock,
  PermissionOption,
  PromptCapabilities,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
  StopReason,
  ToolCallUpdate,
};
