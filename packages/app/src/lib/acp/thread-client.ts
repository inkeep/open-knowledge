import type { ResolvedNewChatSettings } from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type {
  AttachmentPart,
  ThreadAttachmentCapabilities,
  ThreadAuthTerminalLaunch,
  ThreadClientFrame,
  ThreadErrorCode,
  ThreadEvent,
  ThreadInfo,
  ThreadInstallFailureReason,
  ThreadRefusalReason,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  isThreadInstallFailureReason,
  isThreadRefusalReason,
  THREAD_DOCUMENT_PATH,
  THREAD_REOPEN_OP_TIMEOUT_MS,
  threadTabState,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  accountKey,
  brainKey,
  type CloudAccountRef,
  homeKey,
  identityOf,
} from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { t } from '@lingui/core/macro';
import { useSyncExternalStore } from 'react';
import type { AgentChatHost } from '@/comments/open-agent-chat';
import { rememberChatValues } from '@/lib/acp/agent-chat-values';
import {
  agentCommandsScope,
  rememberAnnouncedCommands,
  type ThreadInfoUpdate,
} from '@/lib/acp/agent-commands';
import { shownHome } from '@/lib/acp/agent-host';
import { rememberAgentOffer } from '@/lib/acp/agent-offers';
import { type ChatEntryPoint, chatOpenTimings, clickLeadAt } from '@/lib/acp/chat-open-timing';
import { appliedWindowView, subscribeAppliedWindowView } from '@/lib/applied-window-report';
import {
  getShownBrain,
  type LocalPageServer,
  type ShownBrain,
  useShownBrain,
} from '@/lib/brain-scope';
import type { BrowserStorageScope } from '@/lib/browser-storage/web-storage';
import { nameLocalBrainSocket } from '@/lib/local-brain-request';
import { hasAccountSessionEnded, subscribeAccountSession } from '@/lib/page-account';
import { accountWhoseSessionEnds } from '@/lib/storage-scope';
import { toast } from '@/lib/toast';
import { AgentSessionSignalTracker, agentSessionStoppedWaiting } from './agent-session-signals';
import {
  type NewChatSettingsRead,
  newChatSettingsFor,
  newChatSettingsToSend,
} from './held-new-chat-settings';
import { type ChatAgentRef, NewChatDraft } from './new-chat-draft';
import {
  type PendingAnswers,
  type PendingRequestKind,
  PendingRequests,
  type RequestEnding,
  type RequestRefusal,
} from './pending-requests';
import { attachmentPathLines } from './thread-attachment-paths';
import {
  type ThreadChannelEvent,
  type ThreadConnectionStatus,
  threadConnectionStatus,
} from './thread-channel-machine';
import { type ThreadRenderModel, ThreadRenderModelBuilder } from './thread-event-model';
import { threadChannelRunner } from './thread-machine';
import { threadChannelTelemetry } from './thread-machine-telemetry';
import { dropFirstMessage } from './unsent-first-message';

export interface ThreadState {
  readonly info: ThreadInfo;
  readonly events: readonly ThreadEvent[];
  readonly lastSeq: number;
  readonly replayThroughSeq: number;
}

function invalidCreatedThreadInfoField(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return 'info';
  const info = value as Partial<ThreadInfo>;
  if (typeof info.threadId !== 'string' || info.threadId.length === 0) return 'threadId';
  const agent = info.agent;
  if (typeof agent !== 'object' || agent === null) return 'agent';
  if (typeof agent.id !== 'string') return 'agent.id';
  if (typeof agent.name !== 'string') return 'agent.name';
  if (agent.source !== 'custom' && agent.source !== 'registry') return 'agent.source';
  if (typeof info.title !== 'string') return 'title';
  if (typeof info.status !== 'string') return 'status';
  if (typeof info.createdAt !== 'number') return 'createdAt';
  if (typeof info.lastActivityAt !== 'number') return 'lastActivityAt';
  if (typeof info.lastSeq !== 'number') return 'lastSeq';
  return null;
}

function createdThreadIdOf(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || !('threadId' in value)) return null;
  return typeof value.threadId === 'string' ? value.threadId : null;
}

const SEQ_GAP_EVENT: ThreadEvent = Object.freeze({
  kind: 'agent_stderr',
  line: '[missing log entry]',
  ts: 0,
});

export function isMissingLogEntry(event: ThreadEvent): boolean {
  return event === SEQ_GAP_EVENT;
}

const CREATE_TIMEOUT_MS = 30_000;
const RESUME_TIMEOUT_MS = THREAD_REOPEN_OP_TIMEOUT_MS;
const RETRY_TIMEOUT_MS = THREAD_REOPEN_OP_TIMEOUT_MS;
const AUTHENTICATE_TIMEOUT_MS = 5 * 60 * 1000 + 30_000;
const CHANNEL_WAIT_MS = 8_000;
const CREATE_REPEAT_MAX_AGE_MS = 5 * 60_000;
const ARCHIVE_TIMEOUT_MS = 15_000;
const QUEUE_EDIT_TIMEOUT_MS = 10_000;
const CONFIGURE_TIMEOUT_MS = 60_000;

type ErrorFrame = Extract<ThreadServerFrame, { op: 'error' }>;

function refusalReason(frame: ErrorFrame): ThreadRefusalReason | null {
  return frame.code === 'not-ready' && isThreadRefusalReason(frame.reason) ? frame.reason : null;
}

function installFailureReason(frame: ErrorFrame): ThreadInstallFailureReason | null {
  return frame.code === 'install-failed' && isThreadInstallFailureReason(frame.installReason)
    ? frame.installReason
    : null;
}

export function threadInstallFailureOf(err: unknown): ThreadInstallFailureReason | null {
  return err instanceof ThreadCreateError ||
    err instanceof ThreadResumeError ||
    err instanceof ThreadRetryError ||
    err instanceof ThreadAuthenticateError
    ? err.installReason
    : null;
}

export function threadRefusalOf(err: unknown): ThreadRefusalReason | null {
  return err instanceof ThreadResumeError ||
    err instanceof ThreadRetryError ||
    err instanceof ThreadAuthenticateError
    ? err.reason
    : null;
}

export class ThreadCreateError extends Error {
  readonly code: ThreadErrorCode;
  readonly installReason: ThreadInstallFailureReason | null;
  readonly tooLarge: boolean;
  readonly correlated: boolean;
  constructor(
    code: ThreadErrorCode,
    message: string,
    installReason: ThreadInstallFailureReason | null = null,
    tooLarge = false,
    correlated = true,
  ) {
    super(message);
    this.name = 'ThreadCreateError';
    this.code = code;
    this.installReason = installReason;
    this.tooLarge = tooLarge;
    this.correlated = correlated;
  }
}

export class ThreadResumeError extends Error {
  readonly code: ThreadErrorCode | 'timeout';
  readonly reason: ThreadRefusalReason | null;
  readonly installReason: ThreadInstallFailureReason | null;
  constructor(
    code: ThreadErrorCode | 'timeout',
    message: string,
    reason: ThreadRefusalReason | null = null,
    installReason: ThreadInstallFailureReason | null = null,
  ) {
    super(message);
    this.name = 'ThreadResumeError';
    this.code = code;
    this.reason = reason;
    this.installReason = installReason;
  }
}

export class ThreadRetryError extends Error {
  readonly code: ThreadErrorCode | 'timeout';
  readonly reason: ThreadRefusalReason | null;
  readonly installReason: ThreadInstallFailureReason | null;
  constructor(
    code: ThreadErrorCode | 'timeout',
    message: string,
    reason: ThreadRefusalReason | null = null,
    installReason: ThreadInstallFailureReason | null = null,
  ) {
    super(message);
    this.name = 'ThreadRetryError';
    this.code = code;
    this.reason = reason;
    this.installReason = installReason;
  }
}

class ThreadAuthenticateError extends Error {
  readonly code: ThreadErrorCode | 'timeout';
  readonly reason: ThreadRefusalReason | null;
  readonly installReason: ThreadInstallFailureReason | null;
  constructor(
    code: ThreadErrorCode | 'timeout',
    message: string,
    reason: ThreadRefusalReason | null = null,
    installReason: ThreadInstallFailureReason | null = null,
  ) {
    super(message);
    this.name = 'ThreadAuthenticateError';
    this.code = code;
    this.reason = reason;
    this.installReason = installReason;
  }
}

export type ThreadCancelOutcome = 'sent' | 'channel-unavailable';

