/**
 * Server-hosted ACP threads: one spawned agent subprocess per thread, bridged to clients over
 * `/collab/thread`. Markdown writes reuse `AgentSessionManager` sessions keyed by `acp-<uuid>`, so
 * each edit lands under a per-session frozen origin (precedent #per-session-actor-identity) in the `agent-*` namespace.
 */

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  methods as acpMethods,
  type ClientConnection,
  type ContentBlock,
  type InitializeResponse,
  type McpServer,
  type McpServerStdio,
  type PermissionOption,
  PROTOCOL_VERSION,
  type PromptCapabilities,
  type PromptResponse,
  RequestError,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
  type SessionUpdate,
  type SetSessionConfigOptionResponse,
  type StopReason,
  type ToolCallUpdate,
  type ToolKind,
  type WriteTextFileResponse,
} from '@agentclientprotocol/sdk';
import {
  agentIdForAcpAgent,
  CONNECTION_TYPE_HEADER,
  changedBlockRange,
  currentMcpServerName,
  displayNameFromClientName,
  type EditorId,
  type HostSnapshot,
  LOCAL_MCP_SERVER_NAME_IN_CLOUD_CHATS,
  OK_AGENT_NAME_ENV,
  OK_CONNECTION_ID_ENV,
  OK_HOSTED_AGENT_ENV,
  OK_THREAD_ID_ENV,
  OkCliCommand,
  presenceMarkOf,
  threadAgentSessionId,
} from '@inkeep/openknowledge-core';
import type { ResolvedNewChatSettings } from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type {
  AttachmentPart,
  PermissionResolutionReason,
  PiBridgeThreadState,
  PiBridgeWriteAction,
  PiTrustWriteAction,
  QueuedMessage,
  SteerMessage,
  ThreadAuthTerminalLaunch,
  ThreadClickLead,
  ThreadConsentDecision,
  ThreadEarlyStart,
  ThreadEvent,
  ThreadFailureDetail,
  ThreadInfo,
  ThreadInstallFailureReason,
  ThreadServerFrame,
  ThreadStatus,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  ACP_PERMISSION_TIMEOUT_MS,
  FIRST_MESSAGE_DROPPING_STATUSES,
  isChatAttachmentDraftId,
  launchFirstMessage,
  THREAD_REOPEN_OP_TIMEOUT_MS,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  acpReportedToolIdentity,
  asRecord,
  openKnowledgeServerTool,
} from '@inkeep/openknowledge-core/acp/tool-call-input';
import { acpRegistryAgentName } from '@inkeep/openknowledge-core/agent-registry';
import {
  LOOPBACK_VIA_SANDBOX_PROXY_ENV,
  LOOPBACK_VIA_SANDBOX_PROXY_MODES,
} from '@inkeep/openknowledge-core/cloud-token-client';
import {
  currentDesktopProduct,
  DESKTOP_PRODUCTS,
  PROTECTED_DESKTOP_PRODUCTS,
} from '@inkeep/openknowledge-core/constants/product';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { openKnowledgeUploadsDir } from '@inkeep/openknowledge-core/server';
import { sessionWriterId, toBroadcasterKey } from '../agent-id.ts';
import { validateAgentId } from '../agent-id-validation.ts';
import type { AgentPresenceBroadcaster } from '../agent-presence.ts';
import { observeReadiness } from '../agent-registry-gate.ts';
import {
  type AgentSessionManager,
  agentWriteLossDetect,
  applyAgentMarkdownWrite,
  snapshotBlocks,
} from '../agent-sessions.ts';
import { REFUSAL_OUTCOMES } from '../agent-write-outcome.ts';
import { BrainOpenRefusal } from '../brain-open-refusal.ts';
import { isEditableTextDoc, isExcalidrawDoc, isMermaidDoc } from '../cc1-broadcast.ts';
import {
  CONCURRENT_OVERWRITE_REFUSED_DETAIL,
  CONCURRENT_OVERWRITE_REFUSED_TYPE,
  CONCURRENT_OVERWRITE_RETRY_AFTER_SECONDS,
  ConcurrentOverwriteRefusedError,
  logConcurrentOverwriteRefusal,
} from '../concurrent-overwrite-refused-error.ts';
import { isSupportedDocFile } from '../doc-extensions.ts';
import { tracedMkdir, tracedWriteFile } from '../fs-traced.ts';
import { resolveOnPath } from '../git-preflight.ts';
import type { LocalApiDispatch } from '../http/local-api-dispatch.ts';
import { writerPresenceKey } from '../identity/writer-presence-key.ts';
import type { PinoLogger } from '../logger.ts';
import { MCP_SESSION_ID_HEADER, MCP_SESSION_NAME_HEADER } from '../mcp/agent-identity.ts';
import {
  agentAccessCategory,
  agentAccessNothingSent,
} from '../mcp/brain/federated/agent-access-diagnostics.ts';
import { BRAIN_MCP_PATH } from '../mcp/brain/shared/contract.ts';
import type { WriteAdmission } from '../mutation-gate.ts';
import { publishAgentFlash } from '../storage/agent-write-flash.ts';
import { RUNTIME_VERSION } from '../version-constants.ts';
import type { AgentFileClaims } from './agent-file-claims.ts';
import {
  type AgentSession,
  afterEarlierUpdates,
  type HandshakeDeadline,
  HandshakeTimeoutError,
  HandshakeWindowSpentError,
  isAuthRequiredError,
  type OpenedSession,
  type SessionOpenFailure,
  type SessionOpenResult,
  type SessionOpenTarget,
  SessionPrepWindowSpentError,
  type SessionUnsupportedCause,
  savedSessionMethod,
  settleAfterEarlierUpdates,
  settleWithin,
  spawnAgentSession,
  type TerminalCleanupWait,
} from './agent-session.ts';
import {
  type AcquisitionPolicy,
  AgentStart,
  type BoundLaunch,
  type BrainAccess,
  type HostPreparation,
  preLaunchBudgetMs,
  type SessionInputs,
  type StagedBrainSkill,
  type StartedAgent,
} from './agent-start.ts';
import { isWithin } from './archive.ts';
import { buildPromptBlocks } from './attachment-blocks.ts';
import { BRAIN_SKILL_ENTRY } from './brain-skill-staging.ts';
import { ACQUISITION_DETAIL_MAX_CHARS, redactDiagnostic } from './diagnostics.ts';
import {
  type AcpDocumentWriter,
  acpWriteFailure,
  acpWriter,
  writeDocumentThroughRoute,
} from './document-write.ts';
import { boundSessionUpdateForLog, coalesceChunkInto } from './event-log-bounds.ts';
import { exitFailureDetail } from './exit-diagnosis.ts';
import { FirstMessages } from './first-message.ts';
import {
  AgentLaunchError,
  agentSpawnPath,
  claudeCliWarmUpsSettled,
  downloadFailureReason,
  isAgentInstallFailure,
  LauncherArgumentError,
  type ResolvedLaunch,
  withAgentCliEnv,
} from './launch.ts';
import { isAcpLaunchFailureReason, recordAcpLaunchFailure } from './launch-failure-log.ts';
import {
  type CloudMcpCheck,
  LaunchPreparation,
  type ManagedRuntimeNeed,
  type PreparedLaunch,
  RuntimeConsentRefusedError,
} from './launch-preparation.ts';
import {
  describeRuntime,
  type EnsureRuntimeOptions,
  ensureManagedRuntime,
  type ManagedRuntime,
  type ManagedRuntimeKind,
  RuntimeDownloadError,
} from './managed-runtime.ts';
import { CODEX_SANDBOX_MODE, withCodexNetworkAccess } from './model-discovery/codex-context.ts';
import {
  type AgentCapabilities,
  agentCapabilities,
  largestContextWindow,
  staleNewChatSettings,
} from './new-chat-settings/index.ts';
import { type OpenKind, OpenTimeline, type SettledOpen } from './open-timeline.ts';
import {
  isCodexMcpApproval,
  sandboxEscalatingAgent,
  type ToolCallEvidence,
} from './permissions.ts';
import { ACP_AGENT_EDITOR_IDS, type AcpRegistry, type RegistryAgent } from './registry.ts';
import {
  requestSteering,
  type SteeringOutcome,
  type SteerRoute,
  steerRouteFor,
} from './steer-route.ts';
import { type TerminalAuthBase, terminalAuthLaunch, threadAuthMethods } from './terminal-auth.ts';
import { AcpTerminalSet } from './terminals.ts';
import {
  closedDuring,
  NO_LIVE_SESSION,
  queueFull,
  RESTARTED_DURING_SIGN_IN,
  refuseThreadCommand,
  type ThreadCommand,
  type ThreadPhase,
  type ThreadRefusal,
  type ThreadRestart,
} from './thread-command-state.ts';
import { ThreadOpError, ThreadRefusalError } from './thread-op-error.ts';
import {
  acpThreadStoreRoots,
  type PersistedThreadMeta,
  ThreadPersistenceStore,
  userMessageDigest,
} from './thread-persistence.ts';
import type { ThreadSavedLogFailure, ThreadSavedLogStateKind } from './thread-saved-log-machine.ts';
import {
  ACP_THREAD_STATUS_RULES,
  type AcpThreadStatusTrigger,
  stepAcpThreadStatus,
} from './thread-status-state.ts';
import { clampThreadTitle, deriveThreadTitle } from './thread-title.ts';
import {
  stepThreadTurn,
  THREAD_TURN_IDLE,
  THREAD_TURN_TRANSITIONS,
  type ThreadTurnEvent,
  type ThreadTurnResult,
  type ThreadTurnState,
  type TurnRequestId,
  type TurnStop,
  turnCancelRequested,
  type UndeliveredSteerHome,
  undeliveredSteerHome,
} from './thread-turn-machine.ts';
import { reportAcpTransition } from './transition-telemetry.ts';
import {
  type AgentIntent,
  EarlyAgent,
  type EarlyStartMiss,
  FAILED_EARLY_START,
  UNCLAIMED_AGENT_LIFETIME_MS,
  type UnclaimedStopReason,
} from './unclaimed-agent.ts';

export const MAX_ACP_THREADS = 8;
export const MAX_QUEUED_PROMPTS = 20;
const EVENT_LOG_LIMIT = 5_000;
const DEFAULT_IDLE_REAP_MS = 60 * 60 * 1000;
const REAP_SWEEP_MS = 5 * 60 * 1000;
const CONSENT_TIMEOUT_MS = 5 * 60 * 1000;

type PermissionTeardownReason = Exclude<PermissionResolutionReason, 'timeout'>;

const BLOCKING_CONSENT_TIMEOUT_MS = Math.floor(THREAD_REOPEN_OP_TIMEOUT_MS / 2);
const RUNTIME_PROGRESS_THROTTLE_MS = 400;
const KILL_GRACE_MS = 5_000;
const DESTROY_KILL_GRACE_MS = 2_000;
const EVENT_FLUSH_MS = 25;
const REPLAY_CHUNK_SIZE = 512;
const DEFAULT_UNWATCHED_TURN_CANCEL_MS = 10 * 60 * 1000;
const DEFAULT_UNWATCHED_TURN_KILL_MS = 20 * 60 * 1000;
const DEFAULT_STEER_STALL_MS = 10_000;
const DEFAULT_TURN_STALL_MS = 3 * 60 * 1000;
const DEFAULT_RESUMED_TURN_QUIET_MS = 5_000;
const DEFAULT_AUTHENTICATE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 90 * 1000;
const DEFAULT_RETRY_REPLY_WITHIN_MS = THREAD_REOPEN_OP_TIMEOUT_MS - 10_000;
const STDERR_TAIL_LINES = 40;
const CRASH_REPORT_STATUSES: ReadonlySet<ThreadStatus> = new Set([
  'ready',
  'auth_required',
  'authenticating',
]);
const SIGN_IN_OUTPUT_LINES = 6;
const RESUME_REPLAY_QUIESCENCE_MS = 300;
const RESUME_REPLAY_MAX_WAIT_MS = 3_000;
const RESUME_STALL_AFTER_WINDOW_MS = THREAD_REOPEN_OP_TIMEOUT_MS - DEFAULT_RETRY_REPLY_WITHIN_MS;
const CONCURRENT_OVERWRITE_REFUSED_CODE = -32009;
type SavedSessionSettings = Pick<ThreadInfo, 'modes' | 'configOptions'>;
interface SessionSettings {
  readonly configOptions: Readonly<Record<string, string | boolean>>;
  readonly mode?: string;
  readonly defaultMode?: string;
  readonly stateUnknown?: { readonly configOptions: boolean; readonly mode: boolean };
}

export const ACP_ENVIRONMENT_NOTE =
  'Note on your environment: you are running inside the OpenKnowledge app, ' +
  'connected over ACP (Agent Client Protocol) — not inside your own terminal app. ' +
  "Your host CLI's terminal UI is not present, so its built-in slash commands " +
  '(such as /tasks or /bashes) and keyboard shortcuts (such as Ctrl+O) do not ' +
  'exist here; never recommend them. The only slash commands available to the ' +
  'user are the ones you advertise over ACP.';

export interface BrainSkillNoteInput {
  skillPath: string;
  inline?: boolean;
}

export function buildEnvironmentNote(skill: BrainSkillNoteInput | null): string {
  if (skill === null) return ACP_ENVIRONMENT_NOTE;
  const name = basename(dirname(skill.skillPath));
  const pointer =
    skill.inline === true
      ? 'This brain uses OpenKnowledge. Its agent skill (SKILL.md) is attached to this message. ' +
        'Follow it before editing any markdown here; it overrides generic markdown habits. ' +
        `If you already have the \`${name}\` skill loaded, skip it.`
      : `This brain uses OpenKnowledge. Its agent skill is at \`${skill.skillPath}\`. ` +
        'Read it before editing any markdown here; it overrides generic markdown habits, ' +
        'and you may read its `references/` files by path when it points to them. ' +
        `If you already have the \`${name}\` skill loaded, skip the read.`;
  return `${ACP_ENVIRONMENT_NOTE}\n\n${pointer}`;
}

const INLINE_SKILL_AGENT_IDS: ReadonlySet<string> = new Set(['gemini']);

export function deliversSkillInline(agentRef: {
  source: 'registry' | 'custom';
  id: string;
}): boolean {
  return agentRef.source === 'registry' && INLINE_SKILL_AGENT_IDS.has(agentRef.id);
}

export function inlineSkillBlock(
  skillPath: string,
  text: string,
  capabilities: PromptCapabilities | null | undefined,
): ContentBlock {
  if (capabilities?.embeddedContext !== true) {
    return {
      type: 'text',
      text: `\n\n--- OpenKnowledge skill: ${BRAIN_SKILL_ENTRY} ---\n${text}\n--- End skill ---`,
    };
  }
  return {
    type: 'resource',
    resource: { uri: pathToFileURL(skillPath).href, text, mimeType: 'text/markdown' },
  };
}

const CREATE_SUBMISSION_WINDOW_MS = 10 * 60 * 1000;

interface CreateThreadParams {
  agent: { source: 'registry' | 'custom'; id: string };
  submissionId?: string;
  clickLead?: ThreadClickLead;
  prompt?: string;
  attachmentDraftId?: string;
  attachments?: readonly AttachmentPart[];
  documentPath?: string;
  commentThreadId?: string;
  titleHint?: string;
  newChatSettings?: ResolvedNewChatSettings;
}

type CreateSubmission =
  | { readonly starting: Promise<ThreadInfo> }
  | { readonly threadId: string; readonly answeredAt: number };

function submissionExpired(submission: CreateSubmission): boolean {
  return (
    'answeredAt' in submission &&
    submission.answeredAt < performance.now() - CREATE_SUBMISSION_WINDOW_MS
  );
}

export { ThreadOpError, ThreadRefusalError };

class AuthenticateTimeoutError extends Error {
  constructor() {
    super('authenticate timed out');
    this.name = 'AuthenticateTimeoutError';
  }
}

class PromptCancelledBeforeDispatchError extends Error {
  constructor() {
    super('prompt build cancelled before dispatch');
    this.name = 'PromptCancelledBeforeDispatchError';
  }
}

function threadRestartedDuringSignIn(): ThreadRefusalError {
  return new ThreadRefusalError(RESTARTED_DURING_SIGN_IN);
}

function noLiveSession(): ThreadRefusalError {
  return new ThreadRefusalError(NO_LIVE_SESSION);
}

function threadClosedDuring(operation: 'resume' | 'retry' | 'sign-in'): ThreadRefusalError {
  return new ThreadRefusalError(closedDuring(operation));
}

type Subscriber = (frame: ThreadServerFrame) => void;

type DroppedParts = Awaited<ReturnType<typeof buildPromptBlocks>>['dropped'];