export type PromptReceipt =
  | { readonly kind: 'accepted' }
  | ({ readonly kind: 'refused'; readonly message: string; readonly tooLarge?: true } & (
      | { readonly code: 'not-ready'; readonly reason: ThreadRefusalReason | null }
      | { readonly code: Exclude<ThreadErrorCode, 'not-ready'>; readonly reason: null }
    ))
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'not-sent' };

export type ThreadChannelUnavailableCode = 'channel-unavailable' | 'channel-dropped';

export class ThreadChannelUnavailableError extends Error {
  readonly code: ThreadChannelUnavailableCode;
  constructor(code: ThreadChannelUnavailableCode = 'channel-unavailable') {
    super(
      code === 'channel-dropped'
        ? 'agent-thread channel closed before the answer arrived'
        : 'agent-thread channel is not connected',
    );
    this.name = 'ThreadChannelUnavailableError';
    this.code = code;
  }
}

const DRAFT_REQUESTS: readonly PendingRequestKind[] = ['create', 'resume', 'message'];
const TURN_REQUESTS: readonly PendingRequestKind[] = ['create', 'resume', 'retry', 'message'];

interface RequestFailures {
  readonly refused: (refusal: RequestRefusal) => Error;
  readonly malformed: (detail: string) => Error;
  readonly timeout: () => Error;
}

function unreadableAnswer(detail: string): Error {
  return new Error(`unreadable answer: ${detail}`);
}

function settle<Answer, Value>(
  resolve: (value: Value) => void,
  reject: (err: Error) => void,
  ending: RequestEnding<Answer>,
  answered: (answer: Answer) => Value,
  failures: RequestFailures,
): void {
  switch (ending.kind) {
    case 'answered':
      resolve(answered(ending.answer));
      return;
    case 'refused':
      reject(failures.refused(ending));
      return;
    case 'malformed':
      reject(failures.malformed(ending.detail));
      return;
    case 'timeout':
      reject(failures.timeout());
      return;
    case 'channel-dropped':
      reject(new ThreadChannelUnavailableError('channel-dropped'));
      return;
    case 'channel-stopped':
      reject(new ThreadChannelUnavailableError());
      return;
    default:
      ending satisfies never;
  }
}

function messageReceipt(ending: RequestEnding<PendingAnswers['message']>): PromptReceipt {
  switch (ending.kind) {
    case 'answered':
      return { kind: 'accepted' };
    case 'refused':
      return ending.code === 'not-ready'
        ? { kind: 'refused', code: ending.code, reason: ending.reason, message: ending.message }
        : {
            kind: 'refused',
            code: ending.code,
            reason: null,
            message: ending.message,
            ...(ending.tooLarge === true ? { tooLarge: true } : {}),
          };
    case 'malformed':
    case 'timeout':
    case 'channel-dropped':
    case 'channel-stopped':
      return { kind: 'unconfirmed' };
    default:
      return ending satisfies never;
  }
}

export class ThreadAttachmentsUnavailableError extends Error {
  constructor() {
    super('chat attachments are unavailable');
    this.name = 'ThreadAttachmentsUnavailableError';
  }
}

export class ThreadLaunchAbandonedError extends Error {
  constructor() {
    super('the chat launch was no longer wanted before it was sent');
    this.name = 'ThreadLaunchAbandonedError';
  }
}

type AttachmentBridge = NonNullable<NonNullable<Window['okDesktop']>['chatAttachments']>;

interface FolderHold {
  readonly draftId: string | undefined;
  readonly deliveryId: string | undefined;
  readonly refused: boolean;
}

interface CreateInputs {
  readonly attachmentDraftId: string | undefined;
  readonly deliveryId: string | undefined;
  readonly newChatSettings: ResolvedNewChatSettings | undefined;
}

function holdFolder(
  bridge: AttachmentBridge | undefined,
  draftId: string | undefined,
): FolderHold | Promise<FolderHold> {
  if (bridge === undefined || draftId === undefined)
    return { draftId, deliveryId: undefined, refused: false };
  const deliveryId = crypto.randomUUID();
  return bridge
    .dispatch({ kind: 'retain', draftId, deliveryId })
    .catch(() => null)
    .then((retained) => {
      if (retained?.ok === true) return { draftId, deliveryId, refused: false };
      console.warn('[chat-attachments] thread folder unavailable', {
        kind: retained?.ok === false ? retained.reason : 'unavailable',
      });
      return { draftId: undefined, deliveryId: undefined, refused: true };
    });
}

async function releaseFolderHold(
  bridge: AttachmentBridge | undefined,
  { draftId, deliveryId }: Pick<FolderHold, 'draftId' | 'deliveryId'>,
): Promise<void> {
  if (bridge === undefined || draftId === undefined || deliveryId === undefined) return;
  try {
    const released = await bridge.dispatch({ kind: 'release', draftId, deliveryId });
    if (!released.ok) console.warn('[chat-attachments] release unavailable');
  } catch {
    console.warn('[chat-attachments] release unavailable');
  }
}

function createInputsFrom(
  hold: FolderHold,
  settings: ResolvedNewChatSettings | undefined,
  chosenFolder: boolean,
): CreateInputs {
  if (hold.refused && chosenFolder) throw new ThreadAttachmentsUnavailableError();
  return {
    attachmentDraftId: hold.draftId,
    deliveryId: hold.deliveryId,
    newChatSettings: newChatSettingsToSend(settings),
  };
}

export type ThreadListStatus = 'loading' | 'loaded' | 'unreachable';

export class AgentThreadClient {
  private readonly commandsScope: BrowserStorageScope | undefined;

  constructor(commandsScope?: BrowserStorageScope) {
    this.commandsScope = commandsScope;
  }

  readonly newChat: NewChatDraft = new NewChatDraft({
    takesIntents: async () => {
      this.connectNow();
      await this.waitForOpen(CHANNEL_WAIT_MS);
      await this.waitUntil(() => this.handshakeReady(), CHANNEL_WAIT_MS);
      return this.attachmentCapabilities()?.earlyStart === true;
    },
    isReady: () => this.handshakeReady(),
    send: (frame) => this.send(frame),
  });
  private url: string | null = null;
  private background = false;
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private threads = new Map<string, ThreadState>();
  private listeners = new Set<() => void>();
  private readonly channelTelemetry = threadChannelTelemetry();
  private readonly channel = threadChannelRunner(this.channelTelemetry);
  private readonly pending = new PendingRequests({
    onEnded: (record) => {
      this.channelTelemetry.requestEnded(record);
      if (
        record.ending === 'timeout' &&
        this.background &&
        TURN_REQUESTS.includes(record.request) &&
        !this.hasUnfinishedWork()
      )
        this.send({ op: 'list' });
    },
  });
  private openedArchived = new Set<string>();
  private readonly dismissedDuringCreate = new Set<Set<string>>();
  private readonly subscribedOnSocket = new Set<string>();
  private readonly archivedReplayOnSocket = new Set<string>();
  private pendingAttachmentDeletes = new Set<string>();
  private lastViewedByThread = new Map<string, number>();
  private reqCounter = 0;
  private version = 0;
  private initialRosterIds: ReadonlySet<string> | null = null;
  private returning = false;
  private rosterCount = 0;
  private latestSendId: string | undefined;
  private confirmationTail: Promise<void> = Promise.resolve();

  markThreadViewed = (threadId: string): void => {
    const state = this.threads.get(threadId);
    if (state === undefined) return;
    if (state.info.status !== 'ready') return;
    const at = state.info.lastActivityAt;
    if (this.lastViewedByThread.get(threadId) === at) return;
    this.lastViewedByThread.set(threadId, at);
    this.bump();
  };

  getThreadUnread = (threadId: string): boolean => {
    const state = this.threads.get(threadId);
    if (state === undefined) return false;
    if (state.info.status !== 'ready') return false;
    const seen = this.lastViewedByThread.get(threadId);
    if (seen === undefined) return false;
    return state.info.lastActivityAt > seen;
  };

  signalIntent(agent: ChatAgentRef): Promise<void> {
    return this.newChat.signal(agent);
  }

  withdrawIntent(): void {
    this.newChat.withdraw();
  }

  keepWhileUnfinished(): void {
    this.withdrawIntent();
    this.background = true;
    for (const id of this.openedArchived) this.closeThread(id);
    if (!this.hasUnfinishedWork()) this.setUrl(null);
  }

  private hasUnfinishedWork(): boolean {
    if (this.pending.hasWaiting(TURN_REQUESTS)) return true;
    return this.getThreads().some((info) => {
      const state = threadTabState(info);
      return state === 'working' || state === 'needs-you';
    });
  }

  showAt(url: string | null): void {
    const returning = this.background && url !== null && url === this.url;
    this.background = false;
    this.setUrl(url);
    this.returning = returning || this.returning;
    if (returning) {
      for (const [threadId, state] of this.threads) {
        this.threads.set(threadId, {
          ...state,
          replayThroughSeq: Number.POSITIVE_INFINITY,
        });
      }
      this.initialRosterIds = new Set(this.getOpenTabs().map((info) => info.threadId));
      this.bump();
      this.send({ op: 'list' });
    }
  }

  setUrl(url: string | null): void {
    if (url === this.url) return;
    this.returning = false;
    this.teardownSocket();
    this.url = url;
    this.initialRosterIds = null;
    this.latestSendId = undefined;
    this.threads.clear();
    this.modelBuilders.clear();
    this.signalTrackers.clear();
    this.openedArchived.clear();
    this.pendingAttachmentDeletes.clear();
    this.pendingAssociations.clear();
    this.associationTail = Promise.resolve();
    this.bump();
    if (url !== null) this.connect();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getDeliversOpenFile = (): boolean => this.attachmentCapabilities()?.projectFiles === true;

  private attachmentCapabilities(): ThreadAttachmentCapabilities | null {
    const channel = this.channel.snapshot();
    return channel.kind === 'ready' ? channel.capabilities : null;
  }

  private handshakeReady(): boolean {
    return this.channel.snapshot().kind === 'ready';
  }

  private channelEvent(event: ThreadChannelEvent): void {
    const before = this.channel.snapshot();
    this.channel.send(event);
    const after = this.channel.snapshot();
    if (after === before) return;
    if (after.kind !== 'ready') this.newChat.channelClosed();
    else if (before.kind !== 'ready') this.newChat.channelReady();
    this.bump();
  }

  private threadsSnapshot: ThreadInfo[] = [];
  private threadsSnapshotVersion = -1;
  getThreads = (): ThreadInfo[] => {
    if (this.threadsSnapshotVersion !== this.version) {
      this.threadsSnapshot = [...this.threads.values()]
        .map((t) => t.info)
        .sort((a, b) => a.createdAt - b.createdAt);
      this.threadsSnapshotVersion = this.version;
    }
    return this.threadsSnapshot;
  };

  private openTabsSnapshot: ThreadInfo[] = [];
  private openTabsSnapshotVersion = -1;
  getOpenTabs = (): ThreadInfo[] => {
    if (this.openTabsSnapshotVersion !== this.version) {
      this.openTabsSnapshot = [...this.threads.values()]
        .map((t) => t.info)
        .filter((info) => info.archived !== true || this.openedArchived.has(info.threadId))
        .sort((a, b) => a.createdAt - b.createdAt);
      this.openTabsSnapshotVersion = this.version;
    }
    return this.openTabsSnapshot;
  };

  getThread = (threadId: string): ThreadState | null => this.threads.get(threadId) ?? null;

  getInitialRosterThreadIds = (): ReadonlySet<string> | null => this.initialRosterIds;

  getListStatus = (): ThreadListStatus => {
    if (this.initialRosterIds !== null) return 'loaded';
    const channel = this.channel.snapshot();
    return 'failures' in channel && channel.failures > 0 ? 'unreachable' : 'loading';
  };

  private readonly modelBuilders = new Map<string, ThreadRenderModelBuilder>();
  getThreadModel = (threadId: string): ThreadRenderModel | null => {
    const state = this.threads.get(threadId);
    if (state === undefined) return null;
    let builder = this.modelBuilders.get(threadId);
    if (builder === undefined) {
      builder = new ThreadRenderModelBuilder(state.info.agent);
      this.modelBuilders.set(threadId, builder);
    }
    return builder.sync(state.events);
  };

  private readonly signalTrackers = new Map<string, AgentSessionSignalTracker>();
  getThreadStoppedWaiting = (threadId: string): boolean => {
    const state = this.threads.get(threadId);
    if (state === undefined || state.info.archived === true) return false;
    let tracker = this.signalTrackers.get(threadId);
    if (tracker === undefined) {
      tracker = new AgentSessionSignalTracker();
      this.signalTrackers.set(threadId, tracker);
    }
    return agentSessionStoppedWaiting(tracker.sync(state.events));
  };

  getConnectionStatus = (): ThreadConnectionStatus =>
    threadConnectionStatus(this.channel.snapshot());

  getConnectionGeneration = (): number => this.channel.snapshot().generation;

  getRosterCount = (): number => this.rosterCount;

  getThreadScope = (): string | null => this.url;

  private readonly pendingAssociations = new Map<string, ThreadInfo>();
  private associationTail: Promise<void> = Promise.resolve();

  private async associateAttachments(
    info: ThreadInfo,
    draftId: string,
    restoring = false,
  ): Promise<boolean> {
    const bridge = typeof window === 'undefined' ? undefined : window.okDesktop?.chatAttachments;
    if (bridge === undefined) return true;
    if (this.background) return false;
    const scope = this.url;
    try {
      const result = await bridge.dispatch({ kind: 'associate', draftId, threadId: info.threadId });
      if (scope !== this.url) return false;
      if (result.ok) {
        this.pendingAssociations.delete(draftId);
        return true;
      }
      if (restoring && !this.pendingAssociations.has(draftId) && result.reason !== 'storage-failed')
        return false;
    } catch {}
    if (scope !== this.url) return false;
    this.pendingAssociations.set(draftId, info);
    console.warn('[chat-attachments] association unavailable');
    return false;
  }

  private createInputs(
    bridge: AttachmentBridge | undefined,
    folder: string | undefined | Promise<string | undefined>,
    settings: NewChatSettingsRead,
    chosenFolder: boolean,
  ): CreateInputs | Promise<CreateInputs> {
    const handshake = this.handshakeReady() ? null : this.waitForHandshake();
    const hold =
      folder instanceof Promise
        ? folder.then((draftId) => holdFolder(bridge, draftId))
        : holdFolder(bridge, folder);
    if (handshake === null && !(hold instanceof Promise) && !(settings instanceof Promise))
      return createInputsFrom(hold, settings, chosenFolder);
    return (async () => {
      try {
        await handshake;
        const held = await hold;
        const read = await settings;
        if (!this.handshakeReady()) {
          this.connectNow();
          await this.waitForHandshake();
        }
        return createInputsFrom(held, read, chosenFolder);
      } catch (error) {
        void Promise.resolve(hold).then((held) => releaseFolderHold(bridge, held));
        throw error;
      }
    })();
  }

  private waitForHandshake(): Promise<void> {
    return this.waitForOpen(CHANNEL_WAIT_MS).then(() =>
      this.waitUntil(() => this.handshakeReady(), CHANNEL_WAIT_MS),
    );
  }

  async createThread(
    params: {
      agent: { source: 'registry' | 'custom'; id: string };
      prompt?: string;
      attachments?: readonly AttachmentPart[];
      attachmentDraftId?: string;
      documentPath?: string;
      commentThreadId?: string;
      titleHint?: string;
      newChatSettings?: ResolvedNewChatSettings;
    },
    onCreated?: (info: ThreadInfo) => void,
    options: {
      readonly stillWanted?: () => boolean;
      readonly repeatSignal?: AbortSignal;
      readonly clickedAt?: number;
      readonly entryPoint?: ChatEntryPoint;
    } = {},
  ): Promise<ThreadInfo> {
    const requestedAt = performance.now();
    const { clickedAt, entryPoint } = options;
    const bridge = typeof window === 'undefined' ? undefined : window.okDesktop?.chatAttachments;
    const folder = this.newChat.folderForCreate(params.agent, params.attachmentDraftId);
    this.connectNow();
    const inputs = this.createInputs(
      bridge,
      folder,
      params.newChatSettings ?? newChatSettingsFor(params.agent.id),
      params.attachmentDraftId !== undefined,
    );
    const { attachmentDraftId, deliveryId, newChatSettings } =
      inputs instanceof Promise ? await inputs : inputs;
    const releaseDelivery = (): Promise<void> =>
      releaseFolderHold(bridge, { draftId: attachmentDraftId, deliveryId });
    const wanted = options.stillWanted?.() !== false;
    if (!wanted || !this.handshakeReady()) {
      await releaseDelivery();
      throw wanted ? new ThreadChannelUnavailableError() : new ThreadLaunchAbandonedError();
    }
    const submissionId = crypto.randomUUID();
    const capabilities = this.attachmentCapabilities();
    const sentAt = performance.now();
    const firstSend = {
      url: this.url,
      submissionScope:
        capabilities?.repeatRefusedAfterDelete === true ? capabilities.submissionScope : undefined,
      sentAt,
      sentWallMs: Date.now(),
    };
    const dismissed = new Set<string>();
    this.dismissedDuringCreate.add(dismissed);
    let dispatched = false;
    const sendCreate = (): Promise<ThreadInfo> => {
      this.reqCounter += 1;
      const reqId = `create-${this.reqCounter}`;
      const created = new Promise<ThreadInfo>((resolve, reject) => {
        this.pending.open(
          'create',
          { reqId, threadId: null, timeoutMs: CREATE_TIMEOUT_MS },
          (ending) =>
            settle(
              resolve,
              reject,
              ending,
              (info) => {
                chatOpenTimings.track(info.threadId, {
                  agentId: params.agent.id,
                  entryPoint,
                  clickedAt,
                  requestedAt,
                  sentAt,
                });
                try {
                  onCreated?.(info);
                } catch (error) {
                  console.error(
                    '[agent-threads] created-thread callback failed for',
                    info.threadId,
                    error,
                  );
                }
                return info;
              },
              {
                refused: (refusal) =>
                  new ThreadCreateError(
                    refusal.code,
                    refusal.message,
                    refusal.installReason,
                    refusal.tooLarge === true,
                    refusal.uncorrelated !== true,
                  ),
                malformed: (detail) => new Error(`invalid created thread info: ${detail}`),
                timeout: () => new Error('thread creation timed out'),
              },
            ),
        );
      });
      const { documentPath, ...request } = params;
      const sent = this.send({
        op: 'create',
        reqId,
        submissionId,
        ...(clickedAt === undefined
          ? {}
          : { clickLead: clickLeadAt({ clickedAt, requestedAt, sentAt: performance.now() }) }),
        ...request,
        [THREAD_DOCUMENT_PATH]: documentPath,
        ...(attachmentDraftId === undefined ? {} : { attachmentDraftId }),
        newChatSettings,
      });
      dispatched ||= sent;
      return created;
    };
    let refused = false;
    try {
      const info = await sendCreate().catch(async (error: unknown) => {
        const dropped =
          error instanceof ThreadChannelUnavailableError && error.code === 'channel-dropped';
        if (!dropped || !(await this.canRepeatCreate(firstSend, options))) throw error;
        const sentBefore = this.latestSendId;
        const repeated = sendCreate();
        if (this.latestSendId !== sentBefore) this.takeNoGuessedRefusalForLatestSend();
        return repeated.catch((unanswered: unknown) => {
          if (unanswered instanceof ThreadCreateError && unanswered.correlated) {
            if (unanswered.code === 'unknown-thread') this.send({ op: 'list' });
            throw unanswered;
          }
          console.warn('[agent-threads] repeated create has no answer from the host', {
            kind: repeatWithNoAnswerKind(unanswered),
          });
          throw error;
        });
      });
      if (info.archived === true && !dismissed.has(info.threadId)) {
        if (this.hostOmitsHistoryOf(info.threadId)) {
          this.openArchivedThread(info.threadId);
        } else {
          this.openedArchived.add(info.threadId);
          this.bump();
        }
      }
      if (bridge !== undefined && attachmentDraftId !== undefined) {
        await this.associateAttachments(info, attachmentDraftId);
      }
      return info;
    } catch (error) {
      refused = error instanceof ThreadCreateError;
      if (
        dispatched &&
        error instanceof ThreadChannelUnavailableError &&
        error.code === 'channel-unavailable'
      )
        throw new ThreadChannelUnavailableError('channel-dropped');
      throw error;
    } finally {
      this.dismissedDuringCreate.delete(dismissed);
      if (!dispatched || refused) await releaseDelivery();
    }
  }

  private forgetSubscriptionsOfSocket(): void {
    this.subscribedOnSocket.clear();
    this.archivedReplayOnSocket.clear();
  }

  private takeNoGuessedRefusalForLatestSend(): void {
    this.latestSendId = undefined;
  }

  private hostOmitsHistoryOf(threadId: string): boolean {
    return this.subscribedOnSocket.has(threadId) && !this.archivedReplayOnSocket.has(threadId);
  }

  private async canRepeatCreate(
    first: {
      readonly url: string | null;
      readonly submissionScope: string | undefined;
      readonly sentAt: number;
      readonly sentWallMs: number;
    },
    intent: { readonly stillWanted?: () => boolean; readonly repeatSignal?: AbortSignal },
  ): Promise<boolean> {
    if (first.submissionScope === undefined) return false;
    this.connectNow();
    try {
      await this.waitForOpen(CHANNEL_WAIT_MS, intent.repeatSignal);
      await this.waitUntil(() => this.handshakeReady(), CHANNEL_WAIT_MS, intent.repeatSignal);
    } catch {
      return false;
    }
    const ageMs = Math.max(Date.now() - first.sentWallMs, performance.now() - first.sentAt);
    return (
      this.url === first.url &&
      this.attachmentCapabilities()?.submissionScope === first.submissionScope &&
      !this.background &&
      servesTheShownPlace(this) &&
      intent.stillWanted?.() !== false &&
      intent.repeatSignal?.aborted !== true &&
      ageMs <= CREATE_REPEAT_MAX_AGE_MS
    );
  }

  async listThreads(): Promise<ThreadInfo[]> {
    this.connectNow();
    await this.waitUntil(() => this.handshakeReady(), CHANNEL_WAIT_MS);
    return this.getThreads();
  }

  async refreshThreads(): Promise<ThreadInfo[]> {
    this.connectNow();
    await this.waitForOpen(CHANNEL_WAIT_MS);
    const before = this.rosterCount;
    this.send({ op: 'list' });
    await this.waitUntil(() => this.rosterCount > before, CHANNEL_WAIT_MS);
    return this.getThreads();
  }

  prompt(threadId: string, content: string, attachments?: readonly AttachmentPart[]): void {
    const trimmed = content.trim();
    const hasAttachments = attachments !== undefined && attachments.length > 0;
    if (trimmed === '' && !hasAttachments) return;
    this.reqCounter += 1;
    this.send({
      op: 'prompt',
      threadId,
      reqId: `prompt-${this.reqCounter}`,
      content: trimmed,
      ...(hasAttachments ? { attachments } : {}),
    });
  }

  promptAndConfirm(
    threadId: string,
    content: string,
    attachments?: readonly AttachmentPart[],
    shownAs?: string,
    resendOfSeq?: number,
  ): Promise<PromptReceipt> {
    return this.confirmMessage('prompt', threadId, content, attachments, shownAs, resendOfSeq);
  }

  steerAndConfirm(
    threadId: string,
    content: string,
    attachments?: readonly AttachmentPart[],
  ): Promise<PromptReceipt> {
    return this.confirmMessage('steer', threadId, content, attachments);
  }

  private confirmMessage(
    op: 'prompt' | 'steer',
    threadId: string,
    content: string,
    attachments?: readonly AttachmentPart[],
    shownAs?: string,
    resendOfSeq?: number,
  ): Promise<PromptReceipt> {
    const scope = this.url;
    const pending = this.confirmationTail.then(() =>
      scope === this.url
        ? this.messageAndConfirm(op, threadId, content, attachments, shownAs, resendOfSeq)
        : ({ kind: 'not-sent' } as const),
    );
    this.confirmationTail = pending.then(() => {});
    return pending;
  }

  private async messageAndConfirm(
    op: 'prompt' | 'steer',
    threadId: string,
    content: string,
    attachments?: readonly AttachmentPart[],
    shownAs?: string,
    resendOfSeq?: number,
  ): Promise<PromptReceipt> {
    this.connectNow();
    try {
      await this.waitForOpen(CHANNEL_WAIT_MS);
      await this.waitUntil(() => this.handshakeReady(), CHANNEL_WAIT_MS);
    } catch {
      return { kind: 'not-sent' };
    }
    this.reqCounter += 1;
    const reqId = `${op}-${this.reqCounter}`;
    const hasAttachments = attachments !== undefined && attachments.length > 0;
    const receipt = new Promise<PromptReceipt>((resolve) => {
      this.pending.open('message', { reqId, threadId, timeoutMs: CHANNEL_WAIT_MS }, (ending) =>
        resolve(messageReceipt(ending)),
      );
    });
    const acknowledgements = this.attachmentCapabilities()?.sendAcknowledgements === true;
    const sent = this.send({
      op,
      threadId,
      reqId,
      content: content.trim(),
      ...(shownAs === undefined ? {} : { shownAs }),
      ...(hasAttachments ? { attachments } : {}),
      ...(resendOfSeq === undefined ? {} : { resendOfSeq }),
    });
    if (sent && !acknowledgements) {
      const before = this.rosterCount;
      this.send({ op: 'list' });
      this.waitUntil(() => this.rosterCount > before, CHANNEL_WAIT_MS).then(
        () => this.pending.answer('message', reqId, null),
        () => {},
      );
    }
    return receipt;
  }

  steer(threadId: string, content: string, attachments?: readonly AttachmentPart[]): void {
    const trimmed = content.trim();
    const hasAttachments = attachments !== undefined && attachments.length > 0;
    if (trimmed === '' && !hasAttachments) return;
    this.reqCounter += 1;
    this.send({
      op: 'steer',
      threadId,
      reqId: `steer-${this.reqCounter}`,
      content: trimmed,
      ...(hasAttachments ? { attachments } : {}),
    });
  }

  editQueued(threadId: string, id: string, content: string): Promise<void> {
    const trimmed = content.trim();
    if (trimmed === '') return Promise.resolve();
    this.reqCounter += 1;
    const reqId = `queue-edit-${this.reqCounter}`;
    const promise = new Promise<void>((resolve, reject) => {
      this.pending.open(
        'queue-edit',
        { reqId, threadId, timeoutMs: QUEUE_EDIT_TIMEOUT_MS },
        (ending) => {
          if (ending.kind === 'refused') reject(new Error(ending.message));
          else resolve();
        },
      );
    });
    this.send({ op: 'queue_edit', threadId, id, content: trimmed, reqId });
    return promise;
  }

  holdQueued(threadId: string, id: string, held: boolean, pause?: 'edit'): void {
    this.send(
      pause === undefined
        ? { op: 'queue_hold', threadId, id, held }
        : { op: 'queue_hold', threadId, id, held, pause },
    );
  }

  removeQueued(threadId: string, id: string): void {
    this.send({ op: 'queue_remove', threadId, id });
  }

  sendQueuedNow(threadId: string, id: string): void {
    this.send({ op: 'queue_send_now', threadId, id });
  }

  respondPermission(
    threadId: string,
    requestId: string,
    outcome: { kind: 'selected'; optionId: string } | { kind: 'cancelled' },
  ): void {
    this.send({ op: 'permission_response', threadId, requestId, outcome });
  }

  respondBinaryConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): boolean {
    return this.send({ op: 'binary_consent_response', threadId, requestId, outcome });
  }

  respondRuntimeConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): void {
    this.send({ op: 'runtime_consent_response', threadId, requestId, outcome });
  }

  respondPiBridgeConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): void {
    this.send({ op: 'pi_bridge_consent_response', threadId, requestId, outcome });
  }

  respondProjectTrustConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): void {
    this.send({ op: 'project_trust_consent_response', threadId, requestId, outcome });
  }

  cancel(threadId: string): ThreadCancelOutcome {
    if (this.send({ op: 'cancel', threadId })) return 'sent';
    this.connectNow();
    return 'channel-unavailable';
  }

  setMode(threadId: string, modeId: string): Promise<boolean> {
    return this.configure(threadId, (reqId) => ({ op: 'set_mode', threadId, modeId, reqId }));
  }

  renameThread(threadId: string, title: string): void {
    const trimmed = title.trim();
    if (trimmed === '') return;
    this.send({ op: 'rename', threadId, title: trimmed });
  }

  setConfigOption(threadId: string, configId: string, value: string | boolean): Promise<boolean> {
    return this.configure(threadId, (reqId) => ({
      op: 'set_config_option',
      threadId,
      configId,
      value,
      reqId,
    }));
  }

  private configure(
    threadId: string,
    frame: (reqId: string) => ThreadClientFrame,
  ): Promise<boolean> {
    this.reqCounter += 1;
    const reqId = `configure-${this.reqCounter}`;
    const answered = new Promise<boolean>((resolve) => {
      this.pending.open(
        'configure',
        { reqId, threadId, timeoutMs: CONFIGURE_TIMEOUT_MS },
        (ending) => {
          if (ending.kind === 'refused' && !this.background) {
            toast.show({ title: t`Setting not changed: ${ending.message}`, tone: 'error' });
          }
          resolve(ending.kind === 'answered' && ending.answer);
        },
      );
    });
    this.send(frame(reqId));
    return answered;
  }

  closeThread(threadId: string): void {
    for (const dismissed of this.dismissedDuringCreate) dismissed.add(threadId);
    const state = this.threads.get(threadId);
    if (state?.info.archived === true) {
      this.send({ op: 'unsubscribe', threadId });
      this.openedArchived.delete(threadId);
      this.modelBuilders.delete(threadId);
      this.threads.set(threadId, {
        info: state.info,
        events: [],
        lastSeq: -1,
        replayThroughSeq: Number.POSITIVE_INFINITY,
      });
      this.bump();
      return;
    }
    this.send({ op: 'close', threadId });
    this.openedArchived.delete(threadId);
    this.modelBuilders.delete(threadId);
    this.signalTrackers.delete(threadId);
    if (this.threads.delete(threadId)) this.bump();
  }

  async archiveThread(threadId: string): Promise<void> {
    this.connectNow();
    await this.waitForOpen(CHANNEL_WAIT_MS);
    const before = this.rosterCount;
    this.closeThread(threadId);
    await this.waitUntil(() => {
      const state = this.threads.get(threadId);
      return state === undefined ? this.rosterCount > before : state.info.archived === true;
    }, ARCHIVE_TIMEOUT_MS);
  }

  openArchivedThread(threadId: string, clickedAt?: number): void {
    const state = this.threads.get(threadId);
    if (state === undefined || state.info.archived !== true) return;
    if (this.openedArchived.has(threadId)) return;
    this.openedArchived.add(threadId);
    if (clickedAt !== undefined) {
      const sentAt = performance.now();
      chatOpenTimings.track(threadId, {
        agentId: state.info.agent.id,
        entryPoint: 'saved-chat',
        clickedAt,
        requestedAt: sentAt,
        sentAt,
      });
    }
    this.send({ op: 'subscribe', threadId, sinceSeq: state.lastSeq + 1 });
    this.bump();
  }

  deleteThread(threadId: string): void {
    dropFirstMessage(threadId);
    if (this.ws !== null && this.ws.readyState === WebSocket.OPEN)
      this.pendingAttachmentDeletes.add(threadId);
    this.send({ op: 'delete', threadId });
    this.openedArchived.delete(threadId);
    this.modelBuilders.delete(threadId);
    this.signalTrackers.delete(threadId);
    this.lastViewedByThread.delete(threadId);
    if (this.threads.delete(threadId)) this.bump();
  }

  async resumeThread(
    threadId: string,
    prompt?: string,
    attachments?: readonly AttachmentPart[],
    clickedAt?: number,
  ): Promise<ThreadInfo> {
    const requestedAt = performance.now();
    this.connectNow();
    await this.waitForOpen(CHANNEL_WAIT_MS);
    await this.waitUntil(() => this.handshakeReady(), CHANNEL_WAIT_MS);
    this.reqCounter += 1;
    const reqId = `resume-${this.reqCounter}`;
    const sentAt = performance.now();
    const promise = new Promise<ThreadInfo>((resolve, reject) => {
      this.pending.open('resume', { reqId, threadId, timeoutMs: RESUME_TIMEOUT_MS }, (ending) =>
        settle(
          resolve,
          reject,
          ending,
          (info) => {
            chatOpenTimings.track(info.threadId, {
              agentId: info.agent.id,
              entryPoint: 'resume',
              clickedAt,
              requestedAt,
              sentAt,
              waitsForPaint: false,
            });
            return info;
          },
          {
            refused: (refusal) =>
              new ThreadResumeError(
                refusal.code,
                refusal.message,
                refusal.reason,
                refusal.installReason,
              ),
            malformed: unreadableAnswer,
            timeout: () => new ThreadResumeError('timeout', 'resume timed out'),
          },
        ),
      );
    });
    this.send({
      op: 'resume',
      threadId,
      reqId,
      ...(clickedAt === undefined
        ? {}
        : { clickLead: clickLeadAt({ clickedAt, requestedAt, sentAt }) }),
      prompt,
      ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
    });
    return promise;
  }

  async retryThread(threadId: string): Promise<ThreadInfo> {
    this.connectNow();
    await this.waitForOpen(CHANNEL_WAIT_MS);
    this.reqCounter += 1;
    const reqId = `retry-${this.reqCounter}`;
    const promise = new Promise<ThreadInfo>((resolve, reject) => {
      this.pending.open('retry', { reqId, threadId, timeoutMs: RETRY_TIMEOUT_MS }, (ending) =>
        settle(resolve, reject, ending, (info) => info, {
          refused: (refusal) =>
            new ThreadRetryError(
              refusal.code,
              refusal.message,
              refusal.reason,
              refusal.installReason,
            ),
          malformed: unreadableAnswer,
          timeout: () => new ThreadRetryError('timeout', 'retry timed out'),
        }),
      );
    });
    this.send({ op: 'retry', threadId, reqId });
    return promise;
  }

  async terminalAuthLaunch(threadId: string, methodId: string): Promise<ThreadAuthTerminalLaunch> {
    this.connectNow();
    await this.waitForOpen(CHANNEL_WAIT_MS);
    this.reqCounter += 1;
    const reqId = `terminal-auth-${this.reqCounter}`;
    const promise = new Promise<ThreadAuthTerminalLaunch>((resolve, reject) => {
      this.pending.open(
        'terminal-auth',
        { reqId, threadId, timeoutMs: RETRY_TIMEOUT_MS },
        (ending) =>
          settle(resolve, reject, ending, (launch) => launch, {
            refused: (refusal) => new Error(refusal.message),
            malformed: unreadableAnswer,
            timeout: () => new Error('the sign-in terminal request timed out'),
          }),
      );
    });
    this.send({ op: 'terminal_auth_launch', threadId, reqId, methodId });
    return promise;
  }

  async authenticateThread(threadId: string, methodId: string): Promise<ThreadInfo> {
    this.connectNow();
    await this.waitForOpen(CHANNEL_WAIT_MS);
    this.reqCounter += 1;
    const reqId = `authenticate-${this.reqCounter}`;
    const promise = new Promise<ThreadInfo>((resolve, reject) => {
      this.pending.open(
        'authenticate',
        { reqId, threadId, timeoutMs: AUTHENTICATE_TIMEOUT_MS },
        (ending) =>
          settle(resolve, reject, ending, (info) => info, {
            refused: (refusal) =>
              new ThreadAuthenticateError(
                refusal.code,
                refusal.message,
                refusal.reason,
                refusal.installReason,
              ),
            malformed: unreadableAnswer,
            timeout: () => new ThreadAuthenticateError('timeout', 'sign-in timed out'),
          }),
      );
    });
    this.send({ op: 'authenticate', threadId, reqId, methodId });
    return promise;
  }

  private connectNow(): void {
    if (this.url === null || this.ws !== null) return;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connect(true);
  }

  private waitForOpen(timeoutMs: number, stop?: AbortSignal): Promise<void> {
    return this.waitUntil(
      () => this.ws !== null && this.ws.readyState === WebSocket.OPEN,
      timeoutMs,
      stop,
    );
  }

  private waitUntil(reached: () => boolean, timeoutMs: number, stop?: AbortSignal): Promise<void> {
    if (reached()) return Promise.resolve();
    if (stop?.aborted === true) return Promise.reject(new ThreadChannelUnavailableError());
    return new Promise((resolve, reject) => {
      const giveUp = () => settle(false);
      const settle = (ok: boolean) => {
        clearTimeout(timer);
        unsubscribe();
        stop?.removeEventListener('abort', giveUp);
        if (ok) resolve();
        else reject(new ThreadChannelUnavailableError());
      };
      const unsubscribe = this.subscribe(() => {
        if (reached()) settle(true);
      });
      const timer = setTimeout(giveUp, timeoutMs);
      stop?.addEventListener('abort', giveUp, { once: true });
    });
  }

  private connect(hurried = false): void {
    if (this.url === null) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.channelEvent({ kind: 'socket-failed' });
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.channelEvent({ kind: 'socket-created', hurried });
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.channelEvent({ kind: 'socket-opened' });
      this.send({ op: 'list' });
      for (const [threadId, state] of this.threads) {
        if (state.info.archived === true && !this.openedArchived.has(threadId)) continue;
        this.send({ op: 'subscribe', threadId, sinceSeq: state.lastSeq + 1 });
      }
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      if (typeof event.data !== 'string') return;
      this.receiveServerFrame(event.data);
    };
    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.forgetSubscriptionsOfSocket();
      if (event?.code === 1009)
        this.pending.refuseAll(
          {
            code: 'bad-frame',
            message: t`Message too large. Your draft was kept. Remove some content or attachments and try again.`,
            reason: null,
            installReason: null,
            uncorrelated: true,
          },
          DRAFT_REQUESTS,
        );
      this.pending.closeAll('channel-dropped');
      this.channelEvent({ kind: 'socket-closed' });
      this.scheduleReconnect();
    };
    ws.onerror = () => {};
  }

  private teardownSocket(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.pending.closeAll('channel-stopped');
    const ws = this.ws;
    this.ws = null;
    this.forgetSubscriptionsOfSocket();
    if (ws !== null) {
      try {
        ws.close();
      } catch {}
    }
    this.channelEvent({ kind: 'stopped' });
  }

  private scheduleReconnect(): void {
    const channel = this.channel.snapshot();
    if (this.url === null || this.reconnectTimer !== null) return;
    if (channel.kind !== 'waiting-to-reconnect') return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, channel.delayMs);
  }

  private send(frame: ThreadClientFrame): boolean {
    const reqId = 'reqId' in frame ? frame.reqId : undefined;
    const carriesDraft =
      frame.op === 'create' ||
      frame.op === 'prompt' ||
      frame.op === 'steer' ||
      frame.op === 'resume';
    let outgoing = frame;
    if (carriesDraft && frame.attachments !== undefined) {
      const brainFiles = this.attachmentCapabilities()?.projectFiles === true;
      const parts = brainFiles
        ? frame.attachments
        : frame.attachments.flatMap((part): AttachmentPart[] =>
            part.kind !== 'project-file'
              ? [part]
              : part.open === true
                ? []
                : [{ kind: 'file', path: part.path, name: part.name }],
          );
      if (this.attachmentCapabilities()?.pathOnly !== true) {
        const attachments = parts.filter((part) => part.kind !== 'path');
        const marker = attachmentPathLines(parts);
        if (frame.op === 'prompt' || frame.op === 'steer') {
          outgoing = {
            ...frame,
            content: [frame.content, marker].filter(Boolean).join('\n\n'),
            attachments,
          };
        } else {
          outgoing = {
            ...frame,
            prompt: [frame.prompt, marker].filter(Boolean).join('\n\n'),
            attachments,
          };
        }
      } else if (!brainFiles) {
        outgoing = { ...frame, attachments: parts };
      }
    }
    const raw = JSON.stringify(outgoing);
    const advertisedMaximum = this.attachmentCapabilities()?.maxFrameBytes;
    const maximum =
      advertisedMaximum !== undefined &&
      Number.isSafeInteger(advertisedMaximum) &&
      advertisedMaximum > 4096
        ? advertisedMaximum
        : 1024 * 1024;
    const refuse = (message: string, tooLarge = false): false => {
      if (reqId === undefined) return false;
      const refusal: RequestRefusal = {
        code: 'bad-frame',
        message,
        reason: null,
        installReason: null,
        uncorrelated: true,
        ...(tooLarge ? { tooLarge: true } : {}),
      };
      if (this.pending.refuse(reqId, refusal) === null) {
        this.handleFrame({
          op: 'error',
          code: 'bad-frame',
          message,
          reqId,
          ...('threadId' in frame ? { threadId: frame.threadId } : {}),
        });
      }
      return false;
    };
    if (carriesDraft && new TextEncoder().encode(raw).byteLength > maximum - 4096) {
      return refuse(
        t`Message too large. Your draft was kept. Remove some content or attachments and try again.`,
        true,
      );
    }
    const ws = this.ws;
    if (ws === null || ws.readyState !== WebSocket.OPEN) {
      return carriesDraft
        ? refuse(t`Message not sent. Your draft was kept. Reconnect and try again.`)
        : false;
    }
    try {
      if (carriesDraft) this.latestSendId = reqId;
      ws.send(raw);
      if (frame.op === 'subscribe') this.subscribedOnSocket.add(frame.threadId);
      else if (frame.op === 'unsubscribe' || frame.op === 'close') {
        this.subscribedOnSocket.delete(frame.threadId);
        this.archivedReplayOnSocket.delete(frame.threadId);
      }
      return true;
    } catch {
      return carriesDraft
        ? refuse(t`Message not sent. Your draft was kept. Reconnect and try again.`)
        : false;
    }
  }

  receiveServerFrame(data: string): void {
    let frame: ThreadServerFrame;
    try {
      frame = JSON.parse(data) as ThreadServerFrame;
    } catch {
      return;
    }
    const wasUnfinished = this.background && this.hasUnfinishedWork();
    this.handleFrame(frame);
    if (
      this.background &&
      (wasUnfinished || frame.op === 'info' || frame.op === 'threads') &&
      !this.hasUnfinishedWork()
    ) {
      if (frame.op === 'threads') this.setUrl(null);
      else this.send({ op: 'list' });
    }
  }

  private handleFrame(frame: ThreadServerFrame, request: 'named' | 'guessed' = 'named'): void {
    switch (frame.op) {
      case 'message_accepted': {
        this.pending.answer('message', frame.reqId, null);
        return;
      }
      case 'created': {
        const invalidField = invalidCreatedThreadInfoField(frame.info);
        if (invalidField !== null) {
          console.warn('[agent-threads] invalid created thread info', {
            field: invalidField,
            threadId: createdThreadIdOf(frame.info),
            reqId: frame.reqId,
          });
          this.pending.reject('create', frame.reqId, invalidField);
          return;
        }
        this.pending.answer('create', frame.reqId, frame.info);
        if (frame.earlyStart === 'claimed' || frame.earlyStart === 'missed')
          chatOpenTimings.noteEarlyStart(frame.info.threadId, frame.earlyStart);
        this.upsertInfo(frame.info);
        return;
      }
      case 'threads': {
        this.channelEvent({
          kind: 'roster-received',
          capabilities: frame.attachmentCapabilities ?? null,
        });
        if (this.initialRosterIds === null) {
          this.initialRosterIds = new Set(
            frame.threads.filter((info) => info.archived !== true).map((info) => info.threadId),
          );
        }
        const seen = new Set<string>();
        const rosterUpdates: ThreadInfoUpdate[] = [];
        for (const info of frame.threads) {
          seen.add(info.threadId);
          const known = this.threads.has(info.threadId);
          this.upsertInfo(info, rosterUpdates);
          if (
            this.returning &&
            known &&
            (info.archived !== true || this.archivedReplayOnSocket.has(info.threadId))
          ) {
            const state = this.threads.get(info.threadId);
            if (state !== undefined) {
              this.threads.set(info.threadId, { ...state, replayThroughSeq: info.lastSeq });
            }
          }
          if (info.attachmentDraftId !== undefined) {
            const draftId = info.attachmentDraftId;
            const scope = this.url;
            this.associationTail = this.associationTail.then(async () => {
              if (scope === this.url) await this.associateAttachments(info, draftId, true);
            });
          }
          if (!known && info.archived !== true) {
            this.send({ op: 'subscribe', threadId: info.threadId, sinceSeq: 0 });
          }
        }
        rememberAnnouncedCommands(this.commandsScope, rosterUpdates);
        for (const threadId of Array.from(this.threads.keys())) {
          if (!seen.has(threadId)) {
            dropFirstMessage(threadId);
            this.threads.delete(threadId);
            this.modelBuilders.delete(threadId);
            this.signalTrackers.delete(threadId);
            this.openedArchived.delete(threadId);
            this.lastViewedByThread.delete(threadId);
          }
        }
        for (const [draftId, info] of this.pendingAssociations) {
          if (!seen.has(info.threadId)) this.pendingAssociations.delete(draftId);
        }
        for (const threadId of this.pendingAttachmentDeletes) {
          if (this.background || seen.has(threadId)) continue;
          this.pendingAttachmentDeletes.delete(threadId);
          if (typeof window !== 'undefined' && window.okDesktop?.chatAttachments !== undefined) {
            void window.okDesktop.chatAttachments
              .dispatch({ kind: 'delete-thread', threadId })
              .then((result) => {
                if (!result.ok) console.warn('[chat-attachments] cleanup refused', result.reason);
              })
              .catch(() => console.warn('[chat-attachments] cleanup unavailable'));
          }
        }
        this.returning = false;
        this.rosterCount += 1;
        this.bump();
        return;
      }
      case 'resumed': {
        this.pending.answer('resume', frame.reqId, frame.info);
        this.upsertInfo(frame.info);
        return;
      }
      case 'retried': {
        this.pending.answer('retry', frame.reqId, frame.info);
        this.upsertInfo(frame.info);
        return;
      }
      case 'terminal_auth_launch_ready': {
        this.pending.answer('terminal-auth', frame.reqId, frame.launch);
        return;
      }
      case 'authenticated': {
        this.pending.answer('authenticate', frame.reqId, frame.info);
        this.upsertInfo(frame.info);
        return;
      }
      case 'subscribed': {
        this.upsertInfo(frame.info);
        if (frame.info.archived === true) this.archivedReplayOnSocket.add(frame.threadId);
        const state = this.threads.get(frame.threadId);
        if (state !== undefined) {
          this.threads.set(frame.threadId, { ...state, replayThroughSeq: frame.info.lastSeq });
          this.bump();
        }
        return;
      }
      case 'queue_edited': {
        this.pending.answer('queue-edit', frame.reqId, null);
        return;
      }
      case 'configured': {
        this.pending.answer('configure', frame.reqId, frame.applied);
        return;
      }
      case 'info': {
        this.upsertInfo(frame.info);
        return;
      }
      case 'event': {
        this.appendEvents(frame.threadId, frame.seq, [frame.event]);
        return;
      }
      case 'events': {
        this.appendEvents(frame.threadId, frame.fromSeq, frame.events);
        return;
      }
      case 'error': {
        if (
          frame.code === 'bad-frame' &&
          frame.reqId === undefined &&
          this.latestSendId !== undefined
        ) {
          this.handleFrame({ ...frame, reqId: this.latestSendId }, 'guessed');
          this.bump();
          return;
        }
        if (frame.reqId !== undefined) {
          const refusal: RequestRefusal = {
            code: frame.code,
            message: frame.message,
            reason: refusalReason(frame),
            installReason: installFailureReason(frame),
            ...(request === 'guessed' ? { uncorrelated: true } : {}),
          };
          if (this.pending.refuse(frame.reqId, refusal) !== null) return;
          if (
            !this.background &&
            (frame.reqId.startsWith('prompt-') || frame.reqId.startsWith('steer-'))
          ) {
            toast.show({ title: t`Message not sent: ${frame.message}`, tone: 'error' });
            return;
          }
        }
        console.warn('[agent-threads] server error frame:', frame.code);
        if (
          frame.reqId === undefined &&
          frame.threadId !== undefined &&
          this.openedArchived.has(frame.threadId)
        ) {
          const state = this.threads.get(frame.threadId);
          if (state !== undefined && state.lastSeq < state.replayThroughSeq) {
            this.closeThread(frame.threadId);
            if (!this.background)
              toast.show({
                title: t`Chat history could not be loaded. Try opening the chat again from Chat history.`,
                tone: 'error',
              });
            return;
          }
        }
        return;
      }
      default:
        return;
    }
  }

  private appendEvents(threadId: string, fromSeq: number, events: readonly ThreadEvent[]): void {
    const state = this.threads.get(threadId);
    if (state === undefined || events.length === 0) return;
    if (state.info.archived === true && state.replayThroughSeq === Number.POSITIVE_INFINITY) {
      return;
    }
    const skip = Math.max(state.lastSeq + 1 - fromSeq, 0);
    if (skip >= events.length) return;
    const fresh = skip === 0 ? events : events.slice(skip);
    const missing = Math.max(fromSeq - (state.lastSeq + 1), 0);
    if (missing > 0) {
      console.warn('[agent-threads] replay opened above the transcript tail', {
        threadId,
        fromSeq,
        have: state.lastSeq,
      });
    }
    let info = state.info;
    for (const event of fresh) {
      info = applyEventToInfo(info, event);
    }
    chatOpenTimings.observe(info);
    this.threads.set(threadId, {
      info,
      events: [
        ...state.events,
        ...(missing > 0 ? (Array(missing).fill(SEQ_GAP_EVENT) as ThreadEvent[]) : []),
        ...fresh,
      ],
      lastSeq: fromSeq + events.length - 1,
      replayThroughSeq: state.replayThroughSeq,
    });
    this.bump();
  }

  private upsertInfo(info: ThreadInfo, batchedCommands?: ThreadInfoUpdate[]): void {
    chatOpenTimings.observe(info);
    const existing = this.threads.get(info.threadId);
    if (info.archived !== true) {
      rememberAgentOffer(info);
      rememberChatValues(info);
      const update = { previous: existing?.info, info };
      if (batchedCommands === undefined) rememberAnnouncedCommands(this.commandsScope, [update]);
      else batchedCommands.push(update);
    }
    if (existing === undefined) {
      this.threads.set(info.threadId, {
        info,
        events: [],
        lastSeq: -1,
        replayThroughSeq: Number.POSITIVE_INFINITY,
      });
      if (!this.lastViewedByThread.has(info.threadId)) {
        this.lastViewedByThread.set(info.threadId, info.lastActivityAt);
      }
    } else if (
      info.archived === true &&
      existing.info.archived !== true &&
      !this.pending.isOutstanding('resume', info.threadId)
    ) {
      this.openedArchived.delete(info.threadId);
      this.modelBuilders.delete(info.threadId);
      this.archivedReplayOnSocket.delete(info.threadId);
      this.threads.set(info.threadId, {
        info,
        events: [],
        lastSeq: -1,
        replayThroughSeq: Number.POSITIVE_INFINITY,
      });
    } else {
      this.threads.set(info.threadId, { ...existing, info });
    }
    this.bump();
  }

  private bump(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}