interface PendingConsent {
  resolve: (decision: ThreadConsentDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

const LAUNCH_WARMUP_STOP_GRACE_MS = 2_000;

function registryAgentsByRecentUse(threads: Iterable<ThreadRecord>): string[] {
  const lastUse = new Map<string, number>();
  for (const t of threads) {
    if (t.agentRef.source !== 'registry') continue;
    lastUse.set(t.agentRef.id, Math.max(lastUse.get(t.agentRef.id) ?? 0, t.info.lastActivityAt));
  }
  return [...lastUse.entries()].sort(([, a], [, b]) => b - a).map(([id]) => id);
}

interface LaunchTicket {
  readonly openKind: OpenKind;
  readonly openTimeline: OpenTimeline;
  settledLog: { readonly launchKind: ResolvedLaunch['kind'] | undefined } | null;
  readonly prepared: PreparedLaunch;
  readonly cloudMcpCheck: Promise<CloudMcpCheck> | null;
  replyBy: number | null;
  timedOut: boolean;
}

interface ThreadRecord {
  info: ThreadInfo;
  unclaimed: boolean;
  documentPath?: string;
  agentRef: { source: 'registry' | 'custom'; id: string };
  cwd: string;
  attachmentDraftId?: string;
  additionalDirectories?: string[];
  agent: AgentSession | null;
  terminalAuthBase: TerminalAuthBase | null;
  sessionId: string | null;
  sessionBeforeRestart: {
    sessionId: string | null;
    resumable: ThreadInfo['resumable'];
  } | null;
  agentSessionId: string;
  events: ThreadEvent[];
  baseSeq: number;
  userMessageDigests: Map<number, string>;
  logResolved: boolean;
  logResolution: Promise<void> | null;
  archivedPicks: Promise<void>;
  agentStopping: Promise<void>;
  openTurnOnDisk: { lastTs: number | null } | null;
  restart: ThreadRestart;
  cwdBeforeResume: string | null;
  settingsBeforeResume: SavedSessionSettings | null;
  authInFlight: boolean;
  launchTicket: LaunchTicket | null;
  suppressUpdates: boolean;
  lastSuppressedAt: number;
  subscribers: Set<Subscriber>;
  pendingPermissions: Map<
    string,
    {
      resolve: (response: RequestPermissionResponse) => void;
      timer: ReturnType<typeof setTimeout>;
      offeredOptionIds: ReadonlySet<string>;
    }
  >;
  reportedToolCalls: Map<string, ToolCallEvidence>;
  toolCallReportWaiters: Map<string, Array<() => void>>;
  pendingRuntimeConsent: Map<string, PendingConsent>;
  pendingBinaryConsent: Map<string, PendingConsent>;
  pendingPiBridgeConsent: Map<string, PendingConsent>;
  pendingProjectTrustConsent: Map<string, PendingConsent>;
  projectConfig: ProjectConfigMode | null;
  piBridgeDeclined: boolean;
  lastPiBridgeStatus: PiBridgeThreadState | null;
  stderrTail: string[];
  drainStderr: (() => Promise<void>) | null;
  authStderr: string[] | null;
  turn: ThreadTurnState;
  turnSince: number;
  steerStallTimer: ReturnType<typeof setTimeout> | null;
  steerWire: Promise<void>;
  unansweredSteers: Map<TurnRequestId, () => void>;
  returnedSteers: Map<string, ReturnedSteer>;
  editHolds: Set<string>;
  stallTimer: ReturnType<typeof setTimeout> | null;
  resumedTurn: TurnRequestId | null;
  resumedQuietTimer: ReturnType<typeof setTimeout> | null;
  openToolCalls: Map<string, ToolKind | null>;
  agentActivityAt: number;
  unwatchedSince: number | null;
  pendingBroadcast: ThreadEvent[];
  pendingBroadcastFromSeq: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  statusSince: number;
  hadUserMessage: boolean;
  untitledTitle: string;
  titleHint?: string;
  newChatSettings?: ResolvedNewChatSettings;
  hostedMarker: OkMcpHostedMarker;
  envNotePending: boolean;
  envFingerprint: string | null;
  routeFailures: RouteFailure[];
  openKnowledgeToolCalls: Set<string>;
  projectSkill: StagedBrainSkill | null;
  cloudMcp: McpServerStdio | null;
  agentCli: AgentBrainCli | undefined;
}

export interface HarnessManagedMcpEntryHit {
  editorId: EditorId;
  scope: 'project' | 'user';
  configPath: string;
}

export type PiAcpBridgeProbe = {
  cwd: string;
  bridgePath: string;
  trustPath: string;
} & (
  | { project: 'unavailable'; error: string }
  | {
      project: 'ready';
      canonicalCwd: string;
      bridge: 'absent' | 'own-current' | 'own-stale' | 'foreign' | 'unreadable';
      trust: 'trusted' | 'untrusted' | 'unreadable';
      bridgeLoadable: boolean;
      otherExtensions: readonly string[];
    }
);

export interface ProjectConfigCheck {
  readonly brainId: string;
  readonly brainName: string;
  readonly found: readonly string[];
  readonly complete: boolean;
  readonly saved?: 'trusted' | 'declined';
  readonly safeMode: () => Promise<ProjectConfigSafeMode>;
}

export interface ProjectConfigSafeMode {
  readonly claudePluginDir: string | null;
}

type ProjectConfigMode =
  | { readonly kind: 'full' }
  | ({ readonly kind: 'safe' } & ProjectConfigSafeMode);

export interface PiAcpBridgeEnsureResult {
  ok: boolean;
  bridgePath: string;
  bridge: PiBridgeWriteAction;
  trust: PiTrustWriteAction;
  error?: string;
}

type PiBridgeOutcome = 'loadable' | 'unavailable' | 'unknown';

function isPiBridgeAgent(agentRef: { source: 'registry' | 'custom'; id: string }): boolean {
  return agentRef.source === 'registry' && ACP_AGENT_EDITOR_IDS[agentRef.id] === 'pi';
}

interface AcpThreadManagerCommonOptions {
  contentDir: string;
  writeAdmission?: WriteAdmission;
  legacyCwds?: readonly string[];
  threadOwner?: string;
  threadCwdRoots?: readonly string[];
  localDir: string;
  testAgentsFile?: string;
  globalDir: string | null;
  registry: AcpRegistry;
  environmentNote?: (
    threadId: string,
    agentId: string,
    route: AgentBrainRoute,
    hostedMarker: OkMcpHostedMarker,
  ) => string | undefined;
  cloudDivergenceNote?: string;
  projectSkillReminder?: (
    threadId: string,
    agent: { source: 'registry' | 'custom'; id: string },
  ) => string | null;
  onThreadCreate?: (
    agent: { source: 'registry' | 'custom'; id: string },
    threadId: string,
    resumedFrom?: string,
  ) => string | undefined | Promise<string | undefined>;
  onSessionEnd?: (threadId: string, cwd: string) => void | Promise<void>;
  onChatOpened?: () => void;
  onThreadsChanged?: () => void;
  agentPresenceBroadcaster?: AgentPresenceBroadcaster | null;
  presenceOwner?: string;
  isExcludedPath: (relPath: string) => boolean;
  isIgnoredPath: (relPosix: string) => boolean;
  getServerUrl?: () => string;
  getMcpHttp?: () => Promise<{
    readonly url: string;
    readonly headers: readonly { readonly name: string; readonly value: string }[];
  } | null>;
  getMcpStdioCommand?: () => OpenKnowledgeMcpStdioCommand | null | undefined;
  resolveCloudMcp?: () => Promise<McpServerStdio | null>;
  threadIdEnv?: boolean;
  okProjectMcp?: (agentId: string) => boolean;
  agentCli?: AgentBrainCli;
  probeHarnessManagedMcpEntry?: (
    editorId: EditorId,
    cwd: string,
  ) => HarnessManagedMcpEntryHit | null | Promise<HarnessManagedMcpEntryHit | null>;
  probePiAcpBridge?: (cwd: string) => PiAcpBridgeProbe | Promise<PiAcpBridgeProbe>;
  checkProjectConfig?: (input: {
    readonly threadId: string;
    readonly agent: { source: 'registry' | 'custom'; id: string };
    readonly cwd: string;
  }) => Promise<ProjectConfigCheck | null>;
  hostSnapshot?: () => Promise<HostSnapshot>;
  ensurePiAcpBridge?: (
    cwd: string,
    approvedCanonicalCwd: string,
  ) => PiAcpBridgeEnsureResult | Promise<PiAcpBridgeEnsureResult>;
  runtimeInstall?: {
    root?: string;
    fetchImpl?: typeof fetch;
    downloadTiming?: EnsureRuntimeOptions['downloadTiming'];
  };
  resolveLoginShellPath?: () => Promise<string | null>;
  warmAgentLaunches?: boolean;
  agentCapabilities?: (agentId: string) => AgentCapabilities;
  openClock?: () => number;
  onOpenSettled?: (open: SettledOpen) => void;
  projectSkillSourceDir?: string | null;
  terminalAuthAvailable?: boolean;
  log: PinoLogger;
  maxThreads?: number;
  unclaimedAgentLifetimeMs?: number;
  idleReapMs?: number;
  steerStallMs?: number;
  authenticateTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  retryReplyWithinMs?: number;
  unwatchedTurnCancelMs?: number;
  unwatchedTurnKillMs?: number;
  turnStallMs?: number;
  resumedTurnQuietMs?: number;
  agentFileClaims?: AgentFileClaims;
  permissionTimeoutMs?: number;
}

type AcpBrainDocumentWrites =
  | { readonly localApi?: LocalApiDispatch; readonly writeDocument?: never }
  | { readonly writeDocument: AcpDocumentWriter; readonly localApi?: never };

type AcpBrainThreadManagerOptions = AcpBrainThreadManagerFields & AcpBrainDocumentWrites;

interface AcpBrainThreadManagerFields {
  readonly attachmentSources: 'project';
  readonly sessionManager?: AgentSessionManager;
  readonly hostFileAccess?: boolean;
  readonly resolveEmbed?: (basename: string, sourcePath: string) => string | null;
  readonly readDocText?: (path: DocumentPath) => Promise<string | null>;
  readonly createMissingDocument?: (
    path: DocumentPath,
    writer: AcpPageWriter,
  ) => Promise<DocumentPath>;
}

export interface AcpPageWriter {
  readonly actor: string;
  readonly session: string;
  readonly threadId: string;
  readonly agentId: string;
}

interface AcpEmbeddedThreadManagerOptions {
  readonly attachmentSources: 'embedded';
  readonly hostFileAccess: false;
  readonly sessionManager?: never;
  readonly resolveEmbed?: never;
  readonly localApi?: never;
  readonly writeDocument?: never;
  readonly readDocText?: never;
  readonly createMissingDocument?: never;
}

export type AcpThreadManagerOptions = AcpThreadManagerCommonOptions &
  (AcpBrainThreadManagerOptions | AcpEmbeddedThreadManagerOptions);

export interface OpenKnowledgeMcpStdioCommand {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export function buildOpenKnowledgeMcpStdioCommand(
  localOpCliArgs: readonly string[] | undefined,
  port: number,
  deps?: {
    resolveCommand?: (name: string) => string | null;
    log?: PinoLogger;
    env?: Readonly<Record<string, string | undefined>>;
  },
): OpenKnowledgeMcpStdioCommand {
  const server = OkCliCommand.resolve({
    host: localOpCliArgs === undefined ? undefined : { cliArgs: localOpCliArgs },
    ...(deps?.env === undefined ? {} : { env: deps.env }),
  }).stdioServer(['mcp', '--port', String(port)]);
  const { command, args } = server;
  const channel = Object.keys(server.env).length > 0 ? { env: server.env } : {};
  if (command.includes('/') || command.includes('\\')) return { command, args, ...channel };
  const resolved = (deps?.resolveCommand ?? ((name) => resolveOnPath(name, agentSpawnPath())))(
    command,
  );
  if (resolved === null) {
    deps?.log?.warn(
      { command },
      '[acp-threads] OpenKnowledge MCP stdio command did not resolve on PATH — injecting the bare name, which fails for harnesses that spawn MCP children under a minimal PATH',
    );
    return { command, args, ...channel };
  }
  return { command: resolved, args, ...channel };
}

const BRAIN_CLI_DEFAULT_MODES: Readonly<Record<string, string>> = {
  'codex-acp': CODEX_SANDBOX_MODE,
};

export interface AgentCliSandboxAccess {
  readonly wholeHosts: readonly string[];
  scopedHosts(threadId: string): Promise<readonly string[]>;
  threadEnv(threadId: string): Promise<Readonly<Record<string, string>>>;
}

export type AgentBrainRoute = 'cli' | 'mcp';

export function preferredRoute(t: {
  agentCli: AgentBrainCli | undefined;
  agentRef: { source: 'registry' | 'custom'; id: string };
}): AgentBrainRoute {
  if (t.agentCli === undefined || currentDesktopProduct() === DESKTOP_PRODUCTS.oss) return 'mcp';
  if (!sandboxEscalatingAgent(t.agentRef.id)) return 'cli';
  return t.agentCli.sandboxAccess !== undefined && t.agentRef.source === 'registry' ? 'cli' : 'mcp';
}

export interface AgentBrainCli {
  readonly binDir: string;
  readonly pin: Readonly<Record<string, string>>;
  readonly sandboxAccess?: AgentCliSandboxAccess;
}

function registryAgent(agentRef: { source: 'registry' | 'custom'; id: string }, id: string) {
  return agentRef.source === 'registry' && agentRef.id === id;
}

const OWN_MCP_SERVERS = PROTECTED_DESKTOP_PRODUCTS.flatMap((product) =>
  [product.mcpServerName, ...product.retiredMcpServerNames].map((serverName) => ({ serverName })),
);

export async function agentCliSessionMeta(
  agentRef: { source: 'registry' | 'custom'; id: string },
  cli: AgentBrainCli | undefined,
  threadId: string,
): Promise<{ _meta?: Record<string, unknown> }> {
  if (cli?.sandboxAccess === undefined || !registryAgent(agentRef, 'claude-acp')) return {};
  const allowedDomains = await cli.sandboxAccess.scopedHosts(threadId);
  return {
    _meta: {
      claudeCode: {
        options: {
          settings: {
            deniedMcpServers:
              preferredRoute({ agentCli: cli, agentRef }) === 'mcp'
                ? OWN_MCP_SERVERS.filter(({ serverName }) => serverName !== currentMcpServerName())
                : OWN_MCP_SERVERS,
            ...(allowedDomains.length === 0
              ? {}
              : { sandbox: { network: { allowedDomains: [...allowedDomains] } } }),
          },
        },
      },
    },
  };
}

export function withProjectConfigMode(
  meta: { _meta?: Record<string, unknown> },
  agentRef: { source: 'registry' | 'custom'; id: string },
  mode: ProjectConfigMode | null,
): { _meta?: Record<string, unknown> } {
  if (mode?.kind !== 'safe' || !registryAgent(agentRef, 'claude-acp')) return meta;
  const claudeCode = (meta._meta?.claudeCode ?? {}) as { options?: Record<string, unknown> };
  return {
    _meta: {
      ...meta._meta,
      claudeCode: {
        ...claudeCode,
        options: {
          ...claudeCode.options,
          settingSources: ['user'],
          ...(mode.claudePluginDir === null
            ? {}
            : { plugins: [{ type: 'local', path: mode.claudePluginDir }] }),
        },
      },
    },
  };
}

export function withAgentCliSandboxLaunchEnv(
  env: Record<string, string>,
  agentRef: { source: 'registry' | 'custom'; id: string },
  cli: AgentBrainCli | undefined,
): Record<string, string> {
  if (cli?.sandboxAccess === undefined) return env;
  if (registryAgent(agentRef, 'claude-acp'))
    return { ...env, [LOOPBACK_VIA_SANDBOX_PROXY_ENV]: LOOPBACK_VIA_SANDBOX_PROXY_MODES.claude };
  if (registryAgent(agentRef, 'codex-acp'))
    return {
      ...withCodexNetworkAccess(env, cli.sandboxAccess.wholeHosts),
      [LOOPBACK_VIA_SANDBOX_PROXY_ENV]: LOOPBACK_VIA_SANDBOX_PROXY_MODES.codex,
    };
  return env;
}

function desktopChatMcpHeaders(record: {
  readonly agentRef: { source: 'registry' | 'custom'; id: string };
  readonly info: { readonly threadId: string };
}): { name: string; value: string }[] {
  const agentName = desktopChatAgentName(record.agentRef);
  return [
    { name: CONNECTION_TYPE_HEADER, value: 'desktop_acp_mcp' },
    ...(agentName === null ? [] : [{ name: MCP_SESSION_NAME_HEADER, value: agentName }]),
    { name: MCP_SESSION_ID_HEADER, value: record.info.threadId },
  ];
}

export function threadConnectionEnv(threadId: string): Record<string, string> {
  const connectionId = validateAgentId(threadId);
  return connectionId === null ? {} : { [OK_CONNECTION_ID_ENV]: connectionId };
}

function desktopChatAgentName(agentRef: {
  source: 'registry' | 'custom';
  id: string;
}): string | null {
  const editorId = agentRef.source === 'registry' ? ACP_AGENT_EDITOR_IDS[agentRef.id] : undefined;
  return validateAgentId(editorId === 'claude' ? 'claude-code' : (editorId ?? agentRef.id));
}

function desktopChatEntryEnv(record: {
  readonly agentRef: { source: 'registry' | 'custom'; id: string };
  readonly info: { readonly threadId: string };
}): { name: string; value: string }[] {
  const agentName = desktopChatAgentName(record.agentRef);
  return [
    { name: OK_HOSTED_AGENT_ENV, value: '1' },
    ...Object.entries(threadConnectionEnv(record.info.threadId)).map(([name, value]) => ({
      name,
      value,
    })),
    ...(agentName === null ? [] : [{ name: OK_AGENT_NAME_ENV, value: agentName }]),
  ];
}

export function agentCliEnvFor(
  cli: AgentBrainCli,
  agentRef: { source: 'registry' | 'custom'; id: string },
  threadId: string,
): { binDir: string; vars: Record<string, string> } {
  const agentName = desktopChatAgentName(agentRef);
  return {
    binDir: cli.binDir,
    vars: {
      ...cli.pin,
      ...(agentName === null ? {} : { [OK_AGENT_NAME_ENV]: agentName }),
      ...threadConnectionEnv(threadId),
    },
  };
}

export type OkMcpHostedMarker = 'http-header' | 'stdio-entry-env' | 'unknown' | 'none' | 'withheld';

function agentVersionKey(agent: RegistryAgent): string {
  return `${agent.id}@${agent.version}`;
}

export class AcpThreadManager {
  private readonly opts: AcpThreadManagerOptions;
  private readonly threads = new Map<string, ThreadRecord>();
  private readonly projectTrust = new Map<string, 'granted' | 'declined'>();
  readonly submissionScope = crypto.randomUUID();
  private readonly createSubmissions = new Map<string, CreateSubmission>();
  private readonly closes = new Map<string, Promise<void>>();
  private readonly deletes = new Map<string, Promise<unknown>>();
  private readonly reapTimer: ReturnType<typeof setInterval>;
  private readonly maxThreads: number;
  private readonly idleReapMs: number;
  private readonly steerStallMs: number;
  private turnRequests = 0;
  private readonly authenticateTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly retryReplyWithinMs: number;
  private readonly openClock: () => number;
  private readonly unwatchedTurnCancelMs: number;
  private readonly unwatchedTurnKillMs: number;
  private readonly turnStallMs: number;
  private readonly resumedTurnQuietMs: number;
  private contentRealDir: string | undefined;
  private readonly promptedAgents = new WeakSet<AgentSession>();
  private readonly permissionTimeoutMs: number;
  private readonly persistence: ThreadPersistenceStore;
  private readonly launches: LaunchPreparation;
  private readonly agentStart: AgentStart<ThreadRecord, LaunchTicket>;
  private readonly early: EarlyAgent<ThreadRecord>;
  private readonly intentsInCheck = new WeakMap<object, AgentIntent>();
  private readonly openingPlaces = new Set<symbol>();
  private roomChanged = Promise.withResolvers<void>();
  private readonly earlyStarts = new WeakMap<ThreadInfo, ThreadEarlyStart>();
  private destroyed = false;
  private initialized = false;
  private launchWarmup: Promise<void> | null = null;
  private stopWatchingNewVersions: (() => void) | null = null;
  private readonly agentsBeingKeptCurrent = new Set<string>();
  private readonly firstMessages: FirstMessages<ThreadRecord>;

  constructor(opts: AcpThreadManagerOptions) {
    this.opts = opts;
    this.launches = new LaunchPreparation(opts);
    this.agentStart = new AgentStart<ThreadRecord, LaunchTicket>({
      installs: this.launches.installs,
      log: opts.log,
      capabilities: opts.agentCapabilities ?? agentCapabilities,
      initializeRequest: {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: 'openknowledge', title: 'OpenKnowledge', version: RUNTIME_VERSION },
        clientCapabilities: {
          fs: {
            readTextFile: opts.hostFileAccess !== false,
            writeTextFile: opts.hostFileAccess !== false,
          },
          terminal: true,
          ...(opts.terminalAuthAvailable === true ? { auth: { terminal: true } } : {}),
          session: { configOptions: { boolean: {} } },
        },
      },
      chats: {
        prepareHost: (record, ticket) => this.prepareHost(record, ticket),
        bindLaunch: (record, launch, access, loginShellPath) =>
          this.bindLaunch(record, launch, access, loginShellPath),
        sessionInputs: (record, ticket) => this.startSessionInputs(record, ticket),
        spawn: (record, launch, terminals, muted) =>
          this.spawnAgent(record, launch, terminals, muted),
        transition: (record, trigger) => this.transition(record, trigger),
        emitInfo: (record) => this.emitInfo(record),
        requestBinaryConsent: (record, version, archive, budgetMs) =>
          this.requestBinaryConsent(record, version, archive, budgetMs),
        provideRuntime: (record, ticket, runtimeKind, reason, budgetMs) =>
          this.provideConsentedRuntime(record, ticket, runtimeKind, reason, budgetMs),
        discardFailedLaunch: (record) => this.discardFailedLaunch(record),
        abandonTimedOutLaunch: (record, ticket) => this.abandonTimedOutLaunch(record, ticket),
      },
    });
    this.early = new EarlyAgent<ThreadRecord>({
      lifetimeMs: opts.unclaimedAgentLifetimeMs ?? UNCLAIMED_AGENT_LIFETIME_MS,
      host: {
        open: (intent, threadId, opened) => this.openThread(intent, { threadId, opened }),
        discard: (record, reason, placeFreed) => this.discardUnclaimed(record, reason, placeFreed),
        applySettings: (record, settings) => this.applyHeldSettings(record, settings),
        live: (record) => !record.closed && !this.destroyed,
        outdated: (record) => this.launches.outdated(record.info.agent),
        placeFree: (excludingThreadId) => this.placeFree(excludingThreadId),
        roomChanged: () => this.wakeRoomWaiters(),
        log: opts.log,
      },
    });
    this.firstMessages = new FirstMessages<ThreadRecord>({
      showBeforeReady: (t, message) => {
        const { content, attachments, shownAs } = message;
        this.appendEvent(t, {
          ...userMessageEvent(content, attachments, shownAs),
          beforeReady: true,
        });
        this.flushBroadcast(t);
        return t.info.lastSeq;
      },
      echo: (t, message) => {
        this.echoUserMessage(t, message.content, message.attachments, message.shownAs);
        this.flushBroadcast(t);
        return t.info.lastSeq;
      },
      noteSent: (t, message, seq) => {
        const { content, attachments, shownAs } = message;
        this.noteUserMessage(t, content, shownAs);
        t.userMessageDigests.set(
          seq,
          userMessageDigest(userMessageEvent(content, attachments, shownAs)),
        );
      },
      dispatch: (t, message) => this.dispatchPrompt(t, message, { echo: false }),
      forgetTitleHint: (t) => {
        t.titleHint = undefined;
      },
      showStatus: (t) => {
        this.appendEvent(t, { kind: 'status', status: t.info.status, ts: Date.now() });
        this.flushBroadcast(t);
      },
      log: opts.log,
    });
    this.maxThreads = opts.maxThreads ?? MAX_ACP_THREADS;
    this.idleReapMs = opts.idleReapMs ?? DEFAULT_IDLE_REAP_MS;
    this.steerStallMs = opts.steerStallMs ?? DEFAULT_STEER_STALL_MS;
    this.authenticateTimeoutMs = opts.authenticateTimeoutMs ?? DEFAULT_AUTHENTICATE_TIMEOUT_MS;
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.retryReplyWithinMs = opts.retryReplyWithinMs ?? DEFAULT_RETRY_REPLY_WITHIN_MS;
    this.openClock = opts.openClock ?? (() => performance.now());
    this.unwatchedTurnCancelMs = opts.unwatchedTurnCancelMs ?? DEFAULT_UNWATCHED_TURN_CANCEL_MS;
    this.unwatchedTurnKillMs = opts.unwatchedTurnKillMs ?? DEFAULT_UNWATCHED_TURN_KILL_MS;
    this.turnStallMs = opts.turnStallMs ?? DEFAULT_TURN_STALL_MS;
    this.resumedTurnQuietMs = opts.resumedTurnQuietMs ?? DEFAULT_RESUMED_TURN_QUIET_MS;
    this.permissionTimeoutMs = opts.permissionTimeoutMs ?? ACP_PERMISSION_TIMEOUT_MS;
    const [primaryDir, legacyDir = null] = acpThreadStoreRoots(opts.globalDir, opts.localDir);
    this.persistence = new ThreadPersistenceStore({
      primaryDir,
      legacyDir,
      cwd: opts.globalDir !== null ? opts.contentDir : null,
      legacyCwds: opts.legacyCwds,
      owner: opts.threadOwner,
      cwdRoots: opts.threadCwdRoots,
      log: opts.log,
      onSavedLogBroken: (threadId, failure) => this.markSavedLogBroken(threadId, failure),
    });
    this.reapTimer = setInterval(() => this.reapIdleThreads(), REAP_SWEEP_MS);
    this.reapTimer.unref?.();
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    void this.launches.loginShellPath().catch(() => {});
    await this.persistence.init();
    const metas = await this.persistence.scan();
    for (const meta of metas) {
      const threadId = meta.info.threadId;
      if (this.threads.has(threadId)) continue;
      this.threads.set(threadId, rehydratedRecord(meta, this.opts.globalDir));
    }
    if (metas.length > 0) {
      this.opts.log.info({ count: metas.length }, '[acp-threads] rehydrated archived threads');
    }
    if (this.opts.warmAgentLaunches === true) {
      this.queueLaunchWarmup(async () => {
        const usedAgentIds = registryAgentsByRecentUse(this.threads.values());
        if (usedAgentIds.length === 0) return;
        const { agents: catalog } = await this.opts.registry.getCatalog();
        await this.warmAgentLaunches(
          usedAgentIds.flatMap((id) => catalog.filter((agent) => agent.id === id)),
        );
      });
      this.stopWatchingNewVersions = this.opts.registry.onNewVersions((agents) =>
        this.keepAgentsCurrent(agents),
      );
    }
  }

  listThreads(): ThreadInfo[] {
    return [...this.threads.values()].map((t) => ({ ...t.info }));
  }

  private liveThreadCount(earlyThreadId?: string): number {
    let count = this.openingPlaces.size + this.early.placesHeld(earlyThreadId);
    for (const t of this.threads.values()) {
      if (t.info.archived !== true) count += 1;
    }
    return count;
  }

  private placeFree(earlyThreadId?: string): boolean {
    return this.liveThreadCount(earlyThreadId) < this.maxThreads;
  }

  private roomFor(earlyThreadId: string | undefined): boolean {
    return (
      !this.destroyed &&
      !this.early.stoppedBeforeOpen(earlyThreadId) &&
      this.placeFree(earlyThreadId)
    );
  }

  private wakeRoomWaiters(): void {
    this.roomChanged.resolve();
    this.roomChanged = Promise.withResolvers<void>();
  }

  private async takePlace(earlyThreadId?: string): Promise<() => void> {
    if (earlyThreadId === undefined && !this.placeFree()) this.early.yieldPlace();
    for (
      let stops = this.early.stopsInFlight();
      stops !== null &&
      !this.placeFree(earlyThreadId) &&
      !this.destroyed &&
      !this.early.stoppedBeforeOpen(earlyThreadId);
      stops = this.early.stopsInFlight()
    ) {
      await Promise.race([stops, this.roomChanged.promise]);
    }
    if (!this.roomFor(earlyThreadId)) {
      throw new ThreadOpError('capacity', `maximum of ${this.maxThreads} concurrent agent threads`);
    }
    if (earlyThreadId !== undefined) return () => {};
    const place = Symbol('opening chat');
    this.openingPlaces.add(place);
    return () => {
      if (this.openingPlaces.delete(place)) this.wakeRoomWaiters();
    };
  }

  getInfo(threadId: string): ThreadInfo | undefined {
    const t = this.threads.get(threadId);
    return t === undefined ? undefined : { ...t.info };
  }

  async subscribe(threadId: string, sinceSeq: number, sink: Subscriber): Promise<ThreadInfo> {
    const t = this.mustGet(threadId);
    await this.ensureLogResolved(t);
    const from = Math.max(sinceSeq, 0);
    sink({ op: 'subscribed', threadId, fromSeq: from, info: { ...t.info } });
    let diskCursor = from;
    while (diskCursor < t.baseSeq) {
      const target = t.baseSeq;
      await this.persistence.whenIdle(threadId);
      await this.persistence.readEvents(threadId, diskCursor, target, (chunkFrom, events) => {
        sink({ op: 'events', threadId, fromSeq: chunkFrom, events });
      });
      diskCursor = target;
    }
    this.flushBroadcast(t);
    const memFrom = Math.max(from, t.baseSeq);
    const end = t.baseSeq + t.events.length;
    for (let chunkStart = memFrom; chunkStart < end; chunkStart += REPLAY_CHUNK_SIZE) {
      const chunkEnd = Math.min(chunkStart + REPLAY_CHUNK_SIZE, end);
      sink({
        op: 'events',
        threadId,
        fromSeq: chunkStart,
        events: t.events.slice(chunkStart - t.baseSeq, chunkEnd - t.baseSeq),
      });
    }
    t.subscribers.add(sink);
    t.unwatchedSince = null;
    this.stepTurn(t, { kind: 'watched' });
    return { ...t.info };
  }

  private ensureLogResolved(t: ThreadRecord): Promise<void> {
    if (t.logResolved) return Promise.resolve();
    t.logResolution ??= (async () => {
      try {
        const resolved = await this.persistence.resolveEventLog(t.info.threadId);
        t.baseSeq = resolved.count;
        t.openTurnOnDisk = resolved.openTurn;
        for (const [seq, digest] of resolved.userMessageDigests) {
          t.userMessageDigests.set(seq, digest);
        }
        t.info.lastSeq = resolved.count - 1;
        t.logResolved = true;
        if (resolved.firstMessageUnsettled) this.firstMessages.settleAfterHostRestart(t);
      } catch (err) {
        t.logResolution = null;
        this.opts.log.error(
          { err, threadId: t.info.threadId },
          '[acp-threads] durable log resolution failed',
        );
        throw err;
      }
    })();
    return t.logResolution;
  }

  unsubscribe(threadId: string, sink: Subscriber): void {
    const t = this.threads.get(threadId);
    if (t === undefined) return;
    t.subscribers.delete(sink);
    if (t.subscribers.size === 0 && t.unwatchedSince === null) {
      t.unwatchedSince = Date.now();
    }
  }

  async createThread(params: CreateThreadParams, owner?: object): Promise<ThreadInfo> {
    const { submissionId } = params;
    if (submissionId === undefined) return this.startNewThread(params, owner);
    const known = this.rememberedSubmission(submissionId);
    if (known === undefined) return this.startSubmission(submissionId, params, owner);
    const threadId = 'threadId' in known ? known.threadId : (await known.starting).threadId;
    const deleteAtArrival = this.deletes.get(threadId);
    await Promise.allSettled([this.closes.get(threadId)]);
    const existing = this.threads.get(threadId);
    if (existing !== undefined) return { ...existing.info };
    await deleteAtArrival;
    throw new ThreadOpError(
      'unknown-thread',
      'the chat this create made is gone: it was closed with no message, or deleted',
    );
  }

  private async startSubmission(
    submissionId: string,
    params: CreateThreadParams,
    owner: object | undefined,
  ): Promise<ThreadInfo> {
    const starting = this.startNewThread(params, owner);
    this.createSubmissions.set(submissionId, { starting });
    try {
      const info = await starting;
      this.createSubmissions.set(submissionId, {
        threadId: info.threadId,
        answeredAt: performance.now(),
      });
      return info;
    } catch (err) {
      this.createSubmissions.delete(submissionId);
      throw err;
    }
  }

  private rememberedSubmission(submissionId: string): CreateSubmission | undefined {
    const known = this.createSubmissions.get(submissionId);
    if (known === undefined || !submissionExpired(known)) return known;
    this.createSubmissions.delete(submissionId);
    return undefined;
  }

  private forgetExpiredSubmissions(): void {
    for (const [id, submission] of this.createSubmissions) {
      if (submissionExpired(submission)) this.createSubmissions.delete(id);
    }
  }

  startOnIntent(intent: AgentIntent, owner: object): void {
    this.intentsInCheck.delete(owner);
    if (this.destroyed || isPiBridgeAgent(intent.agent)) return;
    this.keepIntentAgentCurrent(intent.agent);
    const earlyStart = this.launches.earlyStart(intent.agent);
    if (typeof earlyStart === 'boolean') {
      if (earlyStart) this.early.offer(intent, owner);
      return;
    }
    this.intentsInCheck.set(owner, intent);
    void earlyStart.then(
      (allowed) => {
        if (this.intentsInCheck.get(owner) !== intent) return;
        this.intentsInCheck.delete(owner);
        if (allowed && !this.destroyed) this.early.offer(intent, owner);
      },
      (err: unknown) => {
        if (this.intentsInCheck.get(owner) === intent) this.intentsInCheck.delete(owner);
        this.opts.log.warn(
          { err, agentId: intent.agent.id },
          '[acp-threads] could not read the agent install for an early start',
        );
      },
    );
  }

  withdrawIntent(owner: object, reason: 'withdrawn' | 'owner-gone'): void {
    this.intentsInCheck.delete(owner);
    this.early.withdraw(owner, reason);
  }

  earlyStartOf(created: ThreadInfo): ThreadEarlyStart | undefined {
    return this.earlyStarts.get(created);
  }

  private async startNewThread(
    params: CreateThreadParams,
    owner: object | undefined,
  ): Promise<ThreadInfo> {
    const receivedAt = this.openClock();
    if (owner !== undefined) this.intentsInCheck.delete(owner);
    const claim = this.destroyed ? null : await this.early.claim(params, owner);
    if (claim?.kind === 'claimed' && claim.adopt()) {
      const claimed = this.adoptUnclaimed(claim.record, params, receivedAt);
      this.earlyStarts.set(claimed, 'claimed');
      return claimed;
    }
    const miss = claim?.kind === 'claimed' ? FAILED_EARLY_START : claim?.miss;
    const opened = { ...(await this.openThread(params, undefined, miss)).info };
    if (miss !== undefined) this.earlyStarts.set(opened, 'missed');
    return opened;
  }

  private async applyHeldSettings(
    record: ThreadRecord,
    wanted: ResolvedNewChatSettings,
  ): Promise<void> {
    if (record.info.status === 'ready' && record.agent !== null) {
      await this.applyNewChatSettings(record, record.agent, wanted);
    } else {
      record.newChatSettings = wanted;
    }
  }

  private adoptUnclaimed(
    record: ThreadRecord,
    params: CreateThreadParams,
    receivedAt: number,
  ): ThreadInfo {
    const { threadId } = record.info;
    const ticket = record.launchTicket;
    const now = Date.now();
    const heldForMs = now - record.info.createdAt;
    const claimedWhile = record.info.status;
    this.flushBroadcast(record);
    record.unclaimed = false;
    if (ticket !== null) {
      ticket.openTimeline.noteClaim({
        receivedAt,
        clickLead: params.clickLead,
        claimedWhile,
        heldForMs,
      });
      if (ticket.settledLog !== null) {
        this.logOpenTimeline(record, ticket, ticket.settledLog.launchKind);
      }
    }
    record.info.createdAt = now;
    record.info.lastActivityAt = now;
    record.unwatchedSince = now;
    if (params.commentThreadId !== undefined) record.info.commentThreadId = params.commentThreadId;
    record.documentPath = params.documentPath;
    record.titleHint = params.titleHint;
    this.threads.set(threadId, record);
    this.opts.onChatOpened?.();
    this.persistence.appendEvents(threadId, record.events);
    this.emitInfo(record);
    this.opts.log.info(
      { threadId, agentId: record.info.agent.id, claimedWhile, heldForMs },
      '[acp-threads] unclaimed agent claimed',
    );
    this.firstMessages.showAtLaunch(record, launchFirstMessage(params));
    if (record.info.status === 'ready') this.firstMessages.send(record);
    return { ...record.info };
  }

  private giveUpEarlyStart(record: ThreadRecord, endedBy: ThreadStatus): void {
    const { threadId } = record.info;
    if (!this.early.giveUp(threadId, record)) return;
    this.opts.log.info(
      { threadId, agentId: record.info.agent.id, endedBy },
      '[acp-threads] early agent start gave up',
    );
  }

  private async discardUnclaimed(
    record: ThreadRecord,
    reason: UnclaimedStopReason,
    placeFreed: () => void,
  ): Promise<void> {
    if (!record.unclaimed || record.closed) return;
    const { threadId } = record.info;
    record.closed = true;
    record.launchTicket = null;
    if (record.flushTimer !== null) {
      clearTimeout(record.flushTimer);
      record.flushTimer = null;
    }
    await this.stopAgentProcess(
      record,
      '[acp-threads] terminal cleanup on unclaimed agent stop failed',
      reason === 'shutdown' ? DESTROY_KILL_GRACE_MS : KILL_GRACE_MS,
    );
    placeFreed();
    await this.opts.onSessionEnd?.(threadId, record.cwd);
    this.opts.log.info(
      { threadId, agentId: record.info.agent.id, reason },
      '[acp-threads] unclaimed agent stopped',
    );
  }

  private async openThread(
    params: CreateThreadParams,
    early?: { readonly threadId: string; readonly opened: (record: ThreadRecord) => void },
    earlyStartMiss?: EarlyStartMiss,
  ): Promise<ThreadRecord> {
    const unclaimed = early !== undefined;
    const unclaimedThreadId = early?.threadId;
    if (
      params.attachmentDraftId !== undefined &&
      !isChatAttachmentDraftId(params.attachmentDraftId)
    ) {
      throw new ThreadOpError('bad-frame', 'invalid attachment draft identity');
    }
    if (this.destroyed) throw new ThreadOpError('capacity', 'server is shutting down');
    const releasePlace = await this.takePlace(unclaimedThreadId);
    try {
      const threadId = unclaimedThreadId ?? crypto.randomUUID();
      if (!unclaimed) this.opts.onChatOpened?.();
      const openTimeline = new OpenTimeline(this.openClock, params.clickLead);
      if (earlyStartMiss !== undefined) openTimeline.noteEarlyStartMiss(earlyStartMiss);
      const prepared = this.launches.prepare(params.agent);
      const cloudMcpCheck = prepared.cloudMcp(openTimeline);
      const [lookedUp, workspace] = await Promise.allSettled([
        openTimeline.time('registry', () => prepared.agent()),
        openTimeline.time('workspace', async () =>
          this.opts.onThreadCreate?.(params.agent, threadId),
        ),
      ]);
      const cwd =
        workspace.status === 'fulfilled' ? (workspace.value ?? this.opts.contentDir) : null;
      if (
        lookedUp.status === 'rejected' ||
        cwd === null ||
        this.destroyed ||
        this.early.stoppedBeforeOpen(unclaimedThreadId)
      ) {
        releasePlace();
        if (cwd !== null) await this.opts.onSessionEnd?.(threadId, cwd);
        if (lookedUp.status === 'rejected') {
          if (workspace.status === 'rejected') {
            this.opts.log.warn(
              { err: workspace.reason, threadId },
              '[acp-threads] thread workspace failed beside a failed registry read',
            );
          }
          throw lookedUp.reason;
        }
        if (workspace.status === 'rejected') throw workspace.reason;
        throw new ThreadOpError('capacity', 'server is shutting down or the early start stopped');
      }
      const { info: agentInfo, custom } = lookedUp.value;
      if (this.opts.onThreadCreate !== undefined) {
        this.opts.log.info(
          { threadId, agentId: agentInfo.id, msPreparing: openTimeline.read().steps.workspace },
          '[acp-threads] thread workspace prepared',
        );
      }
      const now = Date.now();
      const record: ThreadRecord = {
        unclaimed,
        info: {
          threadId,
          ...(params.attachmentDraftId === undefined
            ? {}
            : { attachmentDraftId: params.attachmentDraftId }),
          agent: agentInfo,
          title: agentInfo.name,
          status: 'spawning',
          createdAt: now,
          lastActivityAt: now,
          promptCapabilities: null,
          modes: null,
          configOptions: null,
          availableCommands: null,
          lastSeq: -1,
          archived: false,
          resumable: false,
          ...(params.commentThreadId !== undefined
            ? { commentThreadId: params.commentThreadId }
            : {}),
        },
        documentPath: params.documentPath,
        agentRef: { source: params.agent.source, id: params.agent.id },
        attachmentDraftId: params.attachmentDraftId,
        cwd,
        agent: null,
        terminalAuthBase: null,
        sessionId: null,
        sessionBeforeRestart: null,
        agentSessionId: threadAgentSessionId(threadId),
        events: [],
        baseSeq: 0,
        userMessageDigests: new Map(),
        logResolved: true,
        logResolution: null,
        archivedPicks: Promise.resolve(),
        agentStopping: Promise.resolve(),
        openTurnOnDisk: null,
        restart: 'idle',
        cwdBeforeResume: null,
        settingsBeforeResume: null,
        authInFlight: false,
        launchTicket: null,
        suppressUpdates: false,
        lastSuppressedAt: 0,
        subscribers: new Set(),
        pendingPermissions: new Map(),
        reportedToolCalls: new Map(),
        toolCallReportWaiters: new Map(),
        pendingRuntimeConsent: new Map(),
        pendingBinaryConsent: new Map(),
        pendingPiBridgeConsent: new Map(),
        pendingProjectTrustConsent: new Map(),
        projectConfig: null,
        piBridgeDeclined: false,
        lastPiBridgeStatus: null,
        stderrTail: [],
        drainStderr: null,
        authStderr: null,
        turn: THREAD_TURN_IDLE,
        turnSince: now,
        steerStallTimer: null,
        steerWire: Promise.resolve(),
        unansweredSteers: new Map(),
        returnedSteers: new Map(),
        editHolds: new Set(),
        stallTimer: null,
        resumedTurn: null,
        resumedQuietTimer: null,
        openToolCalls: new Map(),
        agentActivityAt: now,
        unwatchedSince: now,
        pendingBroadcast: [],
        pendingBroadcastFromSeq: 0,
        flushTimer: null,
        closed: false,
        statusSince: now,
        hadUserMessage: false,
        untitledTitle: agentInfo.name,
        titleHint: params.titleHint,
        newChatSettings: params.newChatSettings,
        hostedMarker: 'none',
        envNotePending: false,
        envFingerprint: null,
        routeFailures: [],
        openKnowledgeToolCalls: new Set(),
        projectSkill: null,
        cloudMcp: null,
        agentCli: undefined,
      };
      if (early === undefined) this.threads.set(threadId, record);
      else early.opened(record);
      const ticket = beginLaunch(record, 'new', openTimeline, prepared, cloudMcpCheck);
      this.transition(record, 'launch');
      void openTimeline.time('readiness', () =>
        observeReadiness({
          site: 'acp-thread',
          agentId:
            custom === null ? (agentIdForAcpAgent(agentInfo.id) ?? agentInfo.id) : agentInfo.id,
          mode: 'acp',
          log: this.opts.log,
          snapshot: this.opts.hostSnapshot,
        }),
      );

      this.firstMessages.showAtLaunch(record, launchFirstMessage(params));
      void this.startThread(record, ticket)
        .catch((err) => {
          this.opts.log.error({ err, threadId }, '[acp-threads] thread start failed');
          if (isCurrentLaunch(record, ticket)) {
            this.transition(
              record,
              'launch-failed',
              err instanceof Error ? err.message : String(err),
            );
          }
        })
        .then(() => {
          if (record.unclaimed && record.info.status !== 'ready') {
            this.giveUpEarlyStart(record, record.info.status);
          }
        });

      return record;
    } finally {
      releasePlace();
    }
  }

  private async stageProjectSkillFor(record: ThreadRecord): Promise<StagedBrainSkill | null> {
    const staging = this.launches.stageProjectSkill();
    if (staging === null) return null;
    const logContext = { threadId: record.info.threadId, agentId: record.info.agent.id };
    let dir: string;
    try {
      dir = await staging;
    } catch (err) {
      this.opts.log.warn({ err, ...logContext }, '[acp-threads] skill staging failed');
      return null;
    }
    if (!isWithin(record.cwd, dir)) {
      this.opts.log.info(
        { ...logContext, cwd: record.cwd, skillDir: dir },
        '[acp-threads] skill staged above agent cwd',
      );
    }
    const skillPath = join(dir, BRAIN_SKILL_ENTRY);
    if (!deliversSkillInline(record.agentRef)) return { skillPath, inlineText: null };
    try {
      return { skillPath, inlineText: await readFile(skillPath, 'utf8') };
    } catch (err) {
      this.opts.log.warn(
        { err, ...logContext, skillPath },
        '[acp-threads] skill inline read failed; skipping skill delivery',
      );
      return null;
    }
  }

  private prepareHost(record: ThreadRecord, ticket: LaunchTicket): HostPreparation {
    const { openTimeline } = ticket;
    const projectSkill = openTimeline.time('projectSkill', () => this.stageProjectSkillFor(record));
    const contextWindow = this.lookUpLargestContextWindow(record, ticket);
    contextWindow?.catch(() => {});
    let spawnInputs: ReturnType<HostPreparation['forSpawn']> | undefined;
    return {
      projectSkill,
      forSpawn: () => {
        spawnInputs ??= Promise.all([
          openTimeline.time('loginShellPath', () =>
            this.launches.loginShellPath().catch(() => null),
          ),
          this.prepareProjectAccess(record, ticket),
          contextWindow,
        ]);
        return spawnInputs;
      },
    };
  }

  private lookUpLargestContextWindow(
    record: ThreadRecord,
    ticket: LaunchTicket,
  ): Promise<number | null> | null {
    const { modelCatalog, contextWindowLaunchEnv } = (
      this.opts.agentCapabilities ?? agentCapabilities
    )(record.agentRef.id);
    if (
      record.newChatSettings?.contextWindow === undefined ||
      record.info.contextWindow !== undefined ||
      modelCatalog === undefined ||
      contextWindowLaunchEnv === undefined
    )
      return null;
    return ticket.openTimeline
      .time('modelCatalog', () => modelCatalog({ log: this.opts.log }))
      .then(largestContextWindow);
  }

  private startSessionInputs(record: ThreadRecord, ticket: LaunchTicket): SessionInputs {
    const { openTimeline } = ticket;
    const harnessMcp =
      this.okMcpRoute(record) === 'injected'
        ? openTimeline.time('harnessMcpProbe', () => this.harnessAlreadyHasOkMcp(record))
        : null;
    const meta = openTimeline.time('sessionMeta', () =>
      agentCliSessionMeta(record.agentRef, record.agentCli, record.info.threadId),
    );
    meta.catch(() => {});
    return { harnessMcp, meta };
  }

  private async prepareProjectAccess(
    record: ThreadRecord,
    ticket: LaunchTicket,
  ): Promise<BrainAccess | null> {
    const check = ticket.cloudMcpCheck;
    const checked =
      check === null ? null : await ticket.openTimeline.time('cloudMcpWait', () => check);
    if (checked?.kind === 'failed')
      this.opts.log.warn(
        { err: checked.err, threadId: record.info.threadId, openKind: ticket.openKind },
        '[acp-threads] Cloud MCP compatibility check failed',
      );
    if (!isCurrentLaunch(record, ticket) || record.closed) return null;
    const cloudMcp = checked?.kind === 'answered' ? checked.server : record.cloudMcp;
    const agentCli = cloudMcp === null ? this.opts.agentCli : undefined;
    const sandboxEnv = await ticket.openTimeline.time(
      'sandboxEnv',
      async () =>
        (await agentCli?.sandboxAccess?.threadEnv(record.info.threadId).catch((err: unknown) => {
          this.opts.log.warn(
            { err, threadId: record.info.threadId },
            '[acp-threads] project CLI sandbox access unavailable',
          );
          return undefined;
        })) ?? {},
    );
    return { cloudMcp, agentCli, sandboxEnv };
  }

  private connectAgent(
    record: ThreadRecord,
    ticket: LaunchTicket,
    consentBudgetMs: number,
    acquisition: AcquisitionPolicy = 'reuse',
    repairedLaunch?: ResolvedLaunch,
  ): Promise<StartedAgent | null> {
    return this.agentStart.start(record, ticket, {
      consentBudgetMs,
      acquisition,
      repairedLaunch,
      initializeDeadline: this.handshakeDeadline(ticket),
      recheckInterpreter: ticket.openKind === 'retry',
    });
  }

  private bindLaunch(
    record: ThreadRecord,
    launch: ResolvedLaunch,
    brainAccess: BrainAccess,
    loginShellPath: string | null,
  ): BoundLaunch {
    record.cloudMcp = brainAccess.cloudMcp;
    record.agentCli = brainAccess.agentCli;
    const { sandboxEnv } = brainAccess;
    const baseCli =
      record.agentCli === undefined
        ? null
        : agentCliEnvFor(record.agentCli, record.agentRef, record.info.threadId);
    const cli = baseCli && { ...baseCli, vars: { ...baseCli.vars, ...sandboxEnv } };
    const terminals = new AcpTerminalSet({
      defaultCwd: record.cwd,
      emit: (event) => this.appendEvent(record, event),
      log: this.opts.log,
      loginShellPath,
      cli,
    });
    let env =
      cli !== null
        ? withAgentCliSandboxLaunchEnv(
            withAgentCliEnv(launch.env, cli),
            record.agentRef,
            record.agentCli,
          )
        : { ...launch.env, ...threadConnectionEnv(record.info.threadId) };
    if (this.opts.threadIdEnv === true) env = { ...env, [OK_THREAD_ID_ENV]: record.info.threadId };
    return { launch: { ...launch, env }, terminals };
  }

  private spawnAgent(
    record: ThreadRecord,
    launch: ResolvedLaunch,
    terminals: AcpTerminalSet,
    muted: () => boolean,
  ): AgentSession {
    const agent: AgentSession = spawnAgentSession(launch, record.cwd, terminals, {
      diagnosticLine: (line) => {
        if (line.trim() === '') return;
        record.stderrTail.push(line.slice(0, 500));
        if (record.stderrTail.length > STDERR_TAIL_LINES) record.stderrTail.shift();
      },
      stderrChunk: (chunk) => {
        for (const line of chunk.split('\n')) {
          if (line.trim() === '') continue;
          if (record.authStderr !== null) {
            record.authStderr.push(line.slice(0, 500));
            if (record.authStderr.length > SIGN_IN_OUTPUT_LINES) record.authStderr.shift();
            record.info.signInOutput = [...record.authStderr];
            this.broadcastInfo(record);
          }
        }
      },
      spawnError: (err) => {
        if (muted()) return;
        this.transition(record, 'launch-failed', `agent failed to start: ${err.message}`, {
          reason: 'connect',
          agentMessage: err.message,
        });
      },
      exited: ({ code, signal }) => {
        if (record.agent !== agent) return;
        const idleAtExit = CRASH_REPORT_STATUSES.has(record.info.status);
        const idleOnceAnswered = afterEarlierUpdates().then(() =>
          CRASH_REPORT_STATUSES.has(record.info.status),
        );
        this.failPendingPermissions(record, 'exited');
        this.failPendingConsents(record);
        terminals.disposeAll().catch((err: unknown) => {
          this.opts.log.warn(
            { err, threadId: record.info.threadId },
            '[acp-threads] terminal cleanup on agent exit failed',
          );
        });
        void Promise.all([stderrTailDetail(record), idleOnceAnswered])
          .then(([tail, idleAfterAnswer]) => {
            if (record.agent !== agent) return;
            if (isThreadClosed(record)) return;
            if (muted()) return;
            const headline = `agent exited (${signal ?? code ?? 'unknown'})`;
            const reportsCrash = idleAtExit || idleAfterAnswer;
            this.transition(
              record,
              'agent-exited',
              headline,
              reportsCrash ? exitFailureDetail({ exitCode: code, signal, tail }) : undefined,
            );
            this.opts.log.warn(
              {
                kind: 'process-exit',
                threadId: record.info.threadId,
                agentId: record.info.agent.id,
                code,
                signal,
              },
              '[acp-threads] agent exited unexpectedly',
            );
          })
          .catch((err: unknown) => {
            this.opts.log.error(
              { err, threadId: record.info.threadId },
              '[acp-threads] exit diagnostics failed',
            );
          });
      },
    });
    record.agent = agent;
    record.drainStderr = () => agent.drainStderr();
    const brainOptions =
      this.opts.attachmentSources === 'project' && this.opts.hostFileAccess !== false
        ? this.opts
        : null;
    const conn = agent.connect({
      requestPermission: (toolCall, options, requestMeta) =>
        this.handlePermissionRequest(record, agent, toolCall, options, requestMeta),
      files:
        brainOptions === null
          ? null
          : {
              read: async (path, line, limit) => {
                this.touchTurnActivity(record);
                try {
                  return await this.handleFsRead(brainOptions, path, line, limit);
                } catch (err) {
                  this.opts.log.warn(
                    {
                      kind: 'file-read-failed',
                      threadId: record.info.threadId,
                      agentId: record.info.agent.id,
                    },
                    '[acp-threads] agent file read failed',
                  );
                  throw err;
                }
              },
              write: async (path, content) => {
                try {
                  return await this.handleFsWrite(brainOptions, record, path, content);
                } catch (err) {
                  this.opts.log.warn(
                    {
                      kind: 'file-write-failed',
                      threadId: record.info.threadId,
                      agentId: record.info.agent.id,
                    },
                    '[acp-threads] agent file write failed',
                  );
                  throw err;
                }
              },
            },
      sessionUpdate: (notification) => this.handleSessionUpdate(record, notification),
      activity: () => this.touchTurnActivity(record),
      connectionClosed: async (failure) => {
        await agent.drainStderr();
        if (record.agent !== agent || muted()) return;
        if (failure !== null) {
          this.opts.log.warn(
            { err: failure.err, threadId: record.info.threadId },
            '[acp-threads] agent connection closed with error',
          );
        }
        if (failure === null) {
          this.transition(record, 'connection-closed', 'agent connection closed');
          return;
        }
        const { err } = failure;
        this.transition(
          record,
          'connection-failed',
          `agent connection failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    });
    if (conn === null) {
      throw new ThreadOpError('spawn-failed', 'agent process has no stdio');
    }
    return agent;
  }

  private async discardFailedLaunch(t: ThreadRecord): Promise<void> {
    t.drainStderr = null;
    t.stderrTail = [];
    await this.stopAgentProcess(t, '[acp-threads] terminal cleanup before relaunch failed');
  }

  private async stopAgentProcess(
    t: ThreadRecord,
    terminalCleanupWarning: string,
    graceMs: number = KILL_GRACE_MS,
    terminalCleanup: TerminalCleanupWait = 'awaited',
  ): Promise<void> {
    const earlier = t.agentStopping;
    const agent = t.agent;
    t.agent = null;
    if (agent === null) {
      await earlier;
      return;
    }
    const drain = t.drainStderr;
    const stopping = (async () => {
      const dead = await agent.stop({
        graceMs,
        terminalCleanup,
        onTerminalCleanupFailure: (err) => {
          this.opts.log.warn({ err, threadId: t.info.threadId }, terminalCleanupWarning);
        },
      });
      if (!dead) {
        this.opts.log.error(
          { threadId: t.info.threadId, pid: agent.child.pid },
          '[acp-threads] agent process survived SIGKILL escalation',
        );
      }
      void agent.drainStderr().then(() => {
        if (t.drainStderr === drain) t.drainStderr = null;
      });
      await earlier;
    })();
    t.agentStopping = stopping.catch(() => {});
    await stopping;
  }

  private keepIntentAgentCurrent(agentRef: AgentIntent['agent']): void {
    if (this.opts.warmAgentLaunches !== true || agentRef.source !== 'registry') return;
    void this.opts.registry.getCatalog({ serveExpired: true }).then(
      () => {
        const agent = this.opts.registry.knownAgent(agentRef.id);
        if (agent !== undefined && this.launches.installs.known(agent)?.state !== 'current')
          this.keepAgentsCurrent([agent]);
      },
      () => {},
    );
  }

  private keepAgentsCurrent(agents: readonly RegistryAgent[]): void {
    const usedAgentIds = new Set(registryAgentsByRecentUse(this.threads.values()));
    const inUse = agents.filter(
      (agent) =>
        !this.agentsBeingKeptCurrent.has(agentVersionKey(agent)) &&
        (usedAgentIds.has(agent.id) || this.launches.installs.uses(agent.id)),
    );
    if (inUse.length === 0) return;
    const keys = inUse.map(agentVersionKey);
    for (const key of keys) this.agentsBeingKeptCurrent.add(key);
    this.queueLaunchWarmup(async () => {
      try {
        await this.warmAgentLaunches(inUse);
      } finally {
        for (const key of keys) this.agentsBeingKeptCurrent.delete(key);
      }
    });
  }

  private queueLaunchWarmup(warm: () => Promise<void>): void {
    if (this.destroyed) return;
    this.launchWarmup = (this.launchWarmup ?? Promise.resolve())
      .then(warm)
      .catch((err: unknown) => {
        this.opts.log.debug({ err }, '[acp-threads] agent launch warm-up stopped');
      });
  }

  private async warmAgentLaunches(agents: readonly RegistryAgent[]): Promise<void> {
    const startedAt = performance.now();
    let warmed = 0;
    for (const listed of agents) {
      if (this.destroyed) return;
      const agent = this.opts.registry.knownAgent(listed.id) ?? listed;
      let npmCacheFound = true;
      const launch = await this.launches
        .prepare({ source: 'registry', id: agent.id }, agent)
        .launch({
          openTimeline: new OpenTimeline(this.openClock),
          logContext: { agentId: agent.id },
          stillWanted: () => !this.destroyed,
          acquisition: {
            install: true,
            installedOnly: true,
            startUpdates: true,
            stillWanted: () => !this.destroyed,
            onNpmCacheLookup: (_elapsedMs, found) => {
              npmCacheFound = found;
            },
          },
        })
        .catch((err: unknown) => {
          this.opts.log.debug({ err, agentId: agent.id }, '[acp-threads] agent launch not warmed');
          return null;
        });
      if (launch !== null && npmCacheFound) warmed += 1;
    }
    this.opts.log.info(
      { agents: agents.length, warmed, msWarm: Math.round(performance.now() - startedAt) },
      '[acp-threads] agent launches warmed',
    );
  }

  private async provideConsentedRuntime(
    record: ThreadRecord,
    ticket: LaunchTicket,
    runtimeKind: ManagedRuntimeKind,
    reason: ManagedRuntimeNeed,
    consentBudgetMs: number,
  ): Promise<ManagedRuntime | null> {
    const decision = await this.requestRuntimeConsent(record, runtimeKind, reason, consentBudgetMs);
    if (decision === 'closed' || !isCurrentLaunch(record, ticket)) return null;
    if (decision !== 'granted') {
      throw new RuntimeConsentRefusedError(
        decision,
        decision === 'timeout' ? expiredRuntimeHint(runtimeKind) : declinedRuntimeHint(runtimeKind),
      );
    }

    try {
      const runtime = await this.downloadRuntime(record, ticket, runtimeKind);
      return isCurrentLaunch(record, ticket) ? runtime : null;
    } catch (err) {
      const name = describeRuntime(runtimeKind).displayName;
      throw new AgentLaunchError(
        'install-failed',
        `couldn't install ${name}: ${err instanceof Error ? err.message : String(err)}`,
        {
          installReason:
            downloadFailureReason(err) ??
            (err instanceof RuntimeDownloadError ? 'download-failed' : 'runtime-unavailable'),
        },
      );
    }
  }

  private requestBinaryConsent(
    record: ThreadRecord,
    version: string,
    archive: string,
    consentBudgetMs: number,
  ): Promise<'granted' | 'declined' | 'timeout' | 'closed'> {
    const requestId = crypto.randomUUID();
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        record.pendingBinaryConsent.delete(requestId);
        this.appendEvent(record, {
          kind: 'binary_consent_resolved',
          requestId,
          decision: 'timeout',
          ts: Date.now(),
        });
        resolvePromise('timeout');
      }, consentBudgetMs);
      timer.unref?.();
      record.pendingBinaryConsent.set(requestId, { resolve: resolvePromise, timer });
      this.appendEvent(record, {
        kind: 'binary_consent_request',
        requestId,
        agentName: record.info.agent.name,
        version,
        archive,
        ts: Date.now(),
      });
    });
  }

  respondBinaryConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): void {
    const record = this.mustGet(threadId);
    const pending = record.pendingBinaryConsent.get(requestId);
    if (pending === undefined) return;
    record.pendingBinaryConsent.delete(requestId);
    clearTimeout(pending.timer);
    this.appendEvent(record, {
      kind: 'binary_consent_resolved',
      requestId,
      decision: outcome.kind,
      ts: Date.now(),
    });
    pending.resolve(outcome.kind);
  }

  private requestRuntimeConsent(
    record: ThreadRecord,
    runtimeKind: ManagedRuntimeKind,
    reason: 'missing' | 'broken' | 'damaged',
    consentBudgetMs: number,
  ): Promise<ThreadConsentDecision> {
    const requestId = crypto.randomUUID();
    const d = describeRuntime(runtimeKind);
    this.appendEvent(record, {
      kind: 'runtime_consent_request',
      requestId,
      runtime: runtimeKind,
      displayName: d.displayName,
      provides: d.provides,
      version: d.version,
      approxSizeMB: d.approxSizeMB,
      sourceHost: d.sourceHost,
      agentName: record.info.agent.name,
      reason,
      ts: Date.now(),
    });
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        record.pendingRuntimeConsent.delete(requestId);
        this.appendEvent(record, {
          kind: 'runtime_consent_resolved',
          requestId,
          decision: 'timeout',
          ts: Date.now(),
        });
        resolvePromise('timeout');
      }, consentBudgetMs);
      timer.unref?.();
      record.pendingRuntimeConsent.set(requestId, { resolve: resolvePromise, timer });
    });
  }

  respondRuntimeConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): void {
    const t = this.mustGet(threadId);
    const pending = t.pendingRuntimeConsent.get(requestId);
    if (pending === undefined) return;
    t.pendingRuntimeConsent.delete(requestId);
    clearTimeout(pending.timer);
    const decision = outcome.kind === 'granted' ? 'granted' : 'declined';
    this.appendEvent(t, {
      kind: 'runtime_consent_resolved',
      requestId,
      decision,
      ts: Date.now(),
    });
    pending.resolve(decision);
  }

  private async downloadRuntime(
    record: ThreadRecord,
    ticket: LaunchTicket,
    runtimeKind: ManagedRuntimeKind,
  ): Promise<ManagedRuntime> {
    this.transition(record, 'acquire');
    let lastProgressAt = 0;
    return ensureManagedRuntime(runtimeKind, this.opts.log, {
      root: this.opts.runtimeInstall?.root,
      fetchImpl: this.opts.runtimeInstall?.fetchImpl,
      downloadTiming: this.opts.runtimeInstall?.downloadTiming,
      onProgress: (p) => {
        const now = Date.now();
        if (now - lastProgressAt < RUNTIME_PROGRESS_THROTTLE_MS) return;
        lastProgressAt = now;
        if (!isCurrentLaunch(record, ticket)) return;
        this.appendEvent(record, {
          kind: 'runtime_install_progress',
          runtime: runtimeKind,
          phase: 'downloading',
          receivedBytes: p.receivedBytes,
          totalBytes: p.totalBytes ?? undefined,
          ts: now,
        });
      },
    });
  }

  private okMcpRoute(record: ThreadRecord): 'withheld' | 'pi-bridge' | 'injected' {
    if (
      this.opts.okProjectMcp?.(record.agentRef.id) === false &&
      (record.cloudMcp ?? null) === null
    )
      return 'withheld';
    return isPiBridgeAgent(record.agentRef) ? 'pi-bridge' : 'injected';
  }

  private async buildMcpServers(
    record: ThreadRecord,
    ticket: LaunchTicket,
    init: InitializeResponse,
    consentBudgetMs: number = CONSENT_TIMEOUT_MS,
    harnessMcp?: Promise<HarnessManagedMcpEntryHit | null> | null,
  ): Promise<{ servers: McpServer[]; hostedMarker: OkMcpHostedMarker }> {
    const servers: McpServer[] = [];
    const cloudMcp = record.cloudMcp ?? null;
    let hostedMarker: OkMcpHostedMarker;
    const route = this.okMcpRoute(record);
    if (route === 'withheld') {
      hostedMarker = 'withheld';
    } else if (route === 'pi-bridge') {
      const outcome = await this.settlePiBridge(record, ticket, consentBudgetMs);
      hostedMarker = outcome === 'unavailable' ? 'none' : 'unknown';
    } else if ((await (harnessMcp ?? this.harnessAlreadyHasOkMcp(record))) !== null) {
      hostedMarker = 'unknown';
    } else {
      const serverUrl = this.opts.getServerUrl?.();
      const http =
        init.agentCapabilities?.mcpCapabilities?.http === true
          ? await this.opts.getMcpHttp?.().catch(() => null)
          : null;
      if (http) {
        servers.push({
          type: 'http',
          name: cloudMcp === null ? currentMcpServerName() : LOCAL_MCP_SERVER_NAME_IN_CLOUD_CHATS,
          url: http.url,
          headers: [...desktopChatMcpHeaders(record), ...http.headers],
        });
        hostedMarker = 'http-header';
      } else if (
        serverUrl !== undefined &&
        init.agentCapabilities?.mcpCapabilities?.http === true
      ) {
        servers.push({
          type: 'http',
          name: cloudMcp === null ? currentMcpServerName() : LOCAL_MCP_SERVER_NAME_IN_CLOUD_CHATS,
          url: `${serverUrl}${BRAIN_MCP_PATH}`,
          headers: desktopChatMcpHeaders(record),
        });
        hostedMarker = 'http-header';
      } else {
        const stdio = this.opts.getMcpStdioCommand?.();
        const entryPath = agentSpawnPath();
        if (stdio !== null && stdio !== undefined) {
          servers.push({
            name: cloudMcp === null ? currentMcpServerName() : LOCAL_MCP_SERVER_NAME_IN_CLOUD_CHATS,
            command: stdio.command,
            args: [...stdio.args],
            env: [
              ...desktopChatEntryEnv(record),
              ...(process.env.OK_LOCAL_DEV_PROFILE !== undefined
                ? ['OK_LOCAL_DEV_PROFILE', 'HOME', 'USERPROFILE', 'NODE_EXTRA_CA_CERTS'].flatMap(
                    (name) => {
                      const value = process.env[name];
                      return value === undefined ? [] : [{ name, value }];
                    },
                  )
                : []),
              ...(entryPath !== undefined && entryPath !== ''
                ? [{ name: 'PATH', value: entryPath }]
                : []),
              ...Object.entries(stdio.env ?? {}).map(([name, value]) => ({ name, value })),
            ],
          });
          hostedMarker = 'stdio-entry-env';
        } else {
          hostedMarker = 'none';
        }
      }
    }
    if (cloudMcp !== null)
      servers.push({
        ...cloudMcp,
        env: [...cloudMcp.env, ...desktopChatEntryEnv(record)],
      });
    if (hostedMarker === 'withheld') {
      this.opts.log.info(
        { threadId: record.info.threadId, agentId: record.agentRef.id },
        '[acp-threads] OK project MCP withheld — the agent reaches the project through the CLI',
      );
    } else if (hostedMarker === 'none') {
      this.opts.log.warn(
        { threadId: record.info.threadId, agentId: record.agentRef.id },
        '[acp-threads] no OpenKnowledge MCP transport available for this agent — it starts without OpenKnowledge tools',
      );
    } else {
      this.opts.log.info(
        { threadId: record.info.threadId, agentId: record.agentRef.id, hostedMarker },
        '[acp-threads] OpenKnowledge MCP injection outcome',
      );
    }
    return { servers, hostedMarker };
  }

  private async harnessAlreadyHasOkMcp(
    record: ThreadRecord,
  ): Promise<HarnessManagedMcpEntryHit | null> {
    const probe = this.opts.probeHarnessManagedMcpEntry;
    if (probe === undefined || record.agentRef.source !== 'registry') return null;
    const editorId = ACP_AGENT_EDITOR_IDS[record.agentRef.id];
    if (editorId === undefined) return null;
    let hit: HarnessManagedMcpEntryHit | null;
    try {
      hit = await probe(editorId, record.cwd);
    } catch (err) {
      this.opts.log.warn(
        { err, threadId: record.info.threadId, editorId },
        '[acp-threads] harness MCP-config probe failed — injecting OpenKnowledge MCP',
      );
      return null;
    }
    if (hit !== null) {
      this.opts.log.info(
        {
          threadId: record.info.threadId,
          agentId: record.agentRef.id,
          editorId: hit.editorId,
          scope: hit.scope,
          configPath: hit.configPath,
        },
        "[acp-threads] skipping OpenKnowledge MCP injection — the agent's harness already loads OpenKnowledge's managed entry",
      );
    }
    return hit;
  }

  private async settlePiBridge(
    record: ThreadRecord,
    ticket: LaunchTicket,
    consentBudgetMs: number,
  ): Promise<PiBridgeOutcome> {
    const probe = this.opts.probePiAcpBridge;
    const threadId = record.info.threadId;
    if (probe === undefined) {
      this.opts.log.debug(
        { threadId, agentId: record.agentRef.id },
        '[acp-threads] no Pi bridge probe wired — OpenKnowledge tools depend on whether the project was already wired',
      );
      return 'unknown';
    }
    let state: PiAcpBridgeProbe;
    try {
      state = await probe(record.cwd);
    } catch (err) {
      this.opts.log.warn({ err, threadId }, '[acp-threads] Pi bridge probe failed');
      return 'unknown';
    }
    if (!isCurrentLaunch(record, ticket)) return 'unknown';
    if (state.project === 'unavailable') {
      this.opts.log.warn(
        { threadId, cwd: state.cwd, err: new Error(state.error) },
        '[acp-threads] Pi project folder is unavailable; this thread has no OpenKnowledge tools',
      );
      this.emitPiBridgeStatus(record, {
        kind: 'pi_bridge_status',
        state: 'project-path-unavailable',
        bridgePath: state.bridgePath,
        detail: state.error,
        ts: Date.now(),
      });
      return 'unavailable';
    }
    if (state.bridgeLoadable) {
      this.opts.log.info(
        { threadId, bridge: state.bridge, bridgePath: state.bridgePath },
        '[acp-threads] Pi already loads the OpenKnowledge bridge extension for this project',
      );
      return 'loadable';
    }
    if (state.bridge === 'foreign' || state.bridge === 'unreadable') {
      this.opts.log.warn(
        { threadId, bridge: state.bridge, bridgePath: state.bridgePath },
        "[acp-threads] OpenKnowledge can't claim the Pi bridge path — leaving it alone; this thread has no OpenKnowledge tools",
      );
      this.emitPiBridgeStatus(record, {
        kind: 'pi_bridge_status',
        state: state.bridge === 'foreign' ? 'foreign-file' : 'unreadable-file',
        bridgePath: state.bridgePath,
        ts: Date.now(),
      });
      return 'unavailable';
    }
    if (record.piBridgeDeclined) {
      this.opts.log.debug(
        { threadId },
        '[acp-threads] Pi bridge prompt already declined for this thread — not re-asking',
      );
      return 'unavailable';
    }
    const ensure = this.opts.ensurePiAcpBridge;
    if (ensure === undefined) {
      this.opts.log.warn(
        { threadId },
        '[acp-threads] Pi bridge is not provisioned and no provisioning seam is wired — not prompting',
      );
      return 'unavailable';
    }

    const requestId = crypto.randomUUID();
    const decision = await this.requestPiBridgeConsent(record, requestId, state, consentBudgetMs);
    if (!isCurrentLaunch(record, ticket)) return 'unknown';
    if (decision === 'declined') record.piBridgeDeclined = true;
    if (decision !== 'granted') {
      this.opts.log.info(
        { threadId, decision },
        '[acp-threads] Pi bridge not provisioned — the thread continues without OpenKnowledge tools',
      );
      return 'unavailable';
    }

    let result: PiAcpBridgeEnsureResult;
    try {
      result = await ensure(record.cwd, state.canonicalCwd);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.opts.log.warn({ err, threadId }, '[acp-threads] Pi bridge provisioning threw');
      this.appendPiBridgeFailure(record, ticket, requestId, 'bridge-failed', state.bridgePath, {
        detail,
      });
      return 'unavailable';
    }
    if (result.ok) {
      this.opts.log.info(
        { threadId, bridge: result.bridge, trust: result.trust, bridgePath: result.bridgePath },
        '[acp-threads] provisioned the Pi bridge extension for this project',
      );
      if (!isCurrentLaunch(record, ticket)) return 'unknown';
      this.appendEvent(record, {
        kind: 'pi_bridge_status',
        requestId,
        state: 'ready',
        bridgePath: result.bridgePath,
        bridge: result.bridge,
        trust: result.trust,
        ts: Date.now(),
      });
      return 'loadable';
    }
    const bridgeLanded =
      result.bridge === 'written' || result.bridge === 'refreshed' || result.bridge === 'unchanged';
    const state2: PiBridgeThreadState =
      result.bridge === 'refused-project-path'
        ? 'project-path-unavailable'
        : result.bridge === 'refused-foreign'
          ? 'foreign-file'
          : result.bridge === 'refused-unreadable'
            ? 'unreadable-file'
            : bridgeLanded
              ? 'trust-failed'
              : 'bridge-failed';
    this.opts.log.warn(
      {
        threadId,
        bridge: result.bridge,
        trust: result.trust,
        bridgePath: result.bridgePath,
        err: result.error,
      },
      '[acp-threads] Pi bridge provisioning did not complete — the thread continues without OpenKnowledge tools',
    );
    this.appendPiBridgeFailure(record, ticket, requestId, state2, result.bridgePath, {
      bridge: result.bridge,
      trust: result.trust,
      ...(result.error !== undefined ? { detail: result.error } : {}),
    });
    return 'unavailable';
  }

  private appendPiBridgeFailure(
    record: ThreadRecord,
    ticket: LaunchTicket,
    requestId: string,
    state: PiBridgeThreadState,
    bridgePath: string,
    extra: { bridge?: PiBridgeWriteAction; trust?: PiTrustWriteAction; detail?: string },
  ): void {
    if (!isCurrentLaunch(record, ticket)) return;
    this.appendEvent(record, {
      kind: 'pi_bridge_status',
      requestId,
      state,
      bridgePath,
      ...extra,
      ts: Date.now(),
    });
  }

  private emitPiBridgeStatus(
    record: ThreadRecord,
    event: Extract<ThreadEvent, { kind: 'pi_bridge_status' }>,
  ): void {
    if (record.lastPiBridgeStatus === event.state) return;
    record.lastPiBridgeStatus = event.state;
    this.appendEvent(record, event);
  }

  private async settleProjectConfig(
    record: ThreadRecord,
    ticket: LaunchTicket,
    consentBudgetMs: number,
  ): Promise<void> {
    const checkProjectConfig = this.opts.checkProjectConfig;
    if (checkProjectConfig === undefined || !registryAgent(record.agentRef, 'claude-acp')) return;
    const threadId = record.info.threadId;
    let check: ProjectConfigCheck | null;
    try {
      check = await checkProjectConfig({ threadId, agent: record.agentRef, cwd: record.cwd });
    } catch (err) {
      this.opts.log.warn(
        { err, threadId },
        '[acp-threads] project config check failed; starting without the folder config',
      );
      record.projectConfig = { kind: 'safe', claudePluginDir: null };
      return;
    }
    if (check === null || !isCurrentLaunch(record, ticket)) return;
    const saved =
      this.projectTrust.get(check.brainId) ??
      (check.saved === undefined ? undefined : check.saved === 'trusted' ? 'granted' : 'declined');
    const decision =
      saved === undefined
        ? await this.requestProjectTrustConsent(record, crypto.randomUUID(), check, consentBudgetMs)
        : this.recordSavedProjectTrust(record, check, saved);
    if (!isCurrentLaunch(record, ticket)) return;
    if (decision === 'granted') {
      record.projectConfig = { kind: 'full' };
      return;
    }
    const safe = await check.safeMode().catch((err: unknown) => {
      this.opts.log.warn(
        { err, threadId },
        '[acp-threads] brain skills for a folder without trust failed; starting without them',
      );
      return { claudePluginDir: null };
    });
    if (!isCurrentLaunch(record, ticket)) return;
    record.projectConfig = { kind: 'safe', ...safe };
  }

  private recordSavedProjectTrust(
    record: ThreadRecord,
    check: ProjectConfigCheck,
    decision: 'granted' | 'declined',
  ): 'granted' | 'declined' {
    if (decision === 'granted') return decision;
    const requestId = crypto.randomUUID();
    this.appendProjectTrustRequest(record, requestId, check);
    this.appendEvent(record, {
      kind: 'project_trust_consent_resolved',
      requestId,
      decision,
      saved: true,
      ts: Date.now(),
    });
    return decision;
  }

  private appendProjectTrustRequest(
    record: ThreadRecord,
    requestId: string,
    check: ProjectConfigCheck,
  ): void {
    this.appendEvent(record, {
      kind: 'project_trust_consent_request',
      requestId,
      agentName: record.info.agent.name,
      brainId: check.brainId,
      brainName: check.brainName,
      found: check.found,
      complete: check.complete,
      ts: Date.now(),
    });
  }

  private requestProjectTrustConsent(
    record: ThreadRecord,
    requestId: string,
    check: ProjectConfigCheck,
    budgetMs: number,
  ): Promise<ThreadConsentDecision> {
    this.appendProjectTrustRequest(record, requestId, check);
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        record.pendingProjectTrustConsent.delete(requestId);
        this.appendEvent(record, {
          kind: 'project_trust_consent_resolved',
          requestId,
          decision: 'timeout',
          ts: Date.now(),
        });
        resolvePromise('timeout');
      }, budgetMs);
      timer.unref?.();
      record.pendingProjectTrustConsent.set(requestId, {
        resolve: (decision) => {
          if (decision === 'granted' || decision === 'declined')
            this.projectTrust.set(check.brainId, decision);
          resolvePromise(decision);
        },
        timer,
      });
    });
  }

  respondProjectTrustConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): void {
    const t = this.mustGet(threadId);
    const pending = t.pendingProjectTrustConsent.get(requestId);
    if (pending === undefined) return;
    t.pendingProjectTrustConsent.delete(requestId);
    clearTimeout(pending.timer);
    const decision = outcome.kind === 'granted' ? 'granted' : 'declined';
    this.appendEvent(t, {
      kind: 'project_trust_consent_resolved',
      requestId,
      decision,
      ts: Date.now(),
    });
    pending.resolve(decision);
  }

  private requestPiBridgeConsent(
    record: ThreadRecord,
    requestId: string,
    state: Extract<PiAcpBridgeProbe, { project: 'ready' }>,
    budgetMs: number,
  ): Promise<ThreadConsentDecision> {
    this.appendEvent(record, {
      kind: 'pi_bridge_consent_request',
      requestId,
      agentName: record.info.agent.name,
      bridgePath: state.bridgePath,
      cwd: state.canonicalCwd,
      otherExtensions: state.otherExtensions,
      ts: Date.now(),
    });
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        record.pendingPiBridgeConsent.delete(requestId);
        this.appendEvent(record, {
          kind: 'pi_bridge_consent_resolved',
          requestId,
          decision: 'timeout',
          ts: Date.now(),
        });
        resolvePromise('timeout');
      }, budgetMs);
      timer.unref?.();
      record.pendingPiBridgeConsent.set(requestId, { resolve: resolvePromise, timer });
    });
  }

  respondPiBridgeConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): void {
    const t = this.mustGet(threadId);
    const pending = t.pendingPiBridgeConsent.get(requestId);
    if (pending === undefined) return;
    t.pendingPiBridgeConsent.delete(requestId);
    clearTimeout(pending.timer);
    const decision = outcome.kind === 'granted' ? 'granted' : 'declined';
    this.appendEvent(t, {
      kind: 'pi_bridge_consent_resolved',
      requestId,
      decision,
      ts: Date.now(),
    });
    pending.resolve(decision);
  }

  private async startThread(
    record: ThreadRecord,
    ticket: LaunchTicket,
    consentBudgetMs: number = CONSENT_TIMEOUT_MS,
    acquisition: AcquisitionPolicy = 'reuse',
  ): Promise<void> {
    const connect = async (repairedLaunch?: ResolvedLaunch) => {
      try {
        return await this.connectAgent(
          record,
          ticket,
          consentBudgetMs,
          acquisition,
          repairedLaunch,
        );
      } catch (err) {
        await this.failConnection(record, ticket, err);
        return null;
      }
    };
    let handshake = await connect();
    if (handshake === null) return;
    let opened = await this.openNewSession(
      record,
      ticket,
      handshake,
      'park',
      consentBudgetMs,
      handshake.launch,
    );
    if (typeof opened === 'object') {
      if (!isCurrentLaunch(record, ticket)) return;
      await this.discardFailedLaunch(record);
      if (!isCurrentLaunch(record, ticket)) return;
      handshake = await connect(opened);
      if (handshake === null) return;
      opened = await this.openNewSession(record, ticket, handshake, 'park', consentBudgetMs);
    }
    const { launch } = handshake;
    if (opened !== true) {
      if (ownsLaunchFailure(record, ticket)) this.logOpenTimeline(record, ticket, launch.kind);
      return;
    }
    if (!isCurrentLaunch(record, ticket)) return;
    this.opts.log.info(
      {
        threadId: record.info.threadId,
        agentId: record.info.agent.id,
        launchKind: launch.kind,
        msToReady: Date.now() - record.info.createdAt,
      },
      '[acp-threads] agent ready',
    );
    this.logOpenTimeline(record, ticket, launch.kind);

    this.firstMessages.send(record);
    if (isCurrentLaunch(record, ticket) && launch.kind === 'npx')
      await launch.incompleteClaude?.confirm();
  }

  private logOpenTimeline(
    record: ThreadRecord,
    ticket: LaunchTicket,
    launchKind?: ResolvedLaunch['kind'],
  ): void {
    ticket.settledLog = { launchKind };
    const open: SettledOpen = {
      threadId: record.info.threadId,
      agentId: record.info.agent.id,
      openKind: ticket.openKind,
      launchKind,
      status: record.info.status,
      ...ticket.openTimeline.read(),
      ...(record.unclaimed ? { earlyStart: 'unclaimed' as const } : {}),
    };
    this.opts.log.info(open, '[acp-threads] agent open timeline');
    this.opts.onOpenSettled?.(open);
  }

  private async openAgentSession<T>(
    record: ThreadRecord,
    ticket: LaunchTicket,
    agent: AgentSession,
    init: InitializeResponse,
    target: SessionOpenTarget,
    consentBudgetMs: number,
    proceed: (session: OpenedSession) => Promise<T>,
    inputs: SessionInputs = this.startSessionInputs(record, ticket),
  ): Promise<
    | { readonly opened: true; readonly outcome: T }
    | { readonly opened: false; readonly failure: SessionOpenFailure }
    | 'superseded'
  > {
    let builtMcp: Awaited<ReturnType<AcpThreadManager['buildMcpServers']>>;
    try {
      const startBuild = () => {
        const effectiveConsentBudgetMs = preLaunchBudgetMs(ticket, consentBudgetMs);
        record.projectConfig = null;
        const checksProjectConfig =
          this.opts.checkProjectConfig !== undefined &&
          registryAgent(record.agentRef, 'claude-acp');
        return Promise.all([
          ticket.openTimeline.time('mcpServers', () =>
            this.buildMcpServers(record, ticket, init, effectiveConsentBudgetMs, inputs.harnessMcp),
          ),
          checksProjectConfig
            ? ticket.openTimeline.time('projectConfig', () =>
                this.settleProjectConfig(record, ticket, effectiveConsentBudgetMs),
              )
            : undefined,
        ]).then(([built]) => built);
      };
      if (ticket.replyBy !== null) {
        const remainingMs = ticket.replyBy - performance.now();
        const expired = () => {
          this.abandonTimedOutLaunch(record, ticket);
          return new SessionPrepWindowSpentError();
        };
        if (remainingMs <= 0) throw expired();
        builtMcp = await settleWithin(startBuild(), remainingMs, expired);
      } else {
        builtMcp = await startBuild();
      }
    } catch (err) {
      if (err instanceof SessionPrepWindowSpentError) {
        return { opened: false, failure: { kind: 'rejected', err } };
      }
      throw err;
    }
    const { servers: mcpServers } = builtMcp;
    if (!isCurrentLaunch(record, ticket)) return 'superseded';
    record.hostedMarker = builtMcp.hostedMarker;
    if (target.kind === 'new' && record.additionalDirectories === undefined) {
      record.additionalDirectories =
        record.attachmentDraftId !== undefined &&
        this.opts.globalDir !== null &&
        init.agentCapabilities?.sessionCapabilities?.additionalDirectories != null
          ? [attachmentDraftDirectory(this.opts.globalDir, record.attachmentDraftId)]
          : [];
    }
    const replay = { started: false };
    const sessionSpan: { end: (() => void) | null } = { end: null };
    let result: SessionOpenResult<Promise<T> | null>;
    try {
      result = await agent.openSession(target, {
        cwd: record.cwd,
        additionalDirectories: record.additionalDirectories ?? [],
        mcpServers,
        meta: () =>
          inputs.meta.then((meta) =>
            withProjectConfigMode(meta, record.agentRef, record.projectConfig),
          ),
        replayStarting: () => {
          replay.started = true;
          record.suppressUpdates = true;
          record.lastSuppressedAt = Date.now();
        },
        timingStarted: (method) => {
          sessionSpan.end = ticket.openTimeline.begin('session');
          ticket.openTimeline.noteSessionMethod(method);
        },
        answered: (session) => {
          sessionSpan.end?.();
          return replay.started ? null : proceed(session);
        },
      });
      if (!result.ok) sessionSpan.end?.();
      if (result.ok && replay.started)
        await ticket.openTimeline.time('replayQuiescence', () =>
          this.awaitReplayQuiescence(record),
        );
    } finally {
      if (replay.started) record.suppressUpdates = false;
    }
    if (!result.ok) return { opened: false, failure: result.failure };
    return { opened: true, outcome: await (result.answer ?? proceed(result.session)) };
  }

  private async openNewSession(
    record: ThreadRecord,
    ticket: LaunchTicket,
    {
      agent,
      init,
      session: inputs,
    }: Pick<StartedAgent, 'agent' | 'init'> & Partial<Pick<StartedAgent, 'session'>>,
    onAuthRequired: 'park' | 'report' = 'park',
    consentBudgetMs: number = CONSENT_TIMEOUT_MS,
    launch?: ResolvedLaunch,
  ): Promise<boolean | 'auth-required' | ResolvedLaunch> {
    record.info.availableCommands = null;
    const opening = await this.openAgentSession(
      record,
      ticket,
      agent,
      init,
      { kind: 'new', deadline: this.handshakeDeadline(ticket) },
      consentBudgetMs,
      (session) => this.startNewSession(record, ticket, agent, init, session),
      inputs,
    );
    if (opening === 'superseded') return false;
    if (opening.opened) return opening.outcome;
    return this.reportNewSessionFailure(
      record,
      ticket,
      init,
      opening.failure,
      onAuthRequired,
      launch,
    );
  }

  private async startNewSession(
    record: ThreadRecord,
    ticket: LaunchTicket,
    agent: AgentSession,
    init: InitializeResponse,
    session: OpenedSession,
  ): Promise<boolean> {
    if (!isCurrentLaunch(record, ticket)) return false;
    record.sessionId = session.sessionId;
    record.info.resumable = resumableFromCapabilities(init);
    record.envNotePending = true;
    if (!record.unclaimed) {
      this.persistence.queueMetaWrite(record.info.threadId, this.buildMeta(record));
    }
    if (session.modes !== null) {
      record.info.modes = session.modes;
      this.emitInfo(record);
    }
    if (session.configOptions !== null) {
      record.info.configOptions = session.configOptions;
      this.emitInfo(record);
    }
    if (!isCurrentLaunch(record, ticket)) return false;

    const endSessionSettings = ticket.openTimeline.begin('sessionSettings');
    let defaultMode =
      record.projectConfig?.kind === 'safe'
        ? 'default'
        : record.agentCli === undefined
          ? undefined
          : BRAIN_CLI_DEFAULT_MODES[record.agentRef.id];
    for (
      let saved = record.newChatSettings;
      saved !== undefined || defaultMode !== undefined;
      saved = record.newChatSettings
    ) {
      record.newChatSettings = undefined;
      if (!(await this.applyNewChatSettings(record, agent, saved, ticket, defaultMode)))
        return false;
      defaultMode = undefined;
    }

    endSessionSettings();
    this.transition(record, 'session-opened');
    return true;
  }

  private async reportNewSessionFailure(
    record: ThreadRecord,
    ticket: LaunchTicket,
    init: InitializeResponse,
    openFailure: SessionOpenFailure,
    onAuthRequired: 'park' | 'report',
    launch: ResolvedLaunch | undefined,
  ): Promise<false | 'auth-required' | ResolvedLaunch> {
    const err =
      openFailure.kind === 'unsupported'
        ? unsupportedSession(openFailure.cause, record.info.agent.name)
        : openFailure.err;
    const agentMessage = agentErrorMessage(err);
    if (openFailure.kind === 'auth-required') {
      const detail = `sign in required: ${agentMessage}`;
      const authFailure: ThreadFailureDetail = {
        reason: 'auth-required',
        agentMessage,
        machineDetail: authMachineDetail(err, record),
        authMethods: threadAuthMethods(init.authMethods, record.terminalAuthBase),
      };
      if (!isCurrentLaunch(record, ticket)) {
        this.logSuppressedStatus(record, 'auth_required', detail, authFailure);
        return false;
      }
      if (onAuthRequired === 'report') return 'auth-required';
      this.transition(record, 'auth-required', detail, authFailure);
      return false;
    }
    let explanation: Extract<ThreadFailureDetail, { reason: 'session-setup' }>['explanation'];
    let installReason: ThreadInstallFailureReason | undefined;
    let failureMessage = agentMessage;
    let setupDetail = agentErrorData(err);
    if (
      launch?.kind === 'npx' &&
      launch.incompleteClaude !== undefined &&
      isCurrentLaunch(record, ticket)
    ) {
      try {
        const recovered = await this.agentStart.recoverWindowsClaude(record, ticket, launch, err);
        if (recovered !== null && recovered !== 'omitted') return recovered;
        if (recovered === 'omitted') explanation = 'windows-runtime-omitted';
      } catch (recoveryError) {
        if (isAgentInstallFailure(recoveryError)) {
          installReason = recoveryError.installReason;
          failureMessage = `Could not install ${launch.incompleteClaude.nativeSpec}.`;
          setupDetail = joinMachineDetail({
            primary: setupDetail ?? agentMessage,
            tail: [recoveryError.message, recoveryError.machineDetail].filter(Boolean).join('\n'),
          });
        } else {
          this.opts.log.error(
            { err: recoveryError, threadId: record.info.threadId },
            '[acp-threads] Windows Claude runtime repair failed',
          );
          setupDetail = joinMachineDetail({
            primary: setupDetail ?? agentMessage,
            tail: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
          });
        }
      }
    }
    const ownsStderrTail = ownsLaunchFailure(record, ticket) || isThreadClosed(record);
    await this.failLaunch(record, ticket, `session setup failed: ${failureMessage}`, {
      ...(installReason === undefined
        ? {
            reason: 'session-setup' as const,
            ...(explanation === undefined ? {} : { explanation }),
          }
        : { reason: 'connect' as const, installReason }),
      agentMessage: failureMessage,
      machineDetail: joinMachineDetail({
        primary: setupDetail,
        tail: ownsStderrTail ? await stderrTailDetail(record) : undefined,
      }),
    });
    return false;
  }

  async resumeThread(
    threadId: string,
    prompt?: string,
    attachments?: readonly AttachmentPart[],
    clickLead?: ThreadClickLead,
  ): Promise<ThreadInfo> {
    if (this.destroyed) throw new ThreadOpError('capacity', 'server is shutting down');
    const t = this.mustGet(threadId);
    this.admit(t, 'resume');
    t.restart = 'resuming';
    let releasePlace = (): void => {};
    const openTimeline = new OpenTimeline(this.openClock, clickLead);
    const prepared = this.launches.prepare(t.agentRef);
    const cloudMcpCheck = prepared.cloudMcp(openTimeline);
    const startedAt = Date.now();
    const replyBy = performance.now() + this.retryReplyWithinMs;
    try {
      releasePlace = await this.takePlace();
      const [savedLog, lookedUp] = await Promise.allSettled([
        openTimeline.time('savedLog', () => this.ensureLogResolved(t)),
        openTimeline.time('registry', () => prepared.agent()),
      ]);
      if (savedLog.status === 'rejected') throw savedLog.reason;
      if (lookedUp.status === 'rejected') throw lookedUp.reason;
      await settleArchivedPicks(t);
      if (this.destroyed) throw new ThreadOpError('capacity', 'server is shutting down');
      const sessionId = t.sessionId;
      const { info: agentInfo } = lookedUp.value;
      const ticket = beginLaunch(t, 'resume', openTimeline, prepared, cloudMcpCheck, replyBy);
      t.info.agent = agentInfo;
      t.info.archived = false;
      releasePlace();
      t.info.availableCommands = null;
      t.stderrTail = [];
      if (t.openTurnOnDisk !== null) {
        const ts = t.openTurnOnDisk.lastTs ?? Date.now();
        t.openTurnOnDisk = null;
        this.appendEvent(t, { kind: 'turn_ended', stopReason: 'cancelled', ts });
      }
      this.firstMessages.showAtResume(t, launchFirstMessage({ prompt, attachments }));
      this.transition(t, 'resume');
      const savedSettings: SavedSessionSettings = {
        modes: t.info.modes,
        configOptions: t.info.configOptions,
      };
      t.settingsBeforeResume = savedSettings;
      let workspacePrepared = false;
      try {
        if (sessionId === null) {
          this.opts.log.warn(
            { threadId, agentId: t.info.agent.id, cause: 'no-session' },
            '[acp-threads] thread is not resumable',
          );
          throw new ThreadOpError(
            'resume-unsupported',
            'this thread never completed an agent session',
          );
        }
        this.opts.onChatOpened?.();
        const resumedIn =
          (await openTimeline.time('workspace', async () =>
            this.opts.onThreadCreate?.(t.agentRef, threadId, t.cwd),
          )) ?? t.cwd;
        workspacePrepared = true;
        if (resumedIn !== t.cwd) t.cwdBeforeResume = t.cwd;
        t.cwd = resumedIn;
        const handshake = await this.connectAgent(
          t,
          ticket,
          BLOCKING_CONSENT_TIMEOUT_MS,
          'retry-remembered-install-failure',
        );
        if (handshake === null) throw threadClosedDuring('resume');
        const { agent, init, launch } = handshake;
        t.info.resumable = resumableFromCapabilities(init);
        const resumeWith = async (session: OpenedSession): Promise<void> => {
          if (!isCurrentLaunch(t, ticket)) throw threadClosedDuring('resume');
          t.sessionId = session.sessionId;
          t.cwdBeforeResume = null;
          const resumedConfig: Record<string, string | boolean> = Object.fromEntries(
            (savedSettings.configOptions ?? []).map((option) => [option.id, option.currentValue]),
          );
          const resumedModeId = savedSettings.modes?.currentModeId;
          const { modes, configOptions } = session;
          if (modes !== null) t.info.modes = modes;
          if (configOptions !== null) t.info.configOptions = configOptions;
          const replayRanPastWindow =
            session.method === 'session/load' && session.answeredAt >= replyBy;
          const resumed = await ticket.openTimeline.time('sessionSettings', () =>
            settleWithin(
              this.applySessionSettings(t, ticket, agent, {
                configOptions: resumedConfig,
                mode: resumedModeId,
                ...(t.projectConfig?.kind === 'safe' ? { defaultMode: 'default' } : {}),
                stateUnknown: { configOptions: configOptions === null, mode: modes === null },
              }),
              replayRanPastWindow ? RESUME_STALL_AFTER_WINDOW_MS : replyBy - performance.now(),
              () => new HandshakeWindowSpentError(),
            ),
          );
          if (!resumed) throw threadClosedDuring('resume');
          t.settingsBeforeResume = null;
          if (t.envFingerprint !== contextFingerprint(this.environmentContext(t)))
            t.envNotePending = true;
          this.transition(t, 'session-resumed');
          this.opts.log.info(
            {
              threadId,
              agentId: t.info.agent.id,
              method: session.method,
              msToResumed: Date.now() - startedAt,
            },
            '[acp-threads] thread resumed',
          );
          this.logOpenTimeline(t, ticket, launch.kind);
          this.firstMessages.send(t);
          t.restart = 'idle';
        };
        const opening = await this.openAgentSession(
          t,
          ticket,
          agent,
          init,
          {
            kind: 'saved',
            sessionId,
            deadline: this.handshakeDeadline(ticket),
            replayStallMs: RESUME_STALL_AFTER_WINDOW_MS,
          },
          BLOCKING_CONSENT_TIMEOUT_MS,
          resumeWith,
          handshake.session,
        );
        if (opening === 'superseded') throw threadClosedDuring('resume');
        if (opening.opened) return { ...t.info };
        const { failure } = opening;
        if (failure.kind !== 'unsupported') throw failure.err;
        if (failure.cause === 'no-resume-capability') {
          this.opts.log.warn(
            { threadId, agentId: t.info.agent.id, cause: failure.cause },
            '[acp-threads] thread is not resumable',
          );
        }
        throw unsupportedSession(failure.cause, t.info.agent.name);
      } catch (err) {
        const stillCurrent = isCurrentLaunch(t, ticket);
        let ownedFailure = false;
        try {
          const failure = await connectionFailureDetail(err, t, true);
          ownedFailure = ownsLaunchFailure(t, ticket);
          await this.abortResume(t, failure);
        } finally {
          if (t.cwdBeforeResume !== null) {
            t.cwd = t.cwdBeforeResume;
            t.cwdBeforeResume = null;
          }
        }
        if (stillCurrent) this.logOpenTimeline(t, ticket);
        if (!ownedFailure) throw threadClosedDuring('resume');
        if (err instanceof ThreadOpError || !workspacePrepared) throw err;
        if (
          err instanceof HandshakeTimeoutError ||
          err instanceof HandshakeWindowSpentError ||
          err instanceof SessionPrepWindowSpentError
        ) {
          throw new ThreadOpError(
            'spawn-failed',
            `couldn't resume the previous session: ${err.message}`,
          );
        }
        if (isAgentInstallFailure(err)) {
          throw new ThreadOpError('install-failed', err.message, {
            installReason: err.installReason,
          });
        }
        if (err instanceof AgentLaunchError || err instanceof LauncherArgumentError) {
          throw new ThreadOpError('spawn-failed', err.message);
        }
        this.opts.log.warn(
          { threadId, ...(hasSessionAttachments(t) ? { kind: 'session-rejected' } : { err }) },
          '[acp-threads] resume rejected by the agent',
        );
        throw new ThreadOpError(
          'resume-unsupported',
          `couldn't resume the previous session: ${agentErrorMessage(err)}`,
        );
      } finally {
        ticket.replyBy = null;
      }
    } finally {
      releasePlace();
      t.restart = 'idle';
    }
  }

  async retryThread(threadId: string): Promise<ThreadInfo> {
    const restarted = await this.restartAgent(
      threadId,
      performance.now() + this.retryReplyWithinMs,
    );
    const t = this.mustGet(threadId);
    this.drainIfIdle(t);
    return withCurrentQueue(restarted, t);
  }

  private async restartAgent(threadId: string, replyBy: number | null): Promise<ThreadInfo> {
    if (this.destroyed) throw new ThreadOpError('capacity', 'server is shutting down');
    const t = this.mustGet(threadId);
    this.admit(t, 'retry');
    const prepared = this.launches.prepare(t.agentRef);
    const { info: agentInfo } = await prepared.agent();
    if (this.destroyed) throw new ThreadOpError('capacity', 'server is shutting down');
    this.admit(t, 'retry');
    t.restart = 'retrying';
    const openTimeline = new OpenTimeline(this.openClock);
    const ticket = beginLaunch(
      t,
      'retry',
      openTimeline,
      prepared,
      prepared.cloudMcp(openTimeline),
      replyBy,
    );
    t.sessionBeforeRestart = {
      sessionId: t.sessionId,
      resumable: t.info.resumable,
    };
    try {
      this.launches.rereadLoginShellPath();
      this.launches.installs.forget(t.info.agent);
      this.logTurnCancelled(t);
      await this.teardownFailedAgent(t);
      t.info.agent = agentInfo;
      t.stderrTail = [];
      this.endAbandonedTurn(t);
      this.transition(t, 'retry');
      try {
        await this.startThread(t, ticket, BLOCKING_CONSENT_TIMEOUT_MS, 'reacquire');
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.transition(t, 'launch-failed', detail, { reason: 'connect', agentMessage: detail });
        throw new ThreadOpError('spawn-failed', detail);
      }
      if (!ownsLaunchFailure(t, ticket)) throw threadClosedDuring('retry');
      const settled = this.getInfo(threadId)?.status;
      if (settled === 'ready' || settled === 'running') {
        this.opts.log.info(
          { threadId, agentId: t.info.agent.id },
          '[acp-threads] thread retry succeeded',
        );
        return { ...t.info };
      }
      throw new ThreadOpError('spawn-failed', lastFailureMessage(t) ?? 'the agent failed to start');
    } finally {
      ticket.replyBy = null;
      if (this.threads.has(threadId) && this.endRestart(t)) this.emitInfo(t);
      t.restart = 'idle';
    }
  }

  private refusal(t: ThreadRecord, command: ThreadCommand): ThreadRefusal | null {
    return refuseThreadCommand(
      {
        phase: threadPhase(t),
        restart: t.restart,
        signingIn: t.authInFlight,
        status: t.info.status,
        session:
          t.sessionId !== null && hasLiveConnection(t) && t.turn.kind !== 'agent-gone'
            ? 'open'
            : 'none',
      },
      command,
    );
  }

  private admit(t: ThreadRecord, command: ThreadCommand): void {
    const refused = this.refusal(t, command);
    if (refused !== null) throw new ThreadRefusalError(refused);
  }

  terminalAuthLaunch(threadId: string, methodId: string): ThreadAuthTerminalLaunch {
    const t = this.mustGet(threadId);
    const launch = terminalAuthLaunch(t.agent?.init?.authMethods, t.terminalAuthBase, methodId);
    if (launch === null) {
      throw new ThreadOpError('not-ready', 'this agent offers no terminal sign-in by that name');
    }
    return launch;
  }

  async authenticateThread(threadId: string, methodId: string): Promise<ThreadInfo> {
    if (this.destroyed) throw new ThreadOpError('capacity', 'server is shutting down');
    const t = this.mustGet(threadId);
    this.admit(t, 'sign-in');
    const agent = t.agent;
    const conn = agent?.conn ?? null;
    const init = agent?.init ?? null;
    const ticket = t.launchTicket;
    if (agent === null || conn === null || init === null || agent.exited || ticket === null) {
      throw new ThreadOpError(
        'agent-exited',
        `${t.info.agent.name} is no longer running — use Retry to start it again`,
      );
    }
    t.authInFlight = true;
    t.authStderr = [];
    t.info.signInOutput = undefined;
    try {
      this.transition(t, 'sign-in');
      try {
        await this.requestAuthenticate(conn, methodId);
      } catch (err) {
        await t.drainStderr?.();
        if (isThreadClosed(t)) throw threadClosedDuring('sign-in');
        if (connectionOf(t) !== conn) throw threadRestartedDuringSignIn();
        const timedOut = err instanceof AuthenticateTimeoutError;
        const message = timedOut
          ? `the sign-in didn't complete in time — try again`
          : agentErrorMessage(err);
        if (agentExited(t)) throw new ThreadOpError('agent-exited', message);
        this.transition(t, 'sign-in-failed', `sign-in failed: ${message}`, {
          reason: 'auth-required',
          agentMessage: message,
          machineDetail: authMachineDetail(err, t),
          authMethods: threadAuthMethods(init.authMethods, t.terminalAuthBase),
        });
        throw new ThreadOpError('not-ready', message);
      }
      if (isThreadClosed(t)) throw threadClosedDuring('sign-in');
      if (connectionOf(t) !== conn) throw threadRestartedDuringSignIn();
      const opened = await this.openNewSession(
        t,
        ticket,
        { agent, init },
        'report',
        BLOCKING_CONSENT_TIMEOUT_MS,
      );
      if (opened === 'auth-required') {
        this.opts.log.info(
          { threadId, agentId: t.info.agent.id, methodId },
          '[acp-threads] signed in but session still refused — relaunching the agent',
        );
        this.closeSignInCapture(t);
        try {
          const relaunched = await this.restartAgent(threadId, null);
          t.authInFlight = false;
          this.drainIfIdle(t);
          return withCurrentQueue(relaunched, t);
        } catch (err) {
          if (this.threads.has(threadId)) {
            this.transition(t, 'sign-in-failed', `sign in required: ${agentErrorMessage(err)}`, {
              reason: 'auth-required',
              agentMessage: agentErrorMessage(err),
              machineDetail: authMachineDetail(err, t),
              authMethods: threadAuthMethods(init.authMethods, t.terminalAuthBase),
            });
          }
          throw err;
        }
      }
      if (opened !== true) {
        if (isThreadClosed(t)) throw threadClosedDuring('sign-in');
        if (!isCurrentLaunch(t, ticket)) throw threadRestartedDuringSignIn();
        throw new ThreadOpError(
          'not-ready',
          lastFailureMessage(t) ?? `${t.info.agent.name} still couldn't start a conversation`,
        );
      }
      this.opts.log.info(
        { threadId, agentId: t.info.agent.id, methodId },
        '[acp-threads] thread signed in',
      );
      t.authInFlight = false;
      this.drainIfIdle(t);
      return { ...t.info };
    } finally {
      t.authInFlight = false;
      this.closeSignInCapture(t);
    }
  }

  private abandonTimedOutLaunch(record: ThreadRecord, ticket: LaunchTicket): void {
    if (!isCurrentLaunch(record, ticket)) return;
    ticket.timedOut = true;
    record.launchTicket = null;
    this.failPendingConsents(record);
  }

  private handshakeDeadline(ticket: LaunchTicket): HandshakeDeadline {
    let usedWindow = false;
    return {
      remainingMs: () => {
        if (ticket.replyBy === null) {
          usedWindow = false;
          return this.handshakeTimeoutMs;
        }
        const windowMs = ticket.replyBy - performance.now();
        usedWindow = windowMs < this.handshakeTimeoutMs;
        return usedWindow ? windowMs : this.handshakeTimeoutMs;
      },
      onTimeout: () =>
        usedWindow
          ? new HandshakeWindowSpentError()
          : new HandshakeTimeoutError(this.handshakeTimeoutMs),
      onPrepTimeout: () => new SessionPrepWindowSpentError(),
    };
  }

  private async requestAuthenticate(conn: ClientConnection, methodId: string): Promise<void> {
    await settleWithin(
      conn.agent.request(acpMethods.agent.authenticate, { methodId }),
      this.authenticateTimeoutMs,
      () => new AuthenticateTimeoutError(),
    );
  }

  private async abortResume(t: ThreadRecord, failure: ThreadFailureDetail): Promise<void> {
    t.launchTicket = null;
    restoreSettingsBeforeResume(t);
    if (isThreadClosed(t)) {
      await this.stopFailedAgent(t);
      this.transition(t, 'resume-failed', 'resume failed', failure);
      return;
    }
    t.closed = true;
    t.suppressUpdates = false;
    this.failPendingPermissions(t, 'exited');
    this.failPendingConsents(t);
    await this.stopAgentProcess(
      t,
      '[acp-threads] terminal cleanup on failed-resume teardown failed',
      DESTROY_KILL_GRACE_MS,
      'background',
    );
    t.closed = false;
    this.stepTurn(t, { kind: 'abandoned' });
    this.opts.agentPresenceBroadcaster?.clearPresence(this.presenceKey(t));
    t.info.archived = true;
    this.applyStatus(t, 'resume-failed', 'resume failed', failure);
    this.flushBroadcast(t);
    this.persistence.queueMetaWrite(t.info.threadId, this.buildMeta(t));
    await this.persistence.whenIdle(t.info.threadId);
    await this.opts.onSessionEnd?.(t.info.threadId, t.cwd);
    this.releaseSavedEvents(t);
  }

  private async awaitReplayQuiescence(t: ThreadRecord): Promise<void> {
    const deadline = Date.now() + RESUME_REPLAY_MAX_WAIT_MS;
    while (Date.now() - t.lastSuppressedAt < RESUME_REPLAY_QUIESCENCE_MS && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  sendPrompt(
    threadId: string,
    content: string,
    attachments?: readonly AttachmentPart[],
    shownAs?: string,
    claimedResendOfSeq?: number,
  ): void {
    const t = this.mustGet(threadId);
    this.admit(t, 'prompt');
    const queued = !this.startsTurnNow(t);
    const queue = t.info.queue ?? [];
    if (queued && queue.length >= MAX_QUEUED_PROMPTS) {
      throw new ThreadRefusalError(queueFull(MAX_QUEUED_PROMPTS));
    }
    const resendOfSeq =
      claimedResendOfSeq !== undefined &&
      t.userMessageDigests.get(claimedResendOfSeq) ===
        userMessageDigest(userMessageEvent(content, attachments, shownAs))
        ? claimedResendOfSeq
        : undefined;
    if (claimedResendOfSeq !== undefined && resendOfSeq === undefined) {
      this.opts.log.warn(
        {
          threadId,
          claimedResendOfSeq,
          indexed: t.userMessageDigests.get(claimedResendOfSeq) !== undefined,
        },
        '[acp-threads] resend claim not honoured; recorded as a new message',
      );
    }
    if (queued) {
      const entry: QueuedMessage = { id: crypto.randomUUID(), content, ts: Date.now() };
      if (shownAs !== undefined) entry.shownAs = shownAs;
      if (attachments !== undefined && attachments.length > 0) entry.attachments = attachments;
      if (resendOfSeq !== undefined) entry.resendOfSeq = resendOfSeq;
      t.info.queue = [...queue, entry];
      t.info.lastActivityAt = Date.now();
      this.emitInfo(t);
      return;
    }
    this.dispatchPrompt(t, { content, attachments, shownAs, resendOfSeq });
  }

  steerPrompt(threadId: string, content: string, attachments?: readonly AttachmentPart[]): void {
    const t = this.mustGet(threadId);
    this.admit(t, 'prompt');
    this.steerWith(t, steerMessage({ content, attachments }));
  }

  sendQueuedNow(threadId: string, id: string): boolean {
    const t = this.mustGet(threadId);
    const queue = t.info.queue ?? [];
    const message = queue.find((m) => m.id === id);
    if (message === undefined) return false;
    this.admit(t, 'prompt');
    const parked = t.turn.kind === 'steering' ? t.turn.steer : null;
    const rest = queue.filter((m) => m.id !== id);
    const next = parked === null ? rest : [queuedFromSteer(parked), ...rest];
    t.info.queue = next.length > 0 ? next : undefined;
    this.steerWith(t, steerMessage(message));
    return true;
  }

  private steerWith(t: ThreadRecord, steer: SteerMessage): void {
    if (t.turn.kind === 'idle') {
      this.dispatchPrompt(t, steer);
      return;
    }
    const { agent, sessionId } = t;
    const route = this.steerRoute(t);
    if (route !== 'cancel-and-resend' && agent !== null && sessionId !== null) {
      const request = this.nextTurnRequest();
      if (
        steer.content.startsWith('/') &&
        THREAD_TURN_TRANSITIONS.joined[t.turn.kind].kind === 'move'
      ) {
        if ((t.info.queue ?? []).length >= MAX_QUEUED_PROMPTS) {
          throw new ThreadRefusalError(queueFull(MAX_QUEUED_PROMPTS));
        }
        this.requeueAtHead(t, request, steer, false, 'not-shown');
        return;
      }
      if (this.stepTurn(t, { kind: 'joined', request }).kind === 'move') {
        t.info.lastActivityAt = Date.now();
        this.opts.log.info(
          { threadId: t.info.threadId, agentId: t.info.agent.id, route },
          '[acp-threads] steer joined the running turn',
        );
        if (route === 'concurrent-prompt') {
          this.promptIntoTurn(t, agent, sessionId, request, steer);
        } else {
          this.steerIntoTurn(t, agent, sessionId, request, steer);
        }
        return;
      }
    }
    this.parkAndCancel(t, steer);
  }

  private steerRoute(t: ThreadRecord): SteerRoute {
    const capabilities = (this.opts.agentCapabilities ?? agentCapabilities)(t.agentRef.id);
    return steerRouteFor(t.agent?.init ?? null, capabilities.steering);
  }

  private writeInOrder<Answer>(
    t: ThreadRecord,
    agent: AgentSession,
    wireText: string,
    attachments: readonly AttachmentPart[] | undefined,
    write: (
      blocks: ContentBlock[],
      conn: ClientConnection,
      dropped: DroppedParts,
    ) => Promise<Answer>,
    opensTurn = false,
  ): Promise<Answer> {
    const prepare = () =>
      this.preparePromptBlocks(t, agent, wireText, attachments, (blocks, conn, dropped) => ({
        answer: write(blocks, conn, dropped),
      }));
    const written = opensTurn ? prepare() : t.steerWire.then(prepare);
    t.steerWire = written.then(
      () => undefined,
      () => undefined,
    );
    return written.then(({ answer }) => answer);
  }

  private promptIntoTurn(
    t: ThreadRecord,
    agent: AgentSession,
    sessionId: string,
    request: TurnRequestId,
    steer: SteerMessage,
  ): void {
    this.echoUserMessage(t, steer.content, steer.attachments, steer.shownAs, steer.resendOfSeq);
    const echoedSeq = t.info.lastSeq;
    this.emitInfo(t);
    const sent = this.writeInOrder(
      t,
      agent,
      steer.content,
      steer.attachments,
      (blocks, conn, dropped) => {
        if (turnCancelRequested(t.turn)) throw new PromptCancelledBeforeDispatchError();
        this.noteAttachmentsNotSent(t, steer.attachments, dropped);
        return settleAfterEarlierUpdates(
          conn.agent.request(acpMethods.agent.session.prompt, { sessionId, prompt: blocks }),
        );
      },
    );
    sent
      .then(
        (response) => {
          this.settleTurnRequest(t, agent, request, {
            kind: 'stopped',
            stopReason: response.stopReason,
          });
        },
        (error: unknown) => {
          const home = this.undeliveredSteerHomeNow(t, agent, request);
          const ended = this.settleTurnRequest(t, agent, request, { kind: 'failed', error });
          if (ended || home !== 'queue-head') return;
          this.opts.log.warn(
            { threadId: t.info.threadId, agentId: t.info.agent.id, err: error },
            '[acp-threads] the agent refused a prompt sent into its running turn; it goes next',
          );
          this.requeueAtHead(t, request, { ...steer, resendOfSeq: echoedSeq }, false, 'shown');
        },
      )
      .catch((err: unknown) => {
        this.opts.log.error({ err, threadId: t.info.threadId }, '[acp-threads] turn end failed');
      });
  }

  private steerIntoTurn(
    t: ThreadRecord,
    agent: AgentSession,
    sessionId: string,
    request: TurnRequestId,
    steer: SteerMessage,
  ): void {
    this.emitInfo(t);
    const unanswered = new Promise<SteeringOutcome>((resolve) => {
      t.unansweredSteers.set(request, () => resolve({ kind: 'returned', why: 'unanswered' }));
    });
    this.armSteerBackstop(t);
    const answered = this.writeInOrder(
      t,
      agent,
      steer.content,
      steer.attachments,
      (blocks, conn, dropped) => {
        if (!t.unansweredSteers.has(request) || turnCancelRequested(t.turn)) {
          return Promise.resolve<SteeringOutcome>({
            kind: 'returned',
            why: 'rejected',
            detail: 'stopped before it was sent',
          });
        }
        this.noteAttachmentsNotSent(t, steer.attachments, dropped);
        return requestSteering(conn.agent, sessionId, blocks);
      },
    ).catch(
      (error: unknown): SteeringOutcome => ({
        kind: 'returned',
        why: 'rejected',
        detail: agentErrorMessage(error),
      }),
    );
    Promise.race([answered, unanswered])
      .then(async (outcome) => {
        t.unansweredSteers.delete(request);
        if (isThreadClosed(t)) return;
        if (outcome.kind === 'delivered') {
          this.opts.log.info(
            { threadId: t.info.threadId, agentId: t.info.agent.id },
            '[acp-threads] the agent took the steer into its running turn',
          );
          this.echoUserMessage(
            t,
            steer.content,
            steer.attachments,
            steer.shownAs,
            steer.resendOfSeq,
          );
          this.emitInfo(t);
        } else {
          this.keepUndeliveredSteer(t, agent, request, steer, outcome);
        }
        await afterEarlierUpdates();
        this.settleTurnRequest(t, agent, request, null);
      })
      .catch((err: unknown) => {
        this.opts.log.error({ err, threadId: t.info.threadId }, '[acp-threads] turn end failed');
      });
  }

  private undeliveredSteerHomeNow(
    t: ThreadRecord,
    agent: AgentSession,
    request: TurnRequestId,
  ): UndeliveredSteerHome {
    if (t.agent !== agent || !hasLiveConnection(t)) return 'queue-head-held';
    return undeliveredSteerHome(t.turn, request);
  }

  private keepUndeliveredSteer(
    t: ThreadRecord,
    agent: AgentSession,
    request: TurnRequestId,
    steer: SteerMessage,
    outcome: Extract<SteeringOutcome, { kind: 'returned' }>,
  ): void {
    const home = this.undeliveredSteerHomeNow(t, agent, request);
    this.opts.log.info(
      {
        threadId: t.info.threadId,
        agentId: t.info.agent.id,
        why: outcome.why,
        detail: outcome.detail,
        home,
      },
      '[acp-threads] steer not taken into the running turn',
    );
    if (home === 'transcript') {
      this.echoUserMessage(t, steer.content, steer.attachments, steer.shownAs, steer.resendOfSeq);
      this.emitInfo(t);
      return;
    }
    this.requeueAtHead(t, request, steer, home === 'queue-head-held', 'not-shown');
  }

  private requeueAtHead(
    t: ThreadRecord,
    request: TurnRequestId,
    steer: SteerMessage,
    held: boolean,
    transcript: ReturnedSteerTranscript,
  ): void {
    const queue = t.info.queue ?? [];
    const entry: QueuedMessage = held
      ? { ...queuedFromSteer(steer), held: true }
      : queuedFromSteer(steer);
    const firstNotReturned = queue.findIndex((m) => !t.returnedSteers.has(m.id));
    const returnedEnd = firstNotReturned === -1 ? queue.length : firstNotReturned;
    const queued = new Set(queue.map((m) => m.id));
    const firstSentLater = queue
      .slice(0, returnedEnd)
      .findIndex((m) => (t.returnedSteers.get(m.id)?.request ?? request) > request);
    const at = firstSentLater === -1 ? returnedEnd : firstSentLater;
    t.info.queue = [...queue.slice(0, at), entry, ...queue.slice(at)];
    t.returnedSteers = new Map([
      ...[...t.returnedSteers].filter(([id]) => queued.has(id)),
      [entry.id, { request, transcript }],
    ]);
    this.emitInfo(t);
  }

  private keepReturnedSteersInTranscript(t: ThreadRecord): void {
    for (const m of t.info.queue ?? []) {
      if (t.returnedSteers.get(m.id)?.transcript !== 'not-shown') continue;
      this.echoUserMessage(t, m.content, m.attachments, m.shownAs, m.resendOfSeq);
    }
  }

  private parkAndCancel(t: ThreadRecord, steer: SteerMessage): void {
    if (this.stepTurn(t, { kind: 'steer', steer }).kind === 'refuse') throw noLiveSession();
    t.info.lastActivityAt = Date.now();
    this.emitInfo(t);
    this.sendCancel(t, 'steered');
  }

  private nextTurnRequest(): TurnRequestId {
    this.turnRequests += 1;
    return this.turnRequests as TurnRequestId;
  }

  private stepTurn(t: ThreadRecord, event: ThreadTurnEvent): ThreadTurnResult {
    const from = t.turn;
    const { result, next } = stepThreadTurn(from, event);
    if (result.kind !== 'move' && result.kind !== 'end') return result;
    t.turn = next;
    if (from.kind === 'steering' || next.kind === 'steering') {
      t.info.steer = next.kind === 'steering' ? next.steer : undefined;
    }
    if (from.kind === 'stalled' || next.kind === 'stalled') {
      t.info.stalledSince = next.kind === 'stalled' ? next.silentSince : undefined;
    }
    if (from.kind === 'steering') this.disarmSteerTimer(t);
    if (from.kind === 'running' && next.kind !== 'running') this.disarmStallTimer(t);
    if (next.kind === 'steering') this.armSteerTimer(t);
    else this.armSteerBackstop(t);
    if (next.kind === 'running' && from.kind !== 'running') this.armStallTimer(t);
    if (next.kind === 'idle') this.settleToolCalls(t);
    else if (t.resumedTurn !== null) this.armResumedQuiet(t);
    if (next.kind !== from.kind) {
      const now = Date.now();
      reportAcpTransition(this.opts.log, 'turn', {
        threadId: t.info.threadId,
        agentId: t.info.agent.id,
        trigger: event.kind,
        from: from.kind,
        to: next.kind,
        durationMs: now - t.turnSince,
      });
      t.turnSince = now;
    }
    return result;
  }

  private armSteerTimer(t: ThreadRecord): void {
    this.disarmSteerTimer(t);
    const timer = setTimeout(() => this.steerTimerFired(t), this.steerStallMs);
    timer.unref?.();
    t.steerStallTimer = timer;
  }

  private onlySteersHoldTurn(t: ThreadRecord): boolean {
    if (t.turn.kind === 'idle') return false;
    for (const request of t.turn.open) if (!t.unansweredSteers.has(request)) return false;
    return true;
  }

  private armSteerBackstop(t: ThreadRecord): void {
    if (t.turn.kind === 'steering') return;
    if (!this.onlySteersHoldTurn(t)) this.disarmSteerTimer(t);
    else if (t.steerStallTimer === null) this.armSteerTimer(t);
  }

  private steerTimerFired(t: ThreadRecord): void {
    t.steerStallTimer = null;
    if (t.closed) return;
    this.demoteStalledSteer(t);
    if (!this.onlySteersHoldTurn(t)) return;
    this.opts.log.warn(
      { threadId: t.info.threadId, agentId: t.info.agent.id, steers: t.unansweredSteers.size },
      '[acp-threads] the agent never answered a steer; it goes next',
    );
    const givenUp = [...t.unansweredSteers.values()];
    t.unansweredSteers.clear();
    for (const giveUp of givenUp) giveUp();
  }

  private demoteStalledSteer(t: ThreadRecord): void {
    const from = t.turn;
    if (this.stepTurn(t, { kind: 'steer-stalled' }).kind !== 'move' || from.kind !== 'steering') {
      return;
    }
    t.info.queue = [queuedFromSteer(from.steer), ...(t.info.queue ?? [])];
    this.emitInfo(t);
  }

  private disarmSteerTimer(t: ThreadRecord): void {
    if (t.steerStallTimer === null) return;
    clearTimeout(t.steerStallTimer);
    t.steerStallTimer = null;
  }

  private armStallTimer(t: ThreadRecord, delayMs = this.turnStallMs): void {
    this.disarmStallTimer(t);
    const timer = setTimeout(() => this.checkStall(t), delayMs);
    timer.unref?.();
    t.stallTimer = timer;
  }

  private disarmStallTimer(t: ThreadRecord): void {
    if (t.stallTimer === null) return;
    clearTimeout(t.stallTimer);
    t.stallTimer = null;
  }

  private checkStall(t: ThreadRecord): void {
    t.stallTimer = null;
    if (t.closed || t.turn.kind !== 'running') return;
    if (t.pendingPermissions.size > 0) {
      this.armStallTimer(t);
      return;
    }
    const silentMs = Date.now() - t.agentActivityAt;
    if (silentMs < this.turnStallMs) {
      this.armStallTimer(t, this.turnStallMs - silentMs);
      return;
    }
    if (t.resumedTurn !== null) {
      this.opts.log.warn(
        { threadId: t.info.threadId, agentId: t.info.agent.id, silentMs },
        '[acp-threads] resumed work stalled; ending its turn',
      );
      this.endResumedTurn(t);
      if (t.turn.kind !== 'running') return;
    }
    this.stepTurn(t, { kind: 'silent', since: t.agentActivityAt });
    this.opts.log.warn(
      { threadId: t.info.threadId, agentId: t.info.agent.id, silentMs },
      '[acp-threads] turn stalled: no agent activity',
    );
    this.emitInfo(t);
  }

  private openResumedTurn(t: ThreadRecord): void {
    const startedAt = Date.now();
    t.agentActivityAt = startedAt;
    const request = this.nextTurnRequest();
    t.resumedTurn = request;
    this.stepTurn(t, { kind: 'started', at: startedAt, request });
    this.appendEvent(t, { kind: 'turn_started', ts: startedAt });
    this.transition(t, 'turn-started');
    this.opts.log.info(
      { threadId: t.info.threadId, agentId: t.info.agent.id },
      '[acp-threads] resumed work started a turn',
    );
  }

  private armResumedQuiet(t: ThreadRecord): void {
    if (t.resumedQuietTimer !== null) clearTimeout(t.resumedQuietTimer);
    const timer = setTimeout(() => this.checkResumedQuiet(t), this.resumedTurnQuietMs);
    timer.unref?.();
    t.resumedQuietTimer = timer;
  }

  private checkResumedQuiet(t: ThreadRecord): void {
    t.resumedQuietTimer = null;
    if (t.closed || t.resumedTurn === null) return;
    const working = t.turn.kind === 'running' || t.turn.kind === 'stalled';
    if (working && (t.openToolCalls.size > 0 || t.pendingPermissions.size > 0)) {
      this.armResumedQuiet(t);
      return;
    }
    if (working || turnCancelRequested(t.turn)) this.endResumedTurn(t);
  }

  private endResumedTurn(t: ThreadRecord): void {
    const request = t.resumedTurn;
    const agent = t.agent;
    if (request === null || agent === null) return;
    t.resumedTurn = null;
    const reported = t.turn.kind === 'idle' ? null : t.turn.stop;
    const stop: TurnStop | null = turnCancelRequested(t.turn)
      ? { kind: 'stopped', stopReason: 'cancelled' }
      : reported === null
        ? { kind: 'stopped', stopReason: 'end_turn' }
        : null;
    this.settleTurnRequest(t, agent, request, stop);
  }

  private settleToolCalls(t: ThreadRecord): void {
    t.resumedTurn = null;
    if (t.resumedQuietTimer !== null) clearTimeout(t.resumedQuietTimer);
    t.resumedQuietTimer = null;
    const session = toBroadcasterKey(t.agentSessionId);
    for (const toolCallId of t.openToolCalls.keys()) {
      this.opts.agentFileClaims?.release(session, toolCallId);
    }
    t.openToolCalls.clear();
  }

  private trackToolCall(t: ThreadRecord, update: ReportedToolCall): void {
    const id = update.toolCallId;
    const reported = t.openToolCalls.get(id);
    const status = update.status ?? (update.sessionUpdate === 'tool_call' ? 'pending' : undefined);
    const kind = update.kind ?? reported ?? null;
    this.claimToolCallPaths(t, id, kind, update);
    const open =
      t.turn.kind !== 'idle' &&
      status !== 'completed' &&
      status !== 'failed' &&
      (status !== undefined || reported !== undefined);
    if (open) {
      t.openToolCalls.set(id, kind);
      return;
    }
    t.openToolCalls.delete(id);
    this.opts.agentFileClaims?.release(toBroadcasterKey(t.agentSessionId), id);
  }

  private claimToolCallPaths(
    t: ThreadRecord,
    toolCallId: string,
    kind: ToolKind | null,
    update: ReportedToolCall,
  ): void {
    const claims = this.opts.agentFileClaims;
    const owner = this.opts.presenceOwner;
    if (claims === undefined || owner === undefined) return;
    const paths = [
      ...(kind !== null && WRITING_TOOL_KINDS.has(kind)
        ? (update.locations ?? []).map((location) => location.path)
        : []),
      ...(update.content ?? []).flatMap((item) => (item.type === 'diff' ? [item.path] : [])),
    ];
    if (paths.length === 0) return;
    const key = toBroadcasterKey(t.agentSessionId);
    const credit = {
      principal: key,
      session: key,
      writer: acpWriter(owner, { threadId: t.info.threadId, agentId: t.info.agent.id }),
    };
    for (const path of paths) {
      const rel = this.contentRelPath(t, path);
      if (rel === null) continue;
      claims.claim(rel, toolCallId, credit);
      const documentPath = documentPathOf(rel, this.opts.isExcludedPath);
      if (documentPath !== null) this.setPresence(t, documentPath);
    }
  }

  private contentRelPath(t: ThreadRecord, path: string): string | null {
    const abs = resolve(t.cwd, path);
    this.contentRealDir ??= realpathSync(this.opts.contentDir);
    for (const root of [this.opts.contentDir, this.contentRealDir]) {
      const rel = relative(root, abs);
      if (rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
        return rel.split(sep).join('/');
    }
    return null;
  }

  private touchTurnActivity(t: ThreadRecord): void {
    const now = Date.now();
    t.agentActivityAt = now;
    t.info.lastActivityAt = now;
    const from = t.turn;
    if (this.stepTurn(t, { kind: 'activity' }).kind !== 'move' || from.kind !== 'stalled') return;
    const stalledForMs = Date.now() - from.silentSince;
    this.opts.log.info(
      { threadId: t.info.threadId, agentId: t.info.agent.id, stalledForMs },
      '[acp-threads] turn resumed after stall',
    );
    this.emitInfo(t);
  }

  private logTurnCancelled(t: ThreadRecord): void {
    if (t.turn.kind !== 'idle') this.logTurnEnded(t, 'cancelled', t.turn);
  }

  private endAbandonedTurn(t: ThreadRecord): void {
    if (t.turn.kind === 'idle') return;
    this.stepTurn(t, { kind: 'abandoned' });
    this.appendEvent(t, { kind: 'turn_ended', stopReason: 'cancelled', ts: Date.now() });
  }

  private logTurnEnded(
    t: ThreadRecord,
    outcome: StopReason | 'failed',
    turn: ThreadTurnState,
  ): void {
    this.opts.log.info(
      {
        threadId: t.info.threadId,
        agentId: t.info.agent.id,
        outcome,
        durationMs: turn.kind === 'idle' ? undefined : Date.now() - turn.startedAt,
      },
      '[acp-threads] turn ended',
    );
  }

  editQueued(threadId: string, id: string, content: string): boolean {
    const t = this.mustGet(threadId);
    const queue = t.info.queue ?? [];
    if (!queue.some((m) => m.id === id)) return false;
    t.info.queue = queue.map((m) => {
      if (m.id !== id) return m;
      const { shownAs: _shownBeforeTheEdit, resendOfSeq: _resentBeforeTheEdit, ...edited } = m;
      return { ...edited, content, held: m.held === true && !t.editHolds.has(id) };
    });
    t.editHolds.delete(id);
    const returned = t.returnedSteers.get(id);
    if (returned !== undefined) t.returnedSteers.set(id, { ...returned, transcript: 'not-shown' });
    this.emitInfo(t);
    this.drainIfIdle(t);
    return true;
  }

  holdQueued(threadId: string, id: string, held: boolean, pause?: 'edit'): boolean {
    const t = this.mustGet(threadId);
    const queue = t.info.queue ?? [];
    const row = queue.find((m) => m.id === id);
    if (row === undefined) return false;
    if (pause === 'edit' && (held ? row.held === true : !t.editHolds.has(id))) return true;
    if (pause === 'edit' && held) t.editHolds.add(id);
    else t.editHolds.delete(id);
    t.info.queue = queue.map((m) => (m.id === id ? { ...m, held } : m));
    this.emitInfo(t);
    if (!held) this.drainIfIdle(t);
    return true;
  }

  removeQueued(threadId: string, id: string): boolean {
    const t = this.mustGet(threadId);
    const queue = t.info.queue ?? [];
    const next = queue.filter((m) => m.id !== id);
    if (next.length === queue.length) return false;
    t.editHolds.delete(id);
    t.info.queue = next.length > 0 ? next : undefined;
    this.emitInfo(t);
    return true;
  }

  private startsTurnNow(t: ThreadRecord): boolean {
    return t.turn.kind === 'idle' && !this.firstMessages.holdsBackPrompts(t);
  }

  private drainIfIdle(t: ThreadRecord): void {
    if (!this.startsTurnNow(t) || this.refusal(t, 'prompt') !== null) return;
    if (!hasLiveConnection(t)) return;
    const next = this.takeNextQueued(t);
    if (next === null) return;
    this.dispatchPrompt(t, next);
  }

  private takeNextQueued(t: ThreadRecord): QueuedMessage | null {
    const queue = t.info.queue;
    if (queue === undefined || queue.length === 0) return null;
    const index = queue.findIndex((m) => m.held !== true);
    if (index === -1) return null;
    const next = queue[index];
    const rest = [...queue.slice(0, index), ...queue.slice(index + 1)];
    t.info.queue = rest.length > 0 ? rest : undefined;
    return next ?? null;
  }

  private echoUserMessage(
    t: ThreadRecord,
    content: string,
    attachments?: readonly AttachmentPart[],
    shownAs?: string,
    resendOfSeq?: number,
  ): void {
    this.noteUserMessage(t, content, shownAs);
    const event = userMessageEvent(content, attachments, shownAs);
    if (resendOfSeq !== undefined) event.resendOfSeq = resendOfSeq;
    this.appendEvent(t, event);
    t.userMessageDigests.set(t.info.lastSeq, userMessageDigest(event));
  }

  private noteUserMessage(t: ThreadRecord, content: string, shownAs: string | undefined): void {
    t.hadUserMessage = true;
    if (t.info.title === t.untitledTitle && content.trim() !== '') {
      const source =
        t.titleHint !== undefined && t.titleHint.trim() !== '' ? t.titleHint : (shownAs ?? content);
      t.titleHint = undefined;
      t.info.title = deriveThreadTitle(source, t.info.agent.name);
      this.appendEvent(t, { kind: 'title_changed', title: t.info.title, ts: Date.now() });
      this.emitInfo(t);
    }
  }

  async renameThread(threadId: string, rawTitle: string): Promise<ThreadInfo> {
    const t = this.mustGet(threadId);
    this.admit(t, 'rename');
    const title = clampThreadTitle(rawTitle);
    if (title === '' || title === t.info.title) return { ...t.info };
    await this.ensureLogResolved(t);
    t.info.title = title;
    this.appendEvent(t, { kind: 'title_changed', title, ts: Date.now() });
    this.flushBroadcast(t);
    this.emitInfo(t);
    await this.persistence.whenIdle(t.info.threadId);
    return { ...t.info };
  }

  private dispatchPrompt(
    t: ThreadRecord,
    message: OutgoingMessage,
    opts: { echo: boolean } = { echo: true },
  ): void {
    if (t.sessionId === null || !hasLiveConnection(t) || t.agent === null) {
      throw noLiveSession();
    }
    const sessionId = t.sessionId;
    const agent = t.agent;
    this.promptedAgents.add(agent);
    const { content, attachments } = message;
    if (opts.echo) {
      this.echoUserMessage(t, content, attachments, message.shownAs, message.resendOfSeq);
    }
    let wireText = content;
    let skillBlock: ContentBlock | null = null;
    if (t.envNotePending && !content.startsWith('/')) {
      t.envNotePending = false;
      const skill = t.projectSkill;
      const inline = skill !== null && skill.inlineText !== null;
      const context = this.environmentContext(t);
      t.envFingerprint = contextFingerprint(context);
      this.persistence.queueMetaWrite(t.info.threadId, this.buildMeta(t));
      wireText = [...context, content].join('\n\n');
      if (skill !== null) {
        if (skill.inlineText !== null) {
          skillBlock = inlineSkillBlock(
            skill.skillPath,
            skill.inlineText,
            t.info.promptCapabilities,
          );
        }
        this.opts.log.info(
          {
            threadId: t.info.threadId,
            agentId: t.info.agent.id,
            skillPath: skill.skillPath,
            delivery: inline ? 'inline' : 'path',
          },
          '[acp-threads] skill pointer sent',
        );
      }
    }
    if (!content.startsWith('/') && t.routeFailures.length > 0) {
      wireText = `${routeFailureNote(t.routeFailures)}\n\n${wireText}`;
      t.routeFailures = [];
    }
    if (!content.startsWith('/')) {
      const reminder = this.opts.projectSkillReminder?.(t.info.threadId, t.agentRef);
      if (reminder) wireText = `${reminder}\n\n${wireText}`;
    }
    const startedAt = Date.now();
    t.agentActivityAt = startedAt;
    const request = this.nextTurnRequest();
    this.stepTurn(t, { kind: 'started', at: startedAt, request });
    this.appendEvent(t, { kind: 'turn_started', ts: startedAt });
    this.transition(t, 'turn-started');
    this.opts.log.info(
      { threadId: t.info.threadId, agentId: t.info.agent.id },
      '[acp-threads] turn started',
    );

    const sent = this.writeInOrder(
      t,
      agent,
      wireText,
      attachments,
      (blocks, conn, dropped) => {
        if (turnCancelRequested(t.turn)) throw new PromptCancelledBeforeDispatchError();
        this.noteAttachmentsNotSent(t, attachments, dropped);
        return settleAfterEarlierUpdates(
          conn.agent.request(acpMethods.agent.session.prompt, {
            sessionId,
            prompt: skillBlock === null ? blocks : [...blocks, skillBlock],
          }),
        );
      },
      true,
    );
    this.settleWhenAnswered(t, agent, request, sent);
  }

  private preparePromptBlocks<Sent>(
    t: ThreadRecord,
    agent: AgentSession,
    wireText: string,
    attachments: readonly AttachmentPart[] | undefined,
    send: (
      blocks: ContentBlock[],
      conn: ClientConnection,
      dropped: DroppedParts,
    ) => Sent | Promise<Sent>,
  ): Promise<Sent> {
    const conversionDeps =
      this.opts.attachmentSources === 'project'
        ? {
            attachmentSources: 'project' as const,
            readDocText: this.opts.readDocText,
          }
        : { attachmentSources: 'embedded' as const };
    return buildPromptBlocks(
      wireText,
      attachments,
      t.info.promptCapabilities,
      (requested) => this.confinePath(requested),
      conversionDeps,
    ).then((built) => {
      if (t.agent !== agent) throw noLiveSession();
      const conn = connectionOf(t);
      if (t.sessionId === null || conn === null) {
        throw noLiveSession();
      }
      return send([...built.blocks], conn, built.dropped);
    });
  }

  private noteAttachmentsNotSent(
    t: ThreadRecord,
    attachments: readonly AttachmentPart[] | undefined,
    dropped: DroppedParts,
  ): void {
    if (dropped.length > 0) {
      this.opts.log.warn(
        {
          threadId: t.info.threadId,
          dropped: dropped.map((d) => ({ kind: d.part.kind, reason: d.reason })),
        },
        '[acp-threads] dropped attachment parts before session/prompt',
      );
      const dropTs = Date.now();
      for (const d of dropped) {
        this.appendEvent(t, {
          kind: 'attachment_dropped',
          attachmentKind: d.part.kind,
          reason: d.reason,
          ts: dropTs,
        });
      }
    }
    if (t.info.promptCapabilities?.image === true) return;
    for (const part of attachments ?? []) {
      if (
        (part.kind === 'image' && part.path !== undefined) ||
        (part.kind === 'path' && part.attachmentKind === 'image')
      ) {
        this.opts.log.info(
          { kind: 'image-path-only', attachmentKind: part.kind },
          '[acp-threads] inline image omitted',
        );
        this.appendEvent(t, {
          kind: 'attachment_dropped',
          attachmentKind: part.kind,
          reason: 'image-path-only',
          ts: Date.now(),
        });
      }
    }
  }

  private settleWhenAnswered(
    t: ThreadRecord,
    agent: AgentSession,
    request: TurnRequestId,
    sent: Promise<PromptResponse>,
  ): void {
    sent
      .then(
        (response) =>
          this.settleTurnRequest(t, agent, request, {
            kind: 'stopped',
            stopReason: response.stopReason,
          }),
        (error: unknown) => this.settleTurnRequest(t, agent, request, { kind: 'failed', error }),
      )
      .catch((err: unknown) => {
        this.opts.log.error({ err, threadId: t.info.threadId }, '[acp-threads] turn end failed');
      });
  }

  private settleTurnRequest(
    t: ThreadRecord,
    agent: AgentSession,
    request: TurnRequestId,
    stop: TurnStop | null,
  ): boolean {
    if (t.agent !== agent || isThreadClosed(t)) return false;
    const before = t.turn;
    const result = this.stepTurn(t, { kind: 'settled', request, stop });
    if (result.kind !== 'end') return false;
    const ended = result.stop;
    this.logTurnEnded(
      t,
      ended.kind === 'stopped'
        ? ended.stopReason
        : turnCancelRequested(before)
          ? 'cancelled'
          : 'failed',
      before,
    );
    this.finishTurn(t, agent, before, ended);
    return true;
  }

  private finishTurn(
    t: ThreadRecord,
    agent: AgentSession,
    before: ThreadTurnState,
    stop: TurnStop,
  ): void {
    this.appendEvent(t, {
      kind: 'turn_ended',
      stopReason: stop.kind === 'stopped' ? stop.stopReason : 'cancelled',
      ts: Date.now(),
    });
    const live = t.sessionId !== null && hasLiveConnection(t);
    if (before.kind === 'steering') {
      if (live) {
        this.dispatchPrompt(t, before.steer);
        return;
      }
      t.info.queue = [{ ...queuedFromSteer(before.steer), held: true }, ...(t.info.queue ?? [])];
      this.emitInfo(t);
    }
    if (stop.kind === 'stopped') {
      const next = live ? this.takeNextQueued(t) : null;
      if (next !== null) this.dispatchPrompt(t, next);
      else this.transition(t, 'turn-ended');
      return;
    }
    if (turnCancelRequested(before)) {
      this.transition(t, 'turn-ended');
      this.drainIfIdle(t);
      return;
    }
    this.reportPromptFailure(t, agent, stop.error).catch((err: unknown) => {
      this.opts.log.error(
        { err, threadId: t.info.threadId },
        '[acp-threads] prompt diagnostics failed',
      );
    });
  }

  private async reportPromptFailure(
    t: ThreadRecord,
    agent: AgentSession,
    err: unknown,
  ): Promise<void> {
    if (isAuthRequiredError(err)) {
      this.transition(t, 'auth-required', `sign in required: ${agentErrorMessage(err)}`, {
        reason: 'auth-required',
        agentMessage: agentErrorMessage(err),
        machineDetail: authMachineDetail(err, t),
        authMethods: threadAuthMethods(t.agent?.init?.authMethods, t.terminalAuthBase),
      });
      return;
    }
    const tail = await stderrTailDetail(t);
    const detail = `prompt failed: ${agentErrorMessage(err)}`;
    const failure: ThreadFailureDetail = {
      reason: 'prompt',
      agentMessage: agentErrorMessage(err),
      machineDetail: joinMachineDetail({
        primary: agentErrorData(err),
        tail,
      }),
    };
    if (t.agent !== agent) {
      this.logSuppressedStatus(t, 'error', detail, failure);
      return;
    }
    this.transition(t, 'prompt-failed', detail, failure);
  }

  cancel(threadId: string): void {
    this.stopTurn(this.mustGet(threadId), { kind: 'stop' });
  }

  private stopTurn(
    t: ThreadRecord,
    event: Extract<ThreadTurnEvent, { kind: 'stop' | 'unwatched' }>,
  ): void {
    const shown =
      t.info.queue !== undefined || t.turn.kind === 'steering' || t.turn.kind === 'stalled';
    this.holdUnsentInput(t);
    this.stepTurn(t, event);
    if (shown) this.emitInfo(t);
    this.sendCancel(t, 'cancelled');
  }

  private holdUnsentInput(t: ThreadRecord): void {
    const parked = t.turn.kind === 'steering' ? [queuedFromSteer(t.turn.steer)] : [];
    const queue = [...parked, ...(t.info.queue ?? [])].map((m) => ({ ...m, held: true }));
    t.info.queue = queue.length > 0 ? queue : undefined;
    t.editHolds.clear();
  }

  private sendCancel(t: ThreadRecord, reason: 'cancelled' | 'steered'): void {
    const conn = connectionOf(t);
    if (conn === null || t.sessionId === null) return;
    this.failPendingPermissions(t, reason);
    this.restoreRunningAfterPermission(t);
    conn.agent
      .notify(acpMethods.agent.session.cancel, { sessionId: t.sessionId })
      .catch((err: unknown) => {
        this.opts.log.debug(
          { err, threadId: t.info.threadId },
          '[acp-threads] cancel notification never reached the agent',
        );
      });
  }

  setMode(threadId: string, modeId: string): Promise<boolean> {
    const t = this.mustGet(threadId);
    this.admit(t, 'configure');
    if (t.info.archived === true) {
      const modes = t.info.modes;
      if (modes == null || !modes.availableModes.some((m) => m.id === modeId)) {
        throw new ThreadOpError('not-ready', `no such mode: ${modeId}`);
      }
      return this.saveArchivedChoice(t, (info) => ({
        modes: info.modes == null ? info.modes : { ...info.modes, currentModeId: modeId },
      })).then(() => true);
    }
    clearStale(t.info, (item) => item.kind === 'mode');
    const agent = t.agent;
    if (agent === null || agent.sessionId === null) throw noLiveSession();
    return agent
      .setMode(modeId)
      .then(() => {
        if (t.info.modes) {
          t.info.modes = { ...t.info.modes, currentModeId: modeId };
          this.emitInfo(t);
        }
        return true;
      })
      .catch((err) => {
        this.opts.log.warn({ err, threadId }, '[acp-threads] set_mode failed');
        return false;
      });
  }

  setConfigOption(threadId: string, configId: string, value: string | boolean): Promise<boolean> {
    const t = this.mustGet(threadId);
    this.admit(t, 'configure');
    if (t.info.archived === true) {
      const option = (t.info.configOptions ?? []).find((o) => o.id === configId);
      if (option === undefined) {
        throw new ThreadOpError('not-ready', `no such config option: ${configId}`);
      }
      if (!initialConfigValueValid(option, value)) {
        throw new ThreadOpError('not-ready', `invalid value for ${configId}`);
      }
      return this.saveArchivedChoice(t, (info) => ({
        configOptions: (info.configOptions ?? []).map((o) =>
          o.id === configId ? ({ ...o, currentValue: value } as SessionConfigOption) : o,
        ),
      })).then(() => true);
    }
    const agent = t.agent;
    if (agent === null || agent.sessionId === null) throw noLiveSession();
    clearStale(t.info, (item) => item.kind === 'config-option' && item.optionId === configId);
    return agent
      .setConfigOption(configId, value)
      .then((response: SetSessionConfigOptionResponse) => {
        t.info.configOptions = response.configOptions;
        this.emitInfo(t);
        return response.configOptions.some(
          (option) => option.id === configId && option.currentValue === value,
        );
      })
      .catch((err) => {
        this.opts.log.warn({ err, threadId, configId }, '[acp-threads] set_config_option failed');
        this.emitInfo(t);
        return false;
      });
  }

  private async applyNewChatSettings(
    record: ThreadRecord,
    agent: AgentSession,
    saved: ResolvedNewChatSettings | undefined,
    ticket: LaunchTicket | null = record.launchTicket,
    defaultMode?: string,
  ): Promise<boolean> {
    if (ticket === null) return false;
    const settings = { configOptions: saved?.configOptions ?? {}, mode: saved?.mode, defaultMode };
    if (!(await this.applySessionSettings(record, ticket, agent, settings))) return false;
    if (saved === undefined) return true;
    const stale = staleNewChatSettings(saved, record.info, record.info.contextWindow !== undefined);
    if (stale.length > 0 || record.info.newChatSettingsStale !== undefined) {
      record.info.newChatSettingsStale = stale.length > 0 ? stale : undefined;
      this.emitInfo(record);
    }
    return true;
  }

  private async applySessionSettings(
    record: ThreadRecord,
    ticket: LaunchTicket,
    agent: AgentSession,
    { configOptions, mode, defaultMode, stateUnknown }: SessionSettings,
  ): Promise<boolean> {
    if (defaultMode !== undefined && (mode === undefined || !offersMode(record.info, mode))) {
      await this.applyInitialMode(record, ticket, agent, defaultMode, false, true);
      if (!isCurrentLaunch(record, ticket)) return false;
    }
    if (Object.keys(configOptions).length > 0) {
      await this.applyInitialConfig(
        record,
        ticket,
        agent,
        configOptions,
        stateUnknown?.configOptions,
      );
      if (!isCurrentLaunch(record, ticket)) return false;
    }
    if (mode !== undefined)
      await this.applyInitialMode(record, ticket, agent, mode, stateUnknown?.mode);
    return isCurrentLaunch(record, ticket);
  }

  private async applyInitialConfig(
    record: ThreadRecord,
    ticket: LaunchTicket,
    agent: AgentSession,
    config: Readonly<Record<string, string | boolean>>,
    sessionStateUnknown = false,
  ): Promise<void> {
    let applied = false;
    const rejected = new Set<string>();
    const findOption = (id: string) => (record.info.configOptions ?? []).find((o) => o.id === id);
    const passLimit = Object.keys(config).length + 1;
    let pending = Object.entries(config);
    for (let pass = 0; pending.length > 0 && pass < passLimit; pass += 1) {
      const isModel = (id: string): boolean => findOption(id)?.category === 'model';
      let changed = false;
      const ordered = [...pending].sort(([a], [b]) => Number(isModel(b)) - Number(isModel(a)));
      for (const [configId, value] of ordered) {
        const option = findOption(configId);
        if (option === undefined) continue;
        if ((!sessionStateUnknown || pass > 0) && option.currentValue === value) continue;
        if (!initialConfigValueValid(option, value)) continue;
        try {
          const response = await agent.setConfigOption(configId, value);
          if (!isCurrentLaunch(record, ticket)) return;
          record.info.configOptions = response.configOptions;
          rejected.delete(configId);
          applied = true;
          changed = true;
        } catch (err) {
          rejected.add(configId);
          this.opts.log.info(
            { err, threadId: record.info.threadId, configId, pass },
            '[acp-threads] initial config apply attempt failed',
          );
        }
        if (!isCurrentLaunch(record, ticket)) return;
      }
      if (!changed) break;
      pending = Object.entries(config).filter(
        ([configId, value]) => findOption(configId)?.currentValue !== value,
      );
    }
    if (rejected.size > 0) {
      this.opts.log.warn(
        {
          threadId: record.info.threadId,
          rejectedConfigIds: [...rejected],
          sessionStateUnknown,
        },
        '[acp-threads] some remembered config options could not be applied to the new session',
      );
    }
    const missingConfigIds: string[] = [];
    const unmatchedConfigIds: string[] = [];
    for (const [configId, value] of Object.entries(config)) {
      if (rejected.has(configId)) continue;
      const option = findOption(configId);
      if (option === undefined) missingConfigIds.push(configId);
      else if (option.currentValue !== value) unmatchedConfigIds.push(configId);
    }
    if (missingConfigIds.length > 0 || unmatchedConfigIds.length > 0) {
      this.opts.log.info(
        {
          threadId: record.info.threadId,
          missingConfigIds,
          unmatchedConfigIds,
          sessionStateUnknown,
        },
        '[acp-threads] some remembered config options did not come back in the new session',
      );
    }
    if (applied) this.emitInfo(record);
  }

  private async applyInitialMode(
    record: ThreadRecord,
    ticket: LaunchTicket,
    agent: AgentSession,
    modeId: string,
    sessionStateUnknown = false,
    defaulted = false,
  ): Promise<void> {
    const modes = record.info.modes;
    if (modes != null) {
      if (modes.availableModes.some((m) => m.id === modeId)) {
        if (!sessionStateUnknown && modes.currentModeId === modeId) return;
        try {
          await agent.setMode(modeId);
          if (!isCurrentLaunch(record, ticket)) return;
          record.info.modes = { ...modes, currentModeId: modeId };
          this.emitInfo(record);
        } catch (err) {
          this.opts.log.warn(
            { err, threadId: record.info.threadId, modeId, method: 'set_mode' },
            '[acp-threads] initial mode apply failed',
          );
        }
        return;
      }
    }
    const option = (record.info.configOptions ?? []).find(
      (o) => o.category === 'mode' && initialConfigValueValid(o, modeId),
    );
    if (option === undefined) {
      if (defaulted)
        this.opts.log.warn(
          {
            threadId: record.info.threadId,
            agentId: record.agentRef.id,
            modeId,
            offered: offeredModeIds(record),
          },
          '[acp-threads] default mode not offered by the agent; left unchanged',
        );
      return;
    }
    if (!sessionStateUnknown && option.currentValue === modeId) return;
    try {
      const response = await agent.setConfigOption(option.id, modeId);
      if (!isCurrentLaunch(record, ticket)) return;
      record.info.configOptions = response.configOptions;
      this.emitInfo(record);
    } catch (err) {
      this.opts.log.warn(
        { err, threadId: record.info.threadId, modeId, method: 'set_config_option' },
        '[acp-threads] initial mode apply failed',
      );
    }
  }

  respondPermission(
    threadId: string,
    requestId: string,
    outcome: { kind: 'selected'; optionId: string } | { kind: 'cancelled' },
  ): void {
    const t = this.mustGet(threadId);
    const pending = t.pendingPermissions.get(requestId);
    if (pending === undefined) return;
    t.pendingPermissions.delete(requestId);
    clearTimeout(pending.timer);
    this.touchTurnActivity(t);
    if (outcome.kind === 'selected' && pending.offeredOptionIds.has(outcome.optionId)) {
      pending.resolve({ outcome: { outcome: 'selected', optionId: outcome.optionId } });
      this.appendEvent(t, {
        kind: 'permission_resolved',
        requestId,
        optionId: outcome.optionId,
        auto: false,
        ts: Date.now(),
      });
    } else {
      pending.resolve({ outcome: { outcome: 'cancelled' } });
      this.appendEvent(t, {
        kind: 'permission_resolved',
        requestId,
        optionId: null,
        auto: false,
        reason: 'cancelled',
        ts: Date.now(),
      });
    }
    this.restoreRunningAfterPermission(t);
  }

  private restoreRunningAfterPermission(t: ThreadRecord): void {
    if (t.resumedTurn !== null) this.armResumedQuiet(t);
    if (t.pendingPermissions.size === 0 && t.turn.kind !== 'idle') {
      this.transition(t, 'permission-settled');
    }
  }

  async closeThread(threadId: string, opts?: { killGraceMs?: number }): Promise<void> {
    const t = this.threads.get(threadId);
    if (t === undefined || t.info.archived === true || t.closed) return;
    t.closed = true;
    const close = this.archiveOrDiscard(t, opts?.killGraceMs ?? KILL_GRACE_MS);
    this.closes.set(threadId, close);
    try {
      await close;
    } finally {
      this.closes.delete(threadId);
    }
  }

  private async archiveOrDiscard(t: ThreadRecord, killGraceMs: number): Promise<void> {
    const threadId = t.info.threadId;
    t.launchTicket = null;
    this.failPendingPermissions(t, 'closed');
    this.failPendingConsents(t);
    this.logTurnCancelled(t);
    await this.stopAgentProcess(
      t,
      '[acp-threads] terminal cleanup on thread close failed',
      killGraceMs,
    );
    this.opts.agentPresenceBroadcaster?.clearPresence(this.presenceKey(t));
    await this.opts.sessionManager?.closeAllForAgent(this.documentSessionKey(t)).catch((err) => {
      this.opts.log.warn({ err, threadId }, '[acp-threads] session cleanup failed');
    });
    const failedStart = t.info.status === 'error' || t.info.status === 'auth_required';
    if (!t.hadUserMessage && !failedStart) {
      if ((await this.forgetThread(t)) === 'deleted') {
        this.opts.log.info({ threadId }, '[acp-threads] empty thread discarded on close');
      }
      return;
    }
    this.endAbandonedTurn(t);
    restoreSettingsBeforeResume(t);
    t.info.archived = true;
    this.applyStatus(t, 'closed', 'thread closed');
    this.flushBroadcast(t);
    this.persistence.queueMetaWrite(threadId, this.buildMeta(t));
    await this.persistence.whenIdle(threadId);
    this.opts.log.info({ threadId }, '[acp-threads] thread archived');
    try {
      await this.opts.onSessionEnd?.(threadId, t.cwd);
    } finally {
      this.releaseSavedEvents(t);
      t.pendingBroadcast = [];
      t.closed = false;
    }
  }

  async deleteThread(threadId: string): Promise<void> {
    const t = this.mustGet(threadId);
    this.admit(t, 'delete');
    this.closes.delete(threadId);
    const savedFiles = this.removeFromRosterAndDisk(t);
    const cleanedUp = savedFiles.then(() => this.opts.onSessionEnd?.(threadId, t.cwd));
    const cleanup = Promise.allSettled([cleanedUp]).then(([outcome]) => outcome);
    const filesRemoved = cleanup.then(() =>
      savedFiles.then(
        (savedLog) => savedLog === 'deleted',
        () => false,
      ),
    );
    this.deletes.set(threadId, filesRemoved);
    try {
      const cleanupOutcome = await cleanup;
      if (await filesRemoved) {
        this.opts.log.info({ threadId }, '[acp-threads] thread deleted');
      }
      if (cleanupOutcome.status === 'rejected') throw cleanupOutcome.reason;
    } finally {
      this.deletes.delete(threadId);
    }
  }

  private async forgetThread(t: ThreadRecord): Promise<ThreadSavedLogStateKind> {
    const savedLog = await this.removeFromRosterAndDisk(t);
    await this.opts.onSessionEnd?.(t.info.threadId, t.cwd);
    return savedLog;
  }

  private async removeFromRosterAndDisk(t: ThreadRecord): Promise<ThreadSavedLogStateKind> {
    const threadId = t.info.threadId;
    this.threads.delete(threadId);
    this.threadsChanged();
    t.subscribers.clear();
    if (t.flushTimer !== null) {
      clearTimeout(t.flushTimer);
      t.flushTimer = null;
    }
    this.stepTurn(t, { kind: 'abandoned' });
    const savedLog = await this.persistence.delete(threadId);
    if (savedLog !== 'deleted') {
      this.opts.log.error(
        { threadId, savedLog },
        '[acp-threads] the chat is gone from this session but the removal of its saved files was incomplete, so it can return after a restart',
      );
    }
    return savedLog;
  }

  private releaseSavedEvents(t: ThreadRecord): void {
    if (this.persistence.savedLogState(t.info.threadId).kind !== 'open') return;
    t.baseSeq = t.info.lastSeq + 1;
    t.events = [];
  }

  private markSavedLogBroken(threadId: string, failure: ThreadSavedLogFailure): void {
    const t = this.threads.get(threadId);
    if (t === undefined) return;
    t.info.savedLog = { state: 'not-saving', reason: failure.reason, since: failure.since };
    this.emitInfo(t);
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.stopWatchingNewVersions?.();
    clearInterval(this.reapTimer);
    this.wakeRoomWaiters();
    await Promise.allSettled([
      this.early.shutdown(),
      ...[...this.threads.keys()].map((id) =>
        this.closeThread(id, { killGraceMs: DESTROY_KILL_GRACE_MS }),
      ),
      this.launchWarmupStopped(),
    ]);
  }

  private async launchWarmupStopped(): Promise<void> {
    const warmup = Promise.all([this.launchWarmup, claudeCliWarmUpsSettled()]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LAUNCH_WARMUP_STOP_GRACE_MS);
      timer.unref?.();
    });
    await Promise.race([warmup, grace]);
    clearTimeout(timer);
  }

  private async handlePermissionRequest(
    record: ThreadRecord,
    agent: AgentSession,
    toolCall: ToolCallUpdate,
    options: PermissionOption[],
    requestMeta?: unknown,
  ): Promise<RequestPermissionResponse> {
    this.touchTurnActivity(record);
    const evidence = mergeToolCallEvidence(
      await reportedToolCall(record, agent, toolCall, requestMeta, this.opts.log),
      toolCall,
    );
    if (!ownsLiveChat(record, agent)) return { outcome: { outcome: 'cancelled' } };
    const presented: ToolCallUpdate = {
      ...toolCall,
      ...(toolCall.title == null && evidence.title != null ? { title: evidence.title } : {}),
      ...(toolCall.rawInput === undefined && evidence.rawInput !== undefined
        ? { rawInput: evidence.rawInput }
        : {}),
    };
    const requestId = crypto.randomUUID();
    this.appendEvent(record, {
      kind: 'permission_request',
      requestId,
      toolCall: presented,
      options,
      ts: Date.now(),
    });
    if (record.turn.kind !== 'idle') this.transition(record, 'permission-requested');
    return new Promise<RequestPermissionResponse>((resolvePromise) => {
      const timer = setTimeout(() => {
        record.pendingPermissions.delete(requestId);
        this.appendEvent(record, {
          kind: 'permission_resolved',
          requestId,
          optionId: null,
          auto: true,
          reason: 'timeout',
          ts: Date.now(),
        });
        this.restoreRunningAfterPermission(record);
        resolvePromise({ outcome: { outcome: 'cancelled' } });
      }, this.permissionTimeoutMs);
      timer.unref?.();
      record.pendingPermissions.set(requestId, {
        timer,
        offeredOptionIds: new Set(options.map((o) => o.optionId)),
        resolve: resolvePromise,
      });
    });
  }

  private handleSessionUpdate(record: ThreadRecord, notification: SessionNotification): void {
    const update: SessionUpdate = notification.update;
    if (!record.suppressUpdates && AGENT_WORK_UPDATES.has(update.sessionUpdate)) {
      if (
        record.turn.kind === 'idle' &&
        record.info.status === 'ready' &&
        !isThreadClosed(record) &&
        record.agent !== null &&
        this.promptedAgents.has(record.agent)
      )
        this.openResumedTurn(record);
      else if (record.resumedTurn !== null) this.armResumedQuiet(record);
    }
    this.touchTurnActivity(record);
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      rememberReportedToolCall(record, update);
      if (!record.suppressUpdates) this.trackToolCall(record, update);
    }
    if (
      (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
      openKnowledgeServerTool(acpReportedToolIdentity(record.info.agent.id, update)) !== null
    )
      rememberOpenKnowledgeToolCall(record, update.toolCallId);
    if (
      update.sessionUpdate === 'tool_call_update' &&
      update.status === 'failed' &&
      record.openKnowledgeToolCalls.has(update.toolCallId)
    ) {
      const failure = routeFailure(update);
      if (failure !== undefined) {
        const others = record.routeFailures.filter((f) => f.code !== failure.code);
        const mayHaveApplied =
          failure.mayHaveApplied ||
          record.routeFailures.some((f) => f.code === failure.code && f.mayHaveApplied);
        record.routeFailures = [...others, { code: failure.code, mayHaveApplied }].slice(-5);
      }
    }
    if (update.sessionUpdate === 'current_mode_update' && record.info.modes) {
      record.info.modes = { ...record.info.modes, currentModeId: update.currentModeId };
      this.emitInfo(record);
    }
    if (update.sessionUpdate === 'config_option_update') {
      record.info.configOptions = update.configOptions;
      this.emitInfo(record);
    }
    if (update.sessionUpdate === 'available_commands_update') {
      record.info.availableCommands = update.availableCommands;
      this.emitInfo(record);
    }
    if (record.suppressUpdates) {
      record.lastSuppressedAt = Date.now();
      return;
    }
    this.appendEvent(record, {
      kind: 'session_update',
      update: boundSessionUpdateForLog(update),
      ts: Date.now(),
    });
  }

  private async handleFsRead(
    brainOptions: AcpThreadManagerCommonOptions & AcpBrainThreadManagerOptions,
    requestedPath: string,
    line: number | null,
    limit: number | null,
  ): Promise<{ content: string }> {
    const target = await this.confinePath(requestedPath);
    let content: string;
    if (target.documentPath !== null && brainOptions.readDocText !== undefined) {
      const text = await brainOptions.readDocText(target.documentPath);
      content = text ?? (await this.readConfinedFileOrMiss(target.abs, requestedPath));
    } else {
      content = await readFile(target.abs, 'utf8');
    }
    if (line !== null || limit !== null) {
      const lines = content.split('\n');
      const start = Math.max((line ?? 1) - 1, 0);
      const end = limit !== null ? start + limit : lines.length;
      content = lines.slice(start, end).join('\n');
    }
    return { content };
  }

  private async handleFsWrite(
    brainOptions: AcpThreadManagerCommonOptions & AcpBrainThreadManagerOptions,
    record: ThreadRecord,
    requestedPath: string,
    content: string,
  ): Promise<WriteTextFileResponse> {
    this.touchTurnActivity(record);
    const { writeAdmission } = brainOptions;
    if (writeAdmission === undefined)
      return this.writeAgentFile(brainOptions, record, requestedPath, content);
    try {
      return await writeAdmission.admit(
        () => this.writeAgentFile(brainOptions, record, requestedPath, content),
        {},
      );
    } catch (error) {
      if (error instanceof BrainOpenRefusal) throw acpWriteFailure(error, requestedPath);
      throw error;
    }
  }

  private async writeAgentFile(
    brainOptions: AcpThreadManagerCommonOptions & AcpBrainThreadManagerOptions,
    record: ThreadRecord,
    requestedPath: string,
    content: string,
  ): Promise<WriteTextFileResponse> {
    const target = await this.confinePath(requestedPath);
    if (this.opts.presenceOwner !== undefined)
      this.opts.sessionManager?.linkPresence(
        this.presenceKey(record),
        this.documentSessionKey(record),
      );
    if (target.documentPath !== null && brainOptions.localApi !== undefined) {
      const result = await writeDocumentThroughRoute(brainOptions.localApi, {
        documentPath: target.documentPath,
        file: target.rel,
        markdown: content,
        agentId: record.agentSessionId,
        agentName: record.info.agent.name,
        clientName: record.info.agent.id,
        threadId: record.info.threadId,
      });
      this.setPresence(record, target.documentPath);
      return result;
    }
    const markdown = isSupportedDocFile(target.rel);
    if (target.documentPath !== null && (markdown || brainOptions.writeDocument !== undefined)) {
      try {
        const documentPath = markdown
          ? ((await brainOptions.createMissingDocument?.(target.documentPath, {
              actor: `agent-${record.info.agent.id}`,
              session: record.agentSessionId,
              threadId: record.info.threadId,
              agentId: record.info.agent.id,
            })) ?? target.documentPath)
          : target.documentPath;
        if (brainOptions.writeDocument !== undefined) {
          const result = await brainOptions.writeDocument({
            documentPath,
            file: target.rel,
            markdown: content,
            agentId: record.agentSessionId,
            agentName: record.info.agent.name,
            clientName: record.info.agent.id,
            threadId: record.info.threadId,
          });
          this.setPresence(record, documentPath);
          return result;
        }
        await this.writeDocumentInSession(brainOptions, record, documentPath, target.rel, content);
        this.setPresence(record, documentPath);
      } catch (error) {
        throw acpWriteFailure(error, target.rel);
      }
      return {};
    }
    if (this.opts.isIgnoredPath(target.rel)) {
      throw new Error(`path is excluded from the brain content scope: ${requestedPath}`);
    }
    await tracedMkdir(dirname(target.abs), { recursive: true });
    await tracedWriteFile(target.abs, content);
    return {};
  }

  private async writeDocumentInSession(
    brainOptions: AcpThreadManagerCommonOptions & AcpBrainThreadManagerOptions,
    record: ThreadRecord,
    documentPath: string,
    rel: string,
    content: string,
  ): Promise<void> {
    if (brainOptions.sessionManager === undefined) {
      throw new Error('This brain does not accept host file writes; edit it through MCP.');
    }
    await brainOptions.sessionManager.withSessions(async (getSession) => {
      const session = await getSession(documentPath, record.agentSessionId, {
        displayName: record.info.agent.name,
        colorSeed: record.agentSessionId,
        clientName: record.info.agent.id,
      });
      const embedResolver =
        brainOptions.resolveEmbed !== undefined
          ? { resolveEmbed: brainOptions.resolveEmbed, sourcePath: rel }
          : undefined;
      const suppliedWriterId = sessionWriterId(session);
      try {
        session.dc.document.transact(() => {
          const beforeBlocks = snapshotBlocks(session.dc.document);
          applyAgentMarkdownWrite(
            session.dc.document,
            content,
            'replace',
            embedResolver,
            undefined,
            agentWriteLossDetect(session),
            suppliedWriterId,
          );
          const changedBlocks =
            changedBlockRange(beforeBlocks, snapshotBlocks(session.dc.document)) ?? undefined;
          publishAgentFlash(session.dc.document, {
            agentId: record.agentSessionId,
            timestamp: Date.now(),
            type: 'insert',
            description: `Added (${record.info.agent.name}): ${content.slice(0, 50)}`,
            ...(changedBlocks !== undefined ? { changedBlocks } : {}),
          });
        }, session.origin);
      } catch (error) {
        if (error instanceof ConcurrentOverwriteRefusedError) {
          logConcurrentOverwriteRefusal(error, 'acp-fs-write');
          throw new RequestError(
            CONCURRENT_OVERWRITE_REFUSED_CODE,
            CONCURRENT_OVERWRITE_REFUSED_DETAIL,
            {
              type: CONCURRENT_OVERWRITE_REFUSED_TYPE,
              file: error.file,
              retryable: true,
              retryAfterSeconds: CONCURRENT_OVERWRITE_RETRY_AFTER_SECONDS,
              ...REFUSAL_OUTCOMES['urn:openknowledge:error:concurrent-overwrite-refused'],
            },
          );
        }
        throw error;
      }
    });
  }

  private async readConfinedFileOrMiss(abs: string, requestedPath: string): Promise<string> {
    try {
      return await readFile(abs, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw RequestError.resourceNotFound(requestedPath);
      }
      throw err;
    }
  }

  private confinePath(
    requestedPath: string,
  ): Promise<{ abs: string; rel: string; documentPath: DocumentPath | null }> {
    if (this.opts.attachmentSources === 'embedded') {
      return confinePathToContentDir(this.opts.contentDir, requestedPath).then((target) => ({
        ...target,
        documentPath: null,
      }));
    }
    return confineToContentDir(this.opts.contentDir, requestedPath, this.opts.isExcludedPath);
  }

  private mustGet(threadId: string): ThreadRecord {
    const t = this.threads.get(threadId);
    if (t === undefined) throw new ThreadOpError('unknown-thread', `no thread '${threadId}'`);
    return t;
  }

  private appendEvent(t: ThreadRecord, event: ThreadEvent): void {
    const pending = t.pendingBroadcast;
    if (pending.length > 0 && coalesceChunkInto(pending[pending.length - 1], event, t.info.agent)) {
      return;
    }
    const seq = t.baseSeq + t.events.length;
    t.events.push(event);
    t.info.lastSeq = seq;
    if (t.events.length > EVENT_LOG_LIMIT) {
      const drop = t.events.length - EVENT_LOG_LIMIT;
      t.events.splice(0, drop);
      t.baseSeq += drop;
    }
    if (t.pendingBroadcast.length === 0) t.pendingBroadcastFromSeq = seq;
    t.pendingBroadcast.push(event);
    if (t.flushTimer === null) {
      t.flushTimer = setTimeout(() => this.flushBroadcast(t), EVENT_FLUSH_MS);
      t.flushTimer.unref?.();
    }
  }

  private flushBroadcast(t: ThreadRecord): void {
    if (t.flushTimer !== null) {
      clearTimeout(t.flushTimer);
      t.flushTimer = null;
    }
    if (t.pendingBroadcast.length === 0) return;
    if (t.unclaimed) {
      t.pendingBroadcast = [];
      return;
    }
    const frame: ThreadServerFrame = {
      op: 'events',
      threadId: t.info.threadId,
      fromSeq: t.pendingBroadcastFromSeq,
      events: t.pendingBroadcast,
    };
    this.persistence.appendEvents(t.info.threadId, t.pendingBroadcast);
    t.pendingBroadcast = [];
    for (const sink of t.subscribers) {
      try {
        sink(frame);
      } catch {}
    }
  }

  private transition(
    t: ThreadRecord,
    trigger: AcpThreadStatusTrigger,
    detail?: string,
    failure?: ThreadFailureDetail,
  ): boolean {
    if (isThreadClosed(t)) {
      this.logSuppressedStatus(t, ACP_THREAD_STATUS_RULES[trigger].to, detail, failure);
      return false;
    }
    return this.applyStatus(t, trigger, detail, failure);
  }

  private logSuppressedStatus(
    t: ThreadRecord,
    status: ThreadStatus,
    detail: string | undefined,
    failure: ThreadFailureDetail | undefined,
    kept?: { readonly trigger: AcpThreadStatusTrigger; readonly from: ThreadStatus },
  ): void {
    const log =
      status === 'error' || status === 'auth_required' ? this.opts.log.warn : this.opts.log.info;
    log.call(
      this.opts.log,
      {
        threadId: t.info.threadId,
        agentId: t.info.agent.id,
        status,
        ...(kept === undefined ? {} : { trigger: kept.trigger, from: kept.from }),
        suppressed: true,
        detail: sessionDiagnosticForLog(
          t,
          detail === undefined ? undefined : redactDiagnostic(detail),
        ),
        reason: failure?.reason,
        machineDetail: sessionDiagnosticForLog(
          t,
          failure?.machineDetail === undefined
            ? undefined
            : redactDiagnostic(failure.machineDetail),
        ),
      },
      suppressedStatusMessage({
        kept: kept !== undefined,
        closed: isThreadClosed(t),
        reason: failure?.reason,
      }),
    );
  }

  private applyStatus(
    t: ThreadRecord,
    trigger: AcpThreadStatusTrigger,
    detail?: string,
    failure?: ThreadFailureDetail,
  ): boolean {
    const from = t.info.status;
    const step = stepAcpThreadStatus(from, trigger);
    if (step.kind === 'stay') {
      if (failure !== undefined) {
        this.logSuppressedStatus(t, ACP_THREAD_STATUS_RULES[trigger].to, detail, failure, {
          trigger,
          from,
        });
      }
      return false;
    }
    const status = step.to;
    if (t.unclaimed && FIRST_MESSAGE_DROPPING_STATUSES.has(status)) {
      this.giveUpEarlyStart(t, status);
      return false;
    }
    if (status !== from) {
      const now = Date.now();
      reportAcpTransition(this.opts.log, 'thread_status', {
        threadId: t.info.threadId,
        agentId: t.info.agent.id,
        trigger,
        from,
        to: status,
        ...(failure === undefined ? {} : { reason: failure.reason }),
        durationMs: now - t.statusSince,
      });
      t.statusSince = now;
    }
    if (trigger === 'closed') {
      this.keepReturnedSteersInTranscript(t);
      t.info.queue = undefined;
      t.editHolds.clear();
    } else if (status === 'exited' || status === 'error') {
      this.holdUnsentInput(t);
    }
    if (status === 'exited' || status === 'error') {
      this.stepTurn(t, { kind: 'agent-lost' });
      if (t.resumedTurn !== null) {
        this.logTurnCancelled(t);
        this.endAbandonedTurn(t);
      }
    }
    this.firstMessages.statusChanged(t, status);
    t.info.status = status;
    t.info.lastActivityAt = Date.now();
    if (status === 'error' || status === 'auth_required') {
      this.opts.log.warn(
        {
          threadId: t.info.threadId,
          agentId: t.info.agent.id,
          status,
          detail: sessionDiagnosticForLog(t, detail),
          reason: failure?.reason,
          machineDetail: sessionDiagnosticForLog(t, failure?.machineDetail),
        },
        '[acp-threads] thread failure status',
      );
    }
    if (status === 'error' && failure !== undefined && isAcpLaunchFailureReason(failure.reason)) {
      void recordAcpLaunchFailure(this.opts.localDir, {
        at: new Date(),
        threadId: t.info.threadId,
        agentId: t.info.agent.id,
        agentSource: t.info.agent.source,
        reason: failure.reason,
        detail: sessionDiagnosticForLog(t, detail),
        machineDetail: sessionDiagnosticForLog(t, failure.machineDetail),
      }).catch((err: unknown) => {
        this.opts.log.warn(
          { err, threadId: t.info.threadId },
          '[acp-threads] launch failure log write failed',
        );
      });
    }
    this.appendEvent(t, {
      kind: 'status',
      status,
      detail,
      ...(failure !== undefined ? { failure } : {}),
      ts: Date.now(),
    });
    this.emitInfo(t);
    return true;
  }

  private async failConnection(
    record: ThreadRecord,
    ticket: LaunchTicket,
    err: unknown,
  ): Promise<void> {
    const failure = await connectionFailureDetail(
      err,
      record,
      ownsLaunchFailure(record, ticket) || isThreadClosed(record),
    );
    const stillCurrent = ownsLaunchFailure(record, ticket);
    await this.failLaunch(record, ticket, failure.agentMessage, failure);
    if (stillCurrent) this.logOpenTimeline(record, ticket);
  }

  private async failLaunch(
    record: ThreadRecord,
    ticket: LaunchTicket,
    message: string | undefined,
    failure: ThreadFailureDetail,
  ): Promise<void> {
    if (!ownsLaunchFailure(record, ticket)) {
      this.logSuppressedStatus(record, 'error', message, failure);
      return;
    }
    this.failPendingConsents(record);
    this.transition(record, 'launch-failed', message, failure);
    if (ownsLaunchFailure(record, ticket)) await this.teardownFailedAgent(record);
  }

  private async teardownFailedAgent(t: ThreadRecord): Promise<void> {
    t.sessionId = null;
    t.info.resumable = false;
    await this.stopFailedAgent(t);
  }

  private endRestart(t: ThreadRecord): boolean {
    const previous = t.sessionBeforeRestart;
    t.sessionBeforeRestart = null;
    if (previous === null || t.sessionId !== null) return false;
    if (isThreadClosed(t)) {
      t.sessionId = previous.sessionId;
      t.info.resumable = previous.resumable;
    }
    return true;
  }

  private async stopFailedAgent(t: ThreadRecord): Promise<void> {
    this.failPendingPermissions(t, 'exited');
    this.failPendingConsents(t);
    await this.stopAgentProcess(
      t,
      '[acp-threads] terminal cleanup on failed-agent teardown failed',
    );
  }

  private saveArchivedChoice(
    t: ThreadRecord,
    pick: (info: ThreadInfo) => Partial<ThreadInfo>,
  ): Promise<void> {
    const saving = t.archivedPicks.then(async () => {
      const chosen = { ...t.info, ...pick(t.info) };
      const saved = await this.persistence.writeMeta(t.info.threadId, this.buildMeta(t, chosen));
      if (!saved) {
        throw new ThreadOpError('not-ready', "This chat's settings could not be saved.");
      }
      Object.assign(t.info, pick(t.info));
      this.emitInfo(t);
    });
    t.archivedPicks = saving.catch(() => {});
    return saving;
  }

  private emitInfo(t: ThreadRecord): void {
    if (t.unclaimed) return;
    this.persistence.queueMetaWrite(t.info.threadId, this.buildMeta(t));
    this.broadcastInfo(t);
    this.threadsChanged();
  }

  private threadsChanged(): void {
    try {
      this.opts.onThreadsChanged?.();
    } catch (err) {
      this.opts.log.warn({ err }, '[acp-threads] a thread-change listener failed');
    }
  }

  private broadcastInfo(t: ThreadRecord): void {
    for (const sink of t.subscribers) {
      try {
        sink({ op: 'info', info: { ...t.info } });
      } catch {}
    }
  }

  private closeSignInCapture(t: ThreadRecord): void {
    t.authStderr = null;
    if (t.info.signInOutput !== undefined) {
      t.info.signInOutput = undefined;
      this.broadcastInfo(t);
    }
  }

  private buildMeta(t: ThreadRecord, current: ThreadInfo = t.info): PersistedThreadMeta {
    const {
      queue: _queue,
      steer: _steer,
      steerMode: _steerMode,
      signInOutput: _signInOutput,
      stalledSince: _stalledSince,
      newChatSettingsStale: _newChatSettingsStale,
      savedLog,
      ...info
    } = current;
    const restarting = t.sessionId === null ? t.sessionBeforeRestart : null;
    const persistedInfo = { ...info, ...t.settingsBeforeResume };
    return {
      ...(savedLog === undefined
        ? {}
        : { savedLogFailure: { reason: savedLog.reason, since: savedLog.since } }),
      version: 1,
      info:
        restarting === null ? persistedInfo : { ...persistedInfo, resumable: restarting.resumable },
      sessionId: t.sessionId ?? restarting?.sessionId ?? null,
      cwd: t.cwdBeforeResume ?? t.cwd,
      ...(this.opts.threadOwner === undefined ? {} : { owner: this.opts.threadOwner }),
      agentRef: t.agentRef,
      documentPath: t.documentPath,
      additionalDirectories: t.additionalDirectories,
      envFingerprint: t.envFingerprint,
      untitledTitle: t.untitledTitle,
    };
  }

  private environmentContext(t: ThreadRecord): string[] {
    const skill = t.projectSkill;
    return [
      buildEnvironmentNote(
        skill === null ? null : { skillPath: skill.skillPath, inline: skill.inlineText !== null },
      ),
      t.cloudMcp === null
        ? this.opts.environmentNote?.(
            t.info.threadId,
            t.agentRef.id,
            preferredRoute(t),
            t.hostedMarker,
          )
        : (this.opts.cloudDivergenceNote ??
          'Use the OpenKnowledge Cloud MCP for Cloud brains and the local OpenKnowledge MCP for local brains. The bundled OpenKnowledge command line is outdated for Cloud brains.'),
    ].filter((part): part is string => part !== undefined);
  }

  private failPendingPermissions(t: ThreadRecord, reason: PermissionTeardownReason): void {
    for (const [requestId, pending] of t.pendingPermissions) {
      clearTimeout(pending.timer);
      pending.resolve({ outcome: { outcome: 'cancelled' } });
      this.appendEvent(t, {
        kind: 'permission_resolved',
        requestId,
        optionId: null,
        auto: true,
        reason,
        ts: Date.now(),
      });
    }
    t.pendingPermissions.clear();
  }

  private failPendingConsents(t: ThreadRecord): void {
    const consents = [
      [t.pendingRuntimeConsent, 'runtime_consent_resolved'],
      [t.pendingPiBridgeConsent, 'pi_bridge_consent_resolved'],
      [t.pendingProjectTrustConsent, 'project_trust_consent_resolved'],
      [t.pendingBinaryConsent, 'binary_consent_resolved'],
    ] as const;
    for (const [map, kind] of consents) {
      for (const [requestId, pending] of map) {
        clearTimeout(pending.timer);
        pending.resolve('closed');
        this.appendEvent(t, { kind, requestId, decision: 'closed', ts: Date.now() });
      }
      map.clear();
    }
  }

  private documentSessionKey(t: ThreadRecord): string {
    const sessionsKeyedByWriter =
      this.opts.localApi !== undefined || this.opts.writeDocument !== undefined;
    return sessionsKeyedByWriter ? toBroadcasterKey(t.agentSessionId) : t.agentSessionId;
  }

  private presenceKey(t: ThreadRecord): string {
    const owner = this.opts.presenceOwner;
    if (owner === undefined) return toBroadcasterKey(t.agentSessionId);
    return writerPresenceKey(
      acpWriter(owner, { threadId: t.info.threadId, agentId: t.info.agent.id }),
    );
  }

  private setPresence(t: ThreadRecord, currentDoc: string): void {
    const broadcaster = this.opts.agentPresenceBroadcaster;
    if (broadcaster === undefined || broadcaster === null) return;
    try {
      const { id, name } = t.info.agent;
      const listedName = displayNameFromClientName(id);
      const key = this.presenceKey(t);
      const owner = this.opts.presenceOwner;
      broadcaster.setPresence(key, {
        displayName: listedName === id ? name : listedName,
        ...presenceMarkOf(id),
        currentDoc,
        mode: 'writing',
        ts: Date.now(),
        docTs: Date.now(),
        ...(owner === undefined ? {} : { principalId: owner, threadId: t.info.threadId }),
      });
    } catch (err) {
      this.opts.log.warn({ err }, '[acp-threads] presence update failed');
    }
  }

  private reapIdleThreads(): void {
    this.forgetExpiredSubmissions();
    const now = Date.now();
    const cutoff = now - this.idleReapMs;
    for (const t of this.threads.values()) {
      if (t.info.archived === true) continue;
      if (t.subscribers.size === 0 && t.turn.kind === 'idle' && t.info.lastActivityAt < cutoff) {
        this.opts.log.info({ threadId: t.info.threadId }, '[acp-threads] reaping idle thread');
        this.closeThread(t.info.threadId).catch((err: unknown) => {
          this.opts.log.error({ err, threadId: t.info.threadId }, '[acp-threads] reap failed');
        });
        continue;
      }
      if (t.turn.kind === 'idle' || t.unwatchedSince === null) continue;
      const unwatchedFor = now - t.unwatchedSince;
      if (unwatchedFor >= this.unwatchedTurnKillMs) {
        this.opts.log.warn(
          { threadId: t.info.threadId, unwatchedFor },
          '[acp-threads] force-closing unwatched turn that ignored cancel',
        );
        this.closeThread(t.info.threadId).catch((err: unknown) => {
          this.opts.log.error(
            { err, threadId: t.info.threadId },
            '[acp-threads] force-close failed',
          );
        });
      } else if (
        unwatchedFor >= this.unwatchedTurnCancelMs &&
        THREAD_TURN_TRANSITIONS.unwatched[t.turn.kind].kind === 'move'
      ) {
        this.opts.log.warn(
          { threadId: t.info.threadId, unwatchedFor },
          '[acp-threads] cancelling turn running with zero subscribers',
        );
        this.stopTurn(t, { kind: 'unwatched' });
      }
    }
  }
}