function applyEventToInfo(info: ThreadInfo, event: ThreadEvent): ThreadInfo {
  switch (event.kind) {
    case 'status':
      return { ...info, status: event.status, lastActivityAt: event.ts };
    case 'title_changed':
      return { ...info, title: event.title };
    default:
      return { ...info, lastActivityAt: event.ts };
  }
}

interface BrainThreadClient {
  readonly client: AgentThreadClient;
  readonly account: CloudAccountRef | undefined;
}

// precedent #project-scope-as-one-unit app-wide: each brain keeps its own agent connection and unread positions for this document.
const clients = new Map<ThreadClientKey, BrainThreadClient>();
// precedent #project-scope-as-one-unit app-wide: the last bound client stays connected through pages without an agent binder.
let lastBound: AgentThreadClient | undefined;

type ThreadClientKey = AgentChatHost | null;

function servesTheShownPlace(client: AgentThreadClient): boolean {
  const shown = getShownBrain();
  const view = appliedWindowView();
  const shownKey = threadClientKey(shown, view);
  const settingsOfHome = shown === null ? settingsHomeKey(view) : undefined;
  for (const [key, registered] of clients) {
    if (registered.client === client) return key === shownKey || key === settingsOfHome;
  }
  return true;
}

function settingsHomeKey(view: WindowView | null): AgentChatHost | undefined {
  return view?.kind === 'other' && view.settings === true && view.place !== null
    ? homeKey(view.place)
    : undefined;
}

function repeatWithNoAnswerKind(
  unanswered: unknown,
): 'too-large' | 'dropped' | 'stopped' | 'unanswered' {
  if (unanswered instanceof ThreadCreateError && unanswered.tooLarge) return 'too-large';
  if (unanswered instanceof ThreadChannelUnavailableError)
    return unanswered.code === 'channel-dropped' ? 'dropped' : 'stopped';
  return 'unanswered';
}

function threadClientKey(shown: ShownBrain | null, view: WindowView | null): ThreadClientKey {
  switch (shown?.kind) {
    case 'cloud':
    case 'local':
      return brainKey(identityOf(shown.brain));
    default: {
      const home = shownHome(shown, view);
      return home === undefined ? null : homeKey(home);
    }
  }
}

function threadClientAccount(
  shown: ShownBrain | null,
  view: WindowView | null,
): CloudAccountRef | undefined {
  if (shown?.kind === 'cloud') return shown.brain.account;
  const home = shownHome(shown, view);
  return home?.host === 'cloud' ? home.account : undefined;
}

function releaseEndedAccountClients(): void {
  if (!hasAccountSessionEnded()) return;
  const ended = accountWhoseSessionEnds();
  if (ended === undefined) return;
  const shown = clients.get(threadClientKey(getShownBrain(), appliedWindowView()))?.client;
  for (const { client, account } of clients.values()) {
    if (client === lastBound || client === shown || account === undefined) continue;
    if (accountKey(account) === accountKey(ended)) client.setUrl(null);
  }
}