export async function confineToContentDir(
  contentDir: string,
  requestedPath: string,
  isExcludedPath: (relPosix: string) => boolean,
): Promise<{ abs: string; rel: string; documentPath: DocumentPath | null }> {
  const { abs, rel: relPosix } = await confinePathToContentDir(contentDir, requestedPath);
  return { abs, rel: relPosix, documentPath: documentPathOf(relPosix, isExcludedPath) };
}

function documentPathOf(
  relPosix: string,
  isExcludedPath: (relPosix: string) => boolean,
): DocumentPath | null {
  const namesDocument =
    isSupportedDocFile(relPosix) ||
    isMermaidDoc(relPosix) ||
    isExcalidrawDoc(relPosix) ||
    isEditableTextDoc(relPosix);
  return namesDocument && !isExcludedPath(relPosix) ? storedDocumentPath(relPosix) : null;
}

export async function confinePathToContentDir(
  contentDir: string,
  requestedPath: string,
): Promise<{ abs: string; rel: string }> {
  const contentRoot = await realpath(contentDir);
  const abs = normalize(
    isAbsolute(requestedPath) ? requestedPath : resolve(contentRoot, requestedPath),
  );
  let existing = abs;
  let suffix = '';
  for (;;) {
    try {
      const real = await realpath(existing);
      const resolved = suffix === '' ? real : join(real, suffix);
      const rel = relative(contentRoot, resolved);
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error(`path escapes the content directory: ${requestedPath}`);
      }
      const relPosix = rel.split(sep).join('/');
      return { abs: resolved, rel: relPosix };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const parent = dirname(existing);
      if (parent === existing) throw err;
      suffix =
        suffix === ''
          ? abs.slice(parent.length + 1)
          : join(existing.slice(parent.length + 1), suffix);
      existing = parent;
    }
  }
}