subscribeAccountSession(releaseEndedAccountClients);

export function getAgentThreadClient(
  shown = getShownBrain(),
  view = appliedWindowView(),
): AgentThreadClient {
  const key = threadClientKey(shown, view);
  const existing = clients.get(key);
  if (existing !== undefined) return existing.client;
  const client = new AgentThreadClient(agentCommandsScope(shown, view));
  clients.set(key, { client, account: threadClientAccount(shown, view) });
  return client;
}

export function useAppliedWindowView(): WindowView | null {
  return useSyncExternalStore(subscribeAppliedWindowView, appliedWindowView, appliedWindowView);
}

export function bindAgentThreadAddress(client: AgentThreadClient, url: string | null): void {
  if (client !== lastBound) {
    const previous = lastBound;
    lastBound = client;
    previous?.keepWhileUnfinished();
    releaseEndedAccountClients();
  }
  client.showAt(url);
}

export function useAgentChatHost(): AgentChatHost | null {
  return threadClientKey(useShownBrain(), useAppliedWindowView());
}

export function useAgentThreadClient(): AgentThreadClient {
  return getAgentThreadClient(useShownBrain(), useAppliedWindowView());
}

export function useAgentThreads(): ThreadInfo[] {
  const client = useAgentThreadClient();
  return useSyncExternalStore(client.subscribe, client.getThreads, client.getThreads);
}