function attachmentDraftDirectory(globalDir: string, draftId: string): string {
  return join(openKnowledgeUploadsDir(globalDir), draftId);
}

function rehydratedGrant(meta: PersistedThreadMeta, globalDir: string | null): string[] {
  const stored = meta.additionalDirectories ?? [];
  const draftId = meta.info.attachmentDraftId;
  if (stored.length === 0 || draftId === undefined || globalDir === null) return stored;
  const current = attachmentDraftDirectory(globalDir, draftId);
  return stored.includes(current) ? stored : [...stored, current];
}

function rehydratedRecord(meta: PersistedThreadMeta, globalDir: string | null): ThreadRecord {
  const status = meta.info.status === 'error' ? 'error' : 'exited';
  const { agent } = meta.info;
  return {
    unclaimed: false,
    info: {
      ...meta.info,
      ...(agent?.source === 'registry'
        ? { agent: { ...agent, name: acpRegistryAgentName(agent.id, agent.name) } }
        : {}),
      status,
      archived: true,
      resumable: meta.info.resumable === false ? false : meta.sessionId !== null,
      queue: undefined,
      steer: undefined,
      signInOutput: undefined,
      newChatSettingsStale: undefined,
      savedLog:
        meta.savedLogFailure === undefined
          ? undefined
          : {
              state: 'incomplete',
              reason: meta.savedLogFailure.reason,
              since: meta.savedLogFailure.since,
            },
    },
    documentPath: meta.documentPath,
    agentRef: meta.agentRef,
    attachmentDraftId: meta.info.attachmentDraftId,
    cwd: meta.cwd,
    additionalDirectories: rehydratedGrant(meta, globalDir),
    agent: null,
    terminalAuthBase: null,
    sessionId: meta.sessionId,
    sessionBeforeRestart: null,
    agentSessionId: threadAgentSessionId(meta.info.threadId),
    events: [],
    baseSeq: meta.info.lastSeq + 1,
    userMessageDigests: new Map(),
    logResolved: false,
    logResolution: null,
    archivedPicks: Promise.resolve(),
    agentStopping: Promise.resolve(),
    openTurnOnDisk: null,
    restart: 'idle',
    cwdBeforeResume: null,
    settingsBeforeResume: null,
    authInFlight: false,
    launchTicket: null,
    suppressUpdates: false,
    lastSuppressedAt: 0,
    subscribers: new Set(),
    pendingPermissions: new Map(),
    reportedToolCalls: new Map(),
    toolCallReportWaiters: new Map(),
    pendingRuntimeConsent: new Map(),
    pendingBinaryConsent: new Map(),
    pendingPiBridgeConsent: new Map(),
    pendingProjectTrustConsent: new Map(),
    projectConfig: null,
    piBridgeDeclined: false,
    lastPiBridgeStatus: null,
    stderrTail: [],
    drainStderr: null,
    authStderr: null,
    turn: THREAD_TURN_IDLE,
    turnSince: Date.now(),
    steerStallTimer: null,
    steerWire: Promise.resolve(),
    unansweredSteers: new Map(),
    returnedSteers: new Map(),
    editHolds: new Set(),
    stallTimer: null,
    resumedTurn: null,
    resumedQuietTimer: null,
    openToolCalls: new Map(),
    agentActivityAt: Date.now(),
    unwatchedSince: null,
    pendingBroadcast: [],
    pendingBroadcastFromSeq: 0,
    flushTimer: null,
    closed: false,
    statusSince: meta.info.lastActivityAt,
    hadUserMessage: true,
    untitledTitle: typeof meta.untitledTitle === 'string' ? meta.untitledTitle : agent?.name,
    hostedMarker: 'none',
    envNotePending: false,
    envFingerprint: typeof meta.envFingerprint === 'string' ? meta.envFingerprint : null,
    routeFailures: [],
    openKnowledgeToolCalls: new Set(),
    projectSkill: null,
    cloudMcp: null,
    agentCli: undefined,
  };
}