export function useOpenAgentThreadTabs(): ThreadInfo[] {
  const client = useAgentThreadClient();
  return useSyncExternalStore(client.subscribe, client.getOpenTabs, client.getOpenTabs);
}

export function useInitialRosterThreadIds(): ReadonlySet<string> | null {
  const client = useAgentThreadClient();
  return useSyncExternalStore(
    client.subscribe,
    client.getInitialRosterThreadIds,
    client.getInitialRosterThreadIds,
  );
}

export function useAgentThreadListStatus(): ThreadListStatus {
  const client = useAgentThreadClient();
  return useSyncExternalStore(client.subscribe, client.getListStatus, client.getListStatus);
}

export function useAgentThread(threadId: string): ThreadState | null {
  const client = useAgentThreadClient();
  const getSnapshot = () => client.getThread(threadId);
  return useSyncExternalStore(client.subscribe, getSnapshot, getSnapshot);
}

export function useAgentThreadModel(threadId: string): ThreadRenderModel | null {
  const client = useAgentThreadClient();
  const getSnapshot = () => client.getThreadModel(threadId);
  return useSyncExternalStore(client.subscribe, getSnapshot, getSnapshot);
}

export function useAgentThreadUnread(threadId: string): boolean {
  const client = useAgentThreadClient();
  const getSnapshot = () => client.getThreadUnread(threadId);
  return useSyncExternalStore(client.subscribe, getSnapshot, getSnapshot);
}

export function useAgentThreadStoppedWaiting(threadId: string): boolean {
  const client = useAgentThreadClient();
  const getSnapshot = () => client.getThreadStoppedWaiting(threadId);
  return useSyncExternalStore(client.subscribe, getSnapshot, getSnapshot);
}

export function useAgentThreadConnection(): ThreadConnectionStatus {
  const client = useAgentThreadClient();
  return useSyncExternalStore(
    client.subscribe,
    client.getConnectionStatus,
    client.getConnectionStatus,
  );
}

export function useAgentThreadScope(): string | null {
  const client = useAgentThreadClient();
  return useSyncExternalStore(client.subscribe, client.getThreadScope, client.getThreadScope);
}

export function useAgentThreadDeliversOpenFile(): boolean {
  const client = useAgentThreadClient();
  return useSyncExternalStore(
    client.subscribe,
    client.getDeliversOpenFile,
    client.getDeliversOpenFile,
  );
}

export function threadUrlFromCollabUrl(
  collabUrl: string | null,
  server?: LocalPageServer,
): string | null {
  if (collabUrl === null) return null;
  try {
    const url = new URL(collabUrl);
    url.pathname = `${url.pathname.replace(/\/$/, '')}/thread`;
    url.search = '';
    nameLocalBrainSocket(url, server);
    return url.toString();
  } catch {
    return null;
  }
}