interface RouteFailure {
  readonly code: string;
  readonly mayHaveApplied: boolean;
}

const OPEN_KNOWLEDGE_TOOL_CALL_LIMIT = 200;

function rememberOpenKnowledgeToolCall(record: ThreadRecord, toolCallId: string): void {
  record.openKnowledgeToolCalls.add(toolCallId);
  if (record.openKnowledgeToolCalls.size > OPEN_KNOWLEDGE_TOOL_CALL_LIMIT) {
    const oldest = record.openKnowledgeToolCalls.values().next().value;
    if (oldest !== undefined) record.openKnowledgeToolCalls.delete(oldest);
  }
}

function structuredErrors(
  value: unknown,
  depth = 0,
): { code: string; retryable?: boolean; appliedNothing?: true }[] {
  if (depth > 6 || value === null || value === undefined) return [];
  if (typeof value === 'string') {
    const start = value.indexOf('{');
    const end = value.lastIndexOf('}');
    if (start === -1 || end <= start) return [];
    try {
      return structuredErrors(JSON.parse(value.slice(start, end + 1)), depth + 1);
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) return value.flatMap((item) => structuredErrors(item, depth + 1));
  if (typeof value !== 'object') return [];
  const { error } = value as {
    error?: { code?: unknown; retryable?: unknown; data?: { appliedNothing?: unknown } };
  };
  const own =
    error !== null && typeof error === 'object' && typeof error.code === 'string'
      ? [
          {
            code: error.code,
            ...(typeof error.retryable === 'boolean' ? { retryable: error.retryable } : {}),
            ...(error.data?.appliedNothing === true ? { appliedNothing: true as const } : {}),
          },
        ]
      : [];
  return [
    ...own,
    ...Object.entries(value)
      .filter(([key]) => key !== 'error')
      .flatMap(([, nested]) => structuredErrors(nested, depth + 1)),
  ];
}

function routeFailure(update: {
  rawOutput?: unknown;
  content?: unknown;
}): RouteFailure | undefined {
  for (const error of structuredErrors([update.rawOutput ?? null, update.content ?? null])) {
    const category = agentAccessCategory(error.code);
    if (
      category === 'uncertain-write' ||
      (category === 'unavailable' &&
        error.retryable === false &&
        error.appliedNothing !== true &&
        !agentAccessNothingSent(error.code))
    )
      return { code: error.code, mayHaveApplied: true };
    if (category === 'update-required' || category === 'unavailable')
      return { code: error.code, mayHaveApplied: false };
  }
  return undefined;
}

function routeFailureNote(failures: readonly RouteFailure[]): string {
  const uncertain = failures.filter((failure) => failure.mayHaveApplied).map((f) => f.code);
  const unusable = failures.filter((failure) => !failure.mayHaveApplied).map((f) => f.code);
  const notes: string[] = [];
  if (uncertain.length > 0)
    notes.push(
      `An earlier OpenKnowledge call in this chat failed with ${uncertain.join(', ')} after it may already have changed the brain. Read the target's current state before any further write, and do not repeat that change over another route.`,
    );
  if (unusable.length > 0)
    notes.push(
      `An earlier OpenKnowledge call in this chat failed with ${unusable.join(', ')}, so that route is not usable right now. Do not retry it for the same step: use the other available OpenKnowledge route (the CLI or the MCP connection) for the same brain, or tell the user the update or start step the error named.`,
    );
  return `${notes.join(' ')} Do not switch brains or accounts because of it.`;
}

function contextFingerprint(context: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(context)).digest('hex');
}

function offersMode(info: Pick<ThreadInfo, 'modes' | 'configOptions'>, modeId: string): boolean {
  if (info.modes?.availableModes.some((m) => m.id === modeId) === true) return true;
  return (info.configOptions ?? []).some(
    (o) => o.category === 'mode' && initialConfigValueValid(o, modeId),
  );
}

function offeredModeIds(record: ThreadRecord): string[] {
  const ids = (record.info.modes?.availableModes ?? []).map((m) => m.id);
  for (const option of record.info.configOptions ?? []) {
    if (option.category !== 'mode') continue;
    ids.push(...selectOptionValues(option));
  }
  return [...new Set(ids)];
}

function selectOptionValues(option: SessionConfigOption): string[] {
  if (option.type !== 'select') return [];
  return option.options.flatMap((entry) =>
    'value' in entry ? [entry.value] : entry.options.map((o) => o.value),
  );
}

function initialConfigValueValid(option: SessionConfigOption, value: string | boolean): boolean {
  if (typeof value === 'boolean') return option.type === 'boolean';
  return selectOptionValues(option).includes(value);
}

function declinedRuntimeHint(runtimeKind: ManagedRuntimeKind): string {
  const d = describeRuntime(runtimeKind);
  const installUrl =
    runtimeKind === 'node'
      ? 'https://nodejs.org'
      : 'https://docs.astral.sh/uv/getting-started/installation/';
  return `This agent needs \`${d.provides}\`, which isn't installed. OpenKnowledge can download a private copy of ${d.displayName} for you, or install ${d.displayName} yourself (${installUrl}) and it'll be used automatically.`;
}

function expiredRuntimeHint(runtimeKind: ManagedRuntimeKind): string {
  const d = describeRuntime(runtimeKind);
  const installUrl =
    runtimeKind === 'node'
      ? 'https://nodejs.org'
      : 'https://docs.astral.sh/uv/getting-started/installation/';
  return `This agent needs \`${d.provides}\`, which isn't installed. The offer to download a private copy of ${d.displayName} expired before it was answered — start the agent again to get it back, or install ${d.displayName} yourself (${installUrl}) and it'll be used automatically.`;
}

function agentErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function agentErrorData(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const data = (err as { data?: unknown }).data;
  if (data === undefined || data === null) return undefined;
  try {
    return redactDiagnostic(JSON.stringify(data)).slice(0, 300);
  } catch {
    return undefined;
  }
}

function lastFailureMessage(t: ThreadRecord): string | undefined {
  for (let i = t.events.length - 1; i >= 0; i -= 1) {
    const event = t.events[i];
    if (event === undefined || event.kind !== 'status') continue;
    if (event.status !== 'error' && event.status !== 'auth_required') continue;
    return event.detail ?? event.failure?.agentMessage;
  }
  return undefined;
}

type UserMessageEvent = Extract<ThreadEvent, { kind: 'user_message' }>;

function userMessageEvent(
  content: string,
  attachments: readonly AttachmentPart[] | undefined,
  shownAs: string | undefined,
): UserMessageEvent {
  const event: UserMessageEvent = { kind: 'user_message', content, ts: Date.now() };
  if (shownAs !== undefined && shownAs !== content) event.shownAs = shownAs;
  if (attachments !== undefined && attachments.length > 0) event.attachments = attachments;
  return event;
}

async function connectionFailureDetail(
  err: unknown,
  record: ThreadRecord,
  ownsStderrTail: boolean,
): Promise<ThreadFailureDetail> {
  const detail =
    err instanceof AgentLaunchError ||
    err instanceof LauncherArgumentError ||
    err instanceof ThreadOpError
      ? err.message
      : String(err);
  const installReason =
    err instanceof AgentLaunchError || err instanceof ThreadOpError ? err.installReason : undefined;
  return {
    reason: 'connect',
    ...(installReason === undefined ? {} : { installReason }),
    agentMessage: detail,
    machineDetail: joinMachineDetail({
      primary: err instanceof AgentLaunchError ? err.machineDetail : undefined,
      tail: ownsStderrTail ? await stderrTailDetail(record) : undefined,
    }),
  };
}

type OutgoingMessage = Pick<SteerMessage, 'content' | 'attachments' | 'shownAs' | 'resendOfSeq'>;

type ReturnedSteerTranscript = 'shown' | 'not-shown';

interface ReturnedSteer {
  request: TurnRequestId;
  transcript: ReturnedSteerTranscript;
}

function steerMessage(message: OutgoingMessage): SteerMessage {
  const steer: SteerMessage = { content: message.content, ts: Date.now() };
  if (message.shownAs !== undefined) steer.shownAs = message.shownAs;
  if (message.attachments !== undefined && message.attachments.length > 0) {
    steer.attachments = message.attachments;
  }
  if (message.resendOfSeq !== undefined) steer.resendOfSeq = message.resendOfSeq;
  return steer;
}

function queuedFromSteer(steer: SteerMessage): QueuedMessage {
  const demoted: QueuedMessage = { id: crypto.randomUUID(), content: steer.content, ts: steer.ts };
  if (steer.shownAs !== undefined) demoted.shownAs = steer.shownAs;
  if (steer.attachments !== undefined && steer.attachments.length > 0) {
    demoted.attachments = steer.attachments;
  }
  if (steer.resendOfSeq !== undefined) demoted.resendOfSeq = steer.resendOfSeq;
  return demoted;
}

function threadPhase(t: ThreadRecord): ThreadPhase {
  const archived = t.info.archived === true;
  if (t.closed) return archived ? 'archiving' : 'closing';
  return archived ? 'archived' : 'live';
}

function isThreadClosed(t: ThreadRecord): boolean {
  return threadPhase(t) !== 'live';
}

async function settleArchivedPicks(t: ThreadRecord): Promise<void> {
  let pending: Promise<void>;
  do {
    pending = t.archivedPicks;
    await pending;
  } while (pending !== t.archivedPicks);
}

function restoreSettingsBeforeResume(t: ThreadRecord): void {
  if (t.settingsBeforeResume === null) return;
  Object.assign(t.info, t.settingsBeforeResume);
  t.settingsBeforeResume = null;
}

function beginLaunch(
  t: ThreadRecord,
  openKind: OpenKind,
  openTimeline: OpenTimeline,
  prepared: LaunchTicket['prepared'],
  cloudMcpCheck: LaunchTicket['cloudMcpCheck'],
  replyBy: number | null = null,
): LaunchTicket {
  const ticket: LaunchTicket = {
    openKind,
    openTimeline,
    settledLog: null,
    prepared,
    cloudMcpCheck,
    replyBy,
    timedOut: false,
  };
  t.launchTicket = ticket;
  return ticket;
}

function suppressedStatusMessage(suppression: {
  readonly kept: boolean;
  readonly closed: boolean;
  readonly reason: ThreadFailureDetail['reason'] | undefined;
}): string {
  if (suppression.kept) {
    return '[acp-threads] status kept: the trigger does not move a thread from its status';
  }
  if (suppression.closed) return '[acp-threads] status suppressed after thread close';
  if (suppression.reason === 'prompt') {
    return '[acp-threads] status suppressed for a prompt whose agent session left the chat';
  }
  return '[acp-threads] status suppressed for a superseded launch';
}

function connectionOf(t: ThreadRecord): ClientConnection | null {
  return t.agent?.conn ?? null;
}

function hasLiveConnection(t: ThreadRecord): boolean {
  const conn = connectionOf(t);
  return conn !== null && !conn.signal.aborted;
}

function withCurrentQueue(answer: ThreadInfo, t: ThreadRecord): ThreadInfo {
  const { queue: _queueWhenRestarted, ...rest } = answer;
  return t.info.queue === undefined ? rest : { ...rest, queue: t.info.queue };
}

function unsupportedSession(cause: SessionUnsupportedCause, agentName: string): ThreadOpError {
  switch (cause) {
    case 'additional-directories':
      return new ThreadOpError(
        'resume-unsupported',
        'This agent no longer supports additional attachment directories.',
      );
    case 'no-resume-capability':
      return new ThreadOpError(
        'resume-unsupported',
        `${agentName} doesn't support resuming previous sessions`,
      );
  }
}

function ownsLiveChat(t: ThreadRecord, agent: AgentSession): boolean {
  return t.agent === agent && !agent.exited;
}

function agentExited(t: ThreadRecord): boolean {
  return t.agent === null || t.agent.exited;
}

function isCurrentLaunch(t: ThreadRecord, ticket: LaunchTicket): boolean {
  return t.launchTicket === ticket;
}

function ownsLaunchFailure(t: ThreadRecord, ticket: LaunchTicket): boolean {
  return (
    t.launchTicket === ticket || (ticket.timedOut && t.launchTicket === null && !isThreadClosed(t))
  );
}

async function stderrTailDetail(t: ThreadRecord): Promise<string | undefined> {
  const lines = t.stderrTail;
  await t.drainStderr?.();
  const tail = redactDiagnostic(lines.join('\n')).slice(-ACQUISITION_DETAIL_MAX_CHARS);
  return tail === '' ? undefined : tail;
}

function joinMachineDetail({
  primary,
  tail,
}: {
  primary: string | undefined;
  tail: string | undefined;
}): string | undefined {
  if (!primary) return tail?.slice(-ACQUISITION_DETAIL_MAX_CHARS) || undefined;
  if (!tail) return primary.slice(0, ACQUISITION_DETAIL_MAX_CHARS);
  const tailFloor = Math.min(tail.length, 1024);
  const primaryBudget = ACQUISITION_DETAIL_MAX_CHARS - tailFloor - 1;
  const headline =
    primary.length > primaryBudget ? `${primary.slice(0, primaryBudget - 1)}…` : primary;
  const remaining = ACQUISITION_DETAIL_MAX_CHARS - headline.length - 1;
  return `${headline}\n${tail.slice(-remaining)}`;
}

function authMachineDetail(err: unknown, t: ThreadRecord): string | undefined {
  const duringSignIn = t.authStderr === null ? undefined : t.authStderr.join('\n');
  return joinMachineDetail({ primary: agentErrorData(err), tail: duringSignIn });
}

function resumableFromCapabilities(init: InitializeResponse): boolean {
  return savedSessionMethod(init) !== null;
}

const AGENT_WORK_UPDATES: ReadonlySet<SessionUpdate['sessionUpdate']> = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
]);

const WRITING_TOOL_KINDS: ReadonlySet<ToolKind> = new Set(['edit', 'delete', 'move']);

type ReportedToolCall = Extract<SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>;

const REPORTED_TOOL_CALL_LIMIT = 256;

const REPORTED_TOOL_CALL_WAIT_MS = 1_000;

function mergeToolCallEvidence(
  reported: ToolCallEvidence | undefined,
  current: ToolCallEvidence,
): ToolCallEvidence {
  const reportedMeta = asRecord(reported?._meta);
  const currentMeta = asRecord(current._meta);
  return {
    title: current.title ?? reported?.title ?? null,
    rawInput: current.rawInput ?? reported?.rawInput,
    ...(reportedMeta !== null || currentMeta !== null
      ? { _meta: { ...reportedMeta, ...currentMeta } }
      : {}),
  };
}

function rememberReportedToolCall(
  record: ThreadRecord,
  update: ToolCallEvidence & { readonly toolCallId: string },
): void {
  const merged = mergeToolCallEvidence(record.reportedToolCalls.get(update.toolCallId), update);
  record.reportedToolCalls.delete(update.toolCallId);
  record.reportedToolCalls.set(update.toolCallId, merged);
  if (record.reportedToolCalls.size > REPORTED_TOOL_CALL_LIMIT) {
    const oldest = record.reportedToolCalls.keys().next().value;
    if (oldest !== undefined) record.reportedToolCalls.delete(oldest);
  }
  const waiters = record.toolCallReportWaiters.get(update.toolCallId);
  if (waiters === undefined) return;
  record.toolCallReportWaiters.delete(update.toolCallId);
  for (const wake of waiters) wake();
}

async function reportedToolCall(
  record: ThreadRecord,
  agent: AgentSession,
  toolCall: ToolCallUpdate,
  requestMeta: unknown,
  log: PinoLogger,
): Promise<ToolCallEvidence | undefined> {
  const id = toolCall.toolCallId;
  const known = record.reportedToolCalls.get(id);
  if (known !== undefined) return known;
  if (!isCodexMcpApproval(record.info.agent.id, toolCall, requestMeta)) return known;
  await new Promise<void>((resolve) => {
    const waiters = record.toolCallReportWaiters.get(id) ?? [];
    const wake = () => {
      clearTimeout(timer);
      const remaining = (record.toolCallReportWaiters.get(id) ?? []).filter((w) => w !== wake);
      if (remaining.length > 0) record.toolCallReportWaiters.set(id, remaining);
      else record.toolCallReportWaiters.delete(id);
      resolve();
    };
    const timer = setTimeout(() => {
      if (ownsLiveChat(record, agent)) {
        log.warn(
          { threadId: record.info.threadId, toolCallId: id },
          '[acp-threads] no tool call report arrived for a permission request; deciding it without the reported tool',
        );
      }
      wake();
    }, REPORTED_TOOL_CALL_WAIT_MS);
    timer.unref?.();
    waiters.push(wake);
    record.toolCallReportWaiters.set(id, waiters);
  });
  return record.reportedToolCalls.get(id);
}

function hasSessionAttachments(thread: ThreadRecord): boolean {
  return thread.attachmentDraftId !== undefined || (thread.additionalDirectories?.length ?? 0) > 0;
}

function sessionDiagnosticForLog(
  thread: ThreadRecord,
  detail: string | undefined,
): string | undefined {
  return hasSessionAttachments(thread) ? undefined : detail;
}

function clearStale(
  info: ThreadInfo,
  matches: (item: NonNullable<ThreadInfo['newChatSettingsStale']>[number]) => boolean,
): void {
  if (info.newChatSettingsStale === undefined) return;
  const remaining = info.newChatSettingsStale.filter((item) => !matches(item));
  info.newChatSettingsStale = remaining.length === 0 ? undefined : remaining;
}
