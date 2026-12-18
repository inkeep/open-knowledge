import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  InitializeRequest,
  InitializeResponse,
  McpServerStdio,
} from '@agentclientprotocol/sdk';
import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { tracedRm } from '../fs-traced.ts';
import type { PinoLogger } from '../logger.ts';
import {
  type AgentSession,
  type HandshakeDeadline,
  HandshakeTimeoutError,
  HandshakeWindowSpentError,
  settleWithin,
} from './agent-session.ts';
import { ACQUISITION_DETAIL_MAX_CHARS, redactDiagnostic } from './diagnostics.ts';
import type { AgentInstallStore } from './install-store.ts';
import {
  AgentLaunchError,
  directNpxLaunch,
  hasExited,
  isAgentInstallFailure,
  type NpxCacheEntry,
  npxInstallRefused,
  packageAcquisitionFailure,
  type RegistryLaunchOptions,
  type ResolvedLaunch,
  recoverWindowsClaudeLaunch,
  refusedNpxPackage,
  reuseWindowsClaudeLaunch,
  staleNpxCacheEntry,
} from './launch.ts';
import type {
  AgentRef,
  ManagedRuntimeNeed,
  PreparationTicket,
  PreparedLaunch,
} from './launch-preparation.ts';
import type { ManagedRuntime, ManagedRuntimeKind } from './managed-runtime.ts';
import type { AgentCapabilities } from './new-chat-settings/index.ts';
import type { AgentStartRoute, OpenTimeline } from './open-timeline.ts';
import { steerModeOf, steerRouteFor } from './steer-route.ts';
import { type TerminalAuthBase, terminalAuthBaseFor } from './terminal-auth.ts';
import type { AcpTerminalSet } from './terminals.ts';
import type { AgentBrainCli, HarnessManagedMcpEntryHit } from './thread-manager.ts';
import { ThreadOpError } from './thread-op-error.ts';

const PRE_LAUNCH_WINDOW_SPENT_MESSAGE = 'this attempt ran out of time before the agent started';
const NPX_CACHE_CLEAR_COOLDOWN_MS = 5 * 60 * 1000;

export type AcquisitionPolicy = 'reuse' | 'retry-remembered-install-failure' | 'reacquire';

export interface StagedBrainSkill {
  skillPath: string;
  inlineText: string | null;
}

export interface BrainAccess {
  readonly cloudMcp: McpServerStdio | null;
  readonly agentCli: AgentBrainCli | undefined;
  readonly sandboxEnv: Readonly<Record<string, string>>;
}

export interface HostPreparation {
  readonly projectSkill: Promise<StagedBrainSkill | null>;
  forSpawn(): Promise<
    readonly [
      loginShellPath: string | null,
      access: BrainAccess | null,
      contextWindow: number | null,
    ]
  >;
}

export interface SessionInputs {
  readonly harnessMcp: Promise<HarnessManagedMcpEntryHit | null> | null;
  readonly meta: Promise<{ _meta?: Record<string, unknown> }>;
}

export interface StartedAgent {
  readonly agent: AgentSession;
  readonly init: InitializeResponse;
  readonly launch: ResolvedLaunch;
  readonly session: SessionInputs;
}

export interface StartTicket {
  readonly openTimeline: OpenTimeline;
  readonly prepared: PreparedLaunch;
  replyBy: number | null;
}

export interface StartingChat<Ticket extends StartTicket> {
  readonly info: ThreadInfo;
  readonly unclaimed: boolean;
  readonly agentRef: AgentRef;
  readonly cwd: string;
  readonly closed: boolean;
  readonly launchTicket: Ticket | null;
  terminalAuthBase: TerminalAuthBase | null;
  projectSkill: StagedBrainSkill | null;
}

export interface AgentStartRequest {
  readonly consentBudgetMs: number;
  readonly acquisition: AcquisitionPolicy;
  readonly repairedLaunch?: ResolvedLaunch;
  readonly initializeDeadline: HandshakeDeadline | null;
  readonly recheckInterpreter: boolean;
}

export interface BoundLaunch {
  readonly launch: ResolvedLaunch;
  readonly terminals: AcpTerminalSet;
}

export interface AgentStartChats<Chat, Ticket> {
  prepareHost(chat: Chat, ticket: Ticket): HostPreparation;
  bindLaunch(
    chat: Chat,
    launch: ResolvedLaunch,
    access: BrainAccess,
    loginShellPath: string | null,
  ): BoundLaunch;
  sessionInputs(chat: Chat, ticket: Ticket): SessionInputs;
  spawn(
    chat: Chat,
    launch: ResolvedLaunch,
    terminals: AcpTerminalSet,
    muted: () => boolean,
  ): AgentSession;
  transition(chat: Chat, trigger: 'acquire' | 'launch'): void;
  emitInfo(chat: Chat): void;
  requestBinaryConsent(
    chat: Chat,
    version: string,
    archive: string,
    budgetMs: number,
  ): Promise<'granted' | 'declined' | 'timeout' | 'closed'>;
  provideRuntime(
    chat: Chat,
    ticket: Ticket,
    runtimeKind: ManagedRuntimeKind,
    reason: ManagedRuntimeNeed,
    budgetMs: number,
  ): Promise<ManagedRuntime | null>;
  discardFailedLaunch(chat: Chat): Promise<void>;
  abandonTimedOutLaunch(chat: Chat, ticket: Ticket): void;
}

export interface AgentStartOptions<Chat, Ticket> {
  readonly installs: AgentInstallStore;
  readonly log: PinoLogger;
  readonly capabilities: (agentId: string) => AgentCapabilities;
  readonly initializeRequest: InitializeRequest;
  readonly chats: AgentStartChats<Chat, Ticket>;
}

type NpxLaunchRecovery = 'available' | 'spent';

interface Attempt {
  readonly acquisition: AcquisitionPolicy;
  readonly npxLaunchRecovery: NpxLaunchRecovery;
  readonly npxStart: AgentStartRoute;
  readonly repairedLaunch?: ResolvedLaunch;
}

const REACQUIRED_START: Attempt = {
  acquisition: 'reacquire',
  npxLaunchRecovery: 'spent',
  npxStart: 'installed-command',
};

type AttemptOutcome = StartedAgent | { readonly relaunch: Attempt } | null;

class StaleLaunch {}

export class AgentStart<Chat extends StartingChat<Ticket>, Ticket extends StartTicket> {
  private readonly opts: AgentStartOptions<Chat, Ticket>;
  private readonly chats: AgentStartChats<Chat, Ticket>;
  private readonly failedDirectStarts = new Set<string>();
  private readonly npxCacheClears = new Map<string, number>();

  constructor(opts: AgentStartOptions<Chat, Ticket>) {
    this.opts = opts;
    this.chats = opts.chats;
  }

  async start(
    chat: Chat,
    ticket: Ticket,
    request: AgentStartRequest,
  ): Promise<StartedAgent | null> {
    let attempt: Attempt = {
      acquisition: request.acquisition,
      npxLaunchRecovery: request.repairedLaunch === undefined ? 'available' : 'spent',
      npxStart: 'installed-command',
      repairedLaunch: request.repairedLaunch,
    };
    const recheckedInterpreters = request.recheckInterpreter ? new Set<string>() : undefined;
    const host = this.chats.prepareHost(chat, ticket);
    try {
      for (;;) {
        const outcome = await this.attempt(
          chat,
          ticket,
          host,
          request,
          attempt,
          recheckedInterpreters,
        );
        if (outcome === null || !('relaunch' in outcome)) return outcome;
        attempt = outcome.relaunch;
      }
    } catch (err) {
      if (err instanceof StaleLaunch) return null;
      throw err;
    }
  }

  async recoverWindowsClaude(
    chat: Chat,
    ticket: Ticket,
    launch: ResolvedLaunch,
    err: unknown,
  ): Promise<ResolvedLaunch | 'omitted' | null> {
    const recover = () =>
      recoverWindowsClaudeLaunch(launch, err, chat.info.threadId, this.opts.log, {
        stillWanted: () => isCurrent(chat, ticket) && !chat.closed,
        onAcquiring: () => this.chats.transition(chat, 'acquire'),
        onInstallWaited: (elapsedMs) => ticket.openTimeline.ended('packageInstall', elapsedMs),
      });
    return recover().catch(async (failure: unknown) => {
      if (
        isAgentInstallFailure(failure) &&
        failure.npxCacheEntry !== undefined &&
        (await this.clearStaleNpxCacheEntry(chat, ticket, failure.npxCacheEntry))
      )
        return recover();
      throw failure;
    });
  }

  private ensureCurrent(chat: Chat, ticket: Ticket): void {
    if (!isCurrent(chat, ticket)) throw new StaleLaunch();
  }

  private ensureOpen(chat: Chat, ticket: Ticket): void {
    if (!isCurrent(chat, ticket) || chat.closed) throw new StaleLaunch();
  }

  private async attempt(
    chat: Chat,
    ticket: Ticket,
    host: HostPreparation,
    { consentBudgetMs, initializeDeadline }: AgentStartRequest,
    { acquisition, npxLaunchRecovery, npxStart, repairedLaunch }: Attempt,
    recheckedInterpreters: Set<string> | undefined,
  ): Promise<AttemptOutcome> {
    const { chats } = this;
    await ensureFolder(chat.cwd);
    const { custom } = await ticket.prepared.agent();
    const startedUnclaimed = chat.unclaimed;
    let launch: ResolvedLaunch | null;
    if (repairedLaunch !== undefined) {
      launch = repairedLaunch;
    } else if (custom !== null) {
      launch = await this.withinPreLaunchWindow(chat, ticket, () =>
        ticket.prepared.launch(
          this.preparation(chat, ticket, consentBudgetMs, recheckedInterpreters),
        ),
      );
    } else {
      const manifest = await ticket.prepared.registryEntry();
      if (chat.info.agent.version !== manifest.version) {
        chat.info.agent = { ...chat.info.agent, version: manifest.version };
        chats.emitInfo(chat);
      }
      try {
        launch = await this.withinPreLaunchWindow(chat, ticket, () =>
          ticket.prepared.launch(
            this.preparation(chat, ticket, consentBudgetMs, recheckedInterpreters, {
              reacquire: acquisition === 'reacquire',
              retryRememberedInstallFailure: acquisition !== 'reuse',
              resume: acquisition === 'retry-remembered-install-failure',
              install: true,
              confirmUnverifiedBinary: async (target) => {
                if (!isCurrent(chat, ticket)) return false;
                const decision = await ticket.openTimeline.time('consent', () =>
                  chats.requestBinaryConsent(
                    chat,
                    manifest.version,
                    target.archive,
                    preLaunchBudgetMs(ticket, consentBudgetMs),
                  ),
                );
                return decision === 'granted' && isCurrent(chat, ticket);
              },
              onAcquiring: () => {
                if (isCurrent(chat, ticket)) chats.transition(chat, 'acquire');
              },
              onResolved: ({ acquired, outcome, source, elapsedMs, waitedMs }) => {
                ticket.openTimeline.ended('packageProbe', waitedMs);
                this.opts.log.info(
                  {
                    threadId: chat.info.threadId,
                    agentId: chat.info.agent.id,
                    package: acquired,
                    outcome,
                    source,
                    elapsedMs,
                  },
                  '[acp-threads] agent package acquired',
                );
              },
              onInstallWaited: (elapsedMs) =>
                ticket.openTimeline.ended('packageInstall', elapsedMs),
              onNpmCacheLookup: (elapsedMs) => ticket.openTimeline.ended('npmCache', elapsedMs),
              onLaunchingInstalledVersion: (version) => {
                if (!isCurrent(chat, ticket)) return;
                chat.info.agent = { ...chat.info.agent, version };
                chats.emitInfo(chat);
              },
            }),
            manifest,
          ),
        );
      } catch (err) {
        if (
          err instanceof AgentLaunchError &&
          err.npxCacheEntry !== undefined &&
          npxLaunchRecovery === 'available' &&
          (await this.clearStaleNpxCacheEntry(chat, ticket, err.npxCacheEntry))
        ) {
          return { relaunch: REACQUIRED_START };
        }
        throw err;
      }
    }
    const claimedDuringStart = startedUnclaimed && !chat.unclaimed;
    if (launch === null && claimedDuringStart && isCurrent(chat, ticket)) {
      return { relaunch: { acquisition, npxLaunchRecovery, npxStart, repairedLaunch } };
    }
    if (launch === null) return null;
    this.ensureCurrent(chat, ticket);
    if (
      acquisition === 'reacquire' &&
      npxStart === 'installed-command' &&
      launch.kind === 'npx' &&
      launch.directStart !== undefined
    ) {
      this.failedDirectStarts.delete(launch.directStart.bin);
    }

    const startIncludesInstall =
      launch.kind === 'uvx' || (launch.kind === 'npx' && launch.installsOnStart === true);

    const [loginShellPath, brainAccess, contextWindow] = await this.withinPreLaunchWindow(
      chat,
      ticket,
      () => host.forSpawn(),
    );
    if (brainAccess === null) return null;
    this.ensureOpen(chat, ticket);

    if (repairedLaunch === undefined) {
      chat.terminalAuthBase = terminalAuthBaseFor(launch);
      if (launch.kind === 'npx' && launch.incompleteClaude !== undefined)
        chat.terminalAuthBase.incompleteClaudeRuntime = true;
    }
    const bound = chats.bindLaunch(chat, launch, brainAccess, loginShellPath);
    const { terminals } = bound;
    launch = bound.launch;
    const capabilities = this.opts.capabilities(chat.agentRef.id);
    if (contextWindow !== null) chat.info.contextWindow = contextWindow;
    if (chat.info.contextWindow !== undefined && capabilities.contextWindowLaunchEnv !== undefined)
      launch = {
        ...launch,
        env: capabilities.contextWindowLaunchEnv(launch.env, chat.info.contextWindow),
      };

    if (repairedLaunch === undefined && launch.kind === 'npx' && launch.incompleteClaude) {
      const npxLaunch = launch;
      launch = await this.withinPreLaunchWindow(chat, ticket, () =>
        reuseWindowsClaudeLaunch(npxLaunch, chat.info.threadId, this.opts.log),
      );
    }
    this.ensureOpen(chat, ticket);
    if (ticket.replyBy !== null && ticket.replyBy - performance.now() <= 0) {
      chats.abandonTimedOutLaunch(chat, ticket);
      throw new ThreadOpError('spawn-failed', PRE_LAUNCH_WINDOW_SPENT_MESSAGE);
    }
    chats.transition(chat, 'launch');
    const session = chats.sessionInputs(chat, ticket);
    const endAgentStart = ticket.openTimeline.begin('agentStart');
    const directLaunch =
      launch.kind === 'npx' &&
      npxStart === 'installed-command' &&
      launch.directStart !== undefined &&
      !this.failedDirectStarts.has(launch.directStart.bin)
        ? directNpxLaunch(launch, launch.directStart)
        : null;
    if (launch.kind === 'npx') {
      ticket.openTimeline.noteAgentStartRoute(directLaunch === null ? 'npx' : 'installed-command');
    }
    const launchKind = launch.kind;
    let launchSuperseded = false;
    let agent: AgentSession | undefined;
    const recoveryPending = (started: AgentSession): boolean =>
      started.capturingStartup &&
      ((launchKind === 'npx' &&
        npxLaunchRecovery === 'available' &&
        (staleNpxCacheEntry(started.rawStartupStderr) !== null ||
          npxInstallRefused(started.rawStartupStderr))) ||
        directLaunch !== null);
    const muted = (): boolean =>
      launchSuperseded ||
      (agent !== undefined && recoveryPending(agent)) ||
      !isCurrent(chat, ticket);
    agent = chats.spawn(chat, directLaunch ?? launch, terminals, muted);
    const started = agent;

    let init: InitializeResponse;
    const deadline = startIncludesInstall ? null : initializeDeadline;
    try {
      init = await started.initialize(this.opts.initializeRequest, deadline ?? undefined);
    } catch (err) {
      this.opts.log.warn({ err, threadId: chat.info.threadId }, '[acp-threads] initialize failed');
      if (err instanceof HandshakeTimeoutError || err instanceof HandshakeWindowSpentError) {
        throw new ThreadOpError('spawn-failed', `initialize failed: ${err.message}`);
      }
      if (directLaunch !== null && isCurrent(chat, ticket)) await started.drainStderr();
      if (directLaunch !== null && isCurrent(chat, ticket) && hasExited(started.child)) {
        launchSuperseded = true;
        this.failedDirectStarts.add(directLaunch.cmd);
        ticket.openTimeline.noteInstalledCommandFallBack();
        this.opts.log.warn(
          {
            threadId: chat.info.threadId,
            agentId: chat.info.agent.id,
            command: directLaunch.cmd,
            exitCode: started.child.exitCode,
            signal: started.child.signalCode,
            err,
            startupStderr: redactDiagnostic(started.startupStderr).slice(
              -ACQUISITION_DETAIL_MAX_CHARS,
            ),
          },
          '[acp-threads] installed agent command exited before it answered; starting it through npx',
        );
        await chats.discardFailedLaunch(chat);
        if (isCurrent(chat, ticket)) {
          return { relaunch: { acquisition, npxLaunchRecovery, npxStart: 'npx' } };
        }
      }
      if (launch.kind === 'npx' || launch.kind === 'uvx') {
        await started.drainStderr();
        const acquisitionFailure = packageAcquisitionFailure(launch, started.startupStderr, err);
        if (acquisitionFailure !== null) throw acquisitionFailure;
      }
      const staleEntry =
        launchKind === 'npx' && npxLaunchRecovery === 'available'
          ? staleNpxCacheEntry(started.rawStartupStderr)
          : null;
      if (staleEntry !== null && (await this.clearStaleNpxCacheEntry(chat, ticket, staleEntry))) {
        launchSuperseded = true;
        return { relaunch: REACQUIRED_START };
      }
      if (
        launchKind === 'npx' &&
        npxLaunchRecovery === 'available' &&
        npxInstallRefused(started.rawStartupStderr) &&
        (await this.discardRefusedNpxLaunch(chat, ticket, launch))
      ) {
        launchSuperseded = true;
        return { relaunch: REACQUIRED_START };
      }
      throw new ThreadOpError(
        'spawn-failed',
        `initialize failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      started.endStartupCapture();
    }
    if (startIncludesInstall && ticket.replyBy !== null && ticket.replyBy <= performance.now()) {
      ticket.replyBy = null;
    }
    endAgentStart();
    this.ensureCurrent(chat, ticket);
    chat.projectSkill = await host.projectSkill;
    this.ensureCurrent(chat, ticket);
    const preparedSteps = ticket.openTimeline.read().steps;
    this.opts.log.info(
      {
        threadId: chat.info.threadId,
        agentId: chat.agentRef.id,
        msLoginShellPath: preparedSteps.loginShellPath,
        msProjectSkill: preparedSteps.projectSkill,
        msCloudMcp: preparedSteps.cloudMcp ?? 0,
        msCloudMcpWait: preparedSteps.cloudMcpWait ?? 0,
        msSandboxEnv: preparedSteps.sandboxEnv,
      },
      '[acp-threads] agent launch prepared',
    );
    chat.info.promptCapabilities = init.agentCapabilities?.promptCapabilities ?? {};
    chat.info.steerMode = steerModeOf(
      steerRouteFor(init, this.opts.capabilities(chat.agentRef.id).steering),
    );
    chats.emitInfo(chat);
    return { agent: started, init, launch, session };
  }

  private preparation(
    chat: Chat,
    ticket: Ticket,
    consentBudgetMs: number,
    recheckedInterpreters: Set<string> | undefined,
    acquisition: RegistryLaunchOptions = {},
  ): PreparationTicket {
    const stillWanted = (): boolean => isCurrent(chat, ticket);
    const preparation = {
      openTimeline: ticket.openTimeline,
      logContext: { threadId: chat.info.threadId, agentId: chat.info.agent.id },
      stillWanted,
      recheckedInterpreters,
    };
    if (chat.unclaimed) {
      return { ...preparation, acquisition: { install: true, installedOnly: true, stillWanted } };
    }
    return {
      ...preparation,
      acquisition,
      consent: () => {
        const budgetMs = preLaunchBudgetMs(ticket, consentBudgetMs);
        return {
          provideRuntime: (runtimeKind, reason) =>
            this.chats.provideRuntime(chat, ticket, runtimeKind, reason, budgetMs),
        };
      },
    };
  }

  private withinPreLaunchWindow<T>(chat: Chat, ticket: Ticket, work: () => Promise<T>): Promise<T> {
    if (ticket.replyBy === null) return work();
    const remainingMs = ticket.replyBy - performance.now();
    const expired = () => {
      this.chats.abandonTimedOutLaunch(chat, ticket);
      return new ThreadOpError('spawn-failed', PRE_LAUNCH_WINDOW_SPENT_MESSAGE);
    };
    if (remainingMs <= 0) return Promise.reject(expired());
    return settleWithin(work(), remainingMs, expired);
  }

  private async discardRefusedNpxLaunch(
    chat: Chat,
    ticket: Ticket,
    launch: ResolvedLaunch,
  ): Promise<boolean> {
    if (!isCurrent(chat, ticket)) return false;
    this.opts.log.warn(
      {
        threadId: chat.info.threadId,
        agentId: chat.info.agent.id,
        package: refusedNpxPackage(launch.args),
      },
      '[acp-threads] npx refused to install a missing agent package; reinstalling it before relaunch',
    );
    this.opts.installs.forget(chat.info.agent);
    await this.chats.discardFailedLaunch(chat);
    return isCurrent(chat, ticket);
  }

  private async clearStaleNpxCacheEntry(
    chat: Chat,
    ticket: Ticket,
    entryDir: NpxCacheEntry,
  ): Promise<boolean> {
    const logContext = {
      threadId: chat.info.threadId,
      agentId: chat.info.agent.id,
      npxCacheEntry: redactDiagnostic(entryDir),
    };
    const outcome = await this.removeStaleNpxCacheEntry(entryDir, logContext);
    if (outcome === 'kept') return false;
    this.opts.installs.forget(chat.info.agent);
    if (!isCurrent(chat, ticket)) {
      if (outcome === 'removed') {
        this.opts.log.warn(
          logContext,
          '[acp-threads] cleared a stale npx cache entry; the launch was closed or superseded, so the agent is not relaunched',
        );
      }
      return false;
    }
    this.opts.log.warn(
      logContext,
      outcome === 'recently-removed'
        ? '[acp-threads] npx cache entry was cleared by another launch moments ago; relaunching without clearing it again'
        : '[acp-threads] cleared a stale npx cache entry; relaunching the agent',
    );
    await this.chats.discardFailedLaunch(chat);
    return isCurrent(chat, ticket);
  }

  private async removeStaleNpxCacheEntry(
    entryDir: NpxCacheEntry,
    logContext: Record<string, unknown>,
  ): Promise<'removed' | 'recently-removed' | 'kept'> {
    const clearedAt = this.npxCacheClears.get(entryDir);
    if (clearedAt !== undefined && Date.now() - clearedAt < NPX_CACHE_CLEAR_COOLDOWN_MS) {
      return 'recently-removed';
    }
    const claimedAt = Date.now();
    this.npxCacheClears.set(entryDir, claimedAt);
    const releaseClaim = (): void => {
      if (this.npxCacheClears.get(entryDir) === claimedAt) this.npxCacheClears.delete(entryDir);
    };
    for (const file of ['package.json', 'concurrency.lock']) {
      const code = await stat(join(entryDir, file)).then(
        () => 'present',
        (err: NodeJS.ErrnoException) => err.code ?? 'unknown',
      );
      if (code !== 'ENOENT') {
        this.opts.log.warn(
          { ...logContext, file, code },
          '[acp-threads] leaving an npx cache entry alone',
        );
        releaseClaim();
        return 'kept';
      }
    }
    try {
      await tracedRm(entryDir, { recursive: true, force: true });
    } catch (err) {
      this.opts.log.warn(
        { err, ...logContext },
        '[acp-threads] stale npx cache entry could not be cleared',
      );
      releaseClaim();
      return 'kept';
    }
    return 'removed';
  }
}

export function preLaunchBudgetMs(ticket: StartTicket, fallbackMs: number): number {
  if (ticket.replyBy === null) return fallbackMs;
  return Math.max(0, Math.min(fallbackMs, ticket.replyBy - performance.now()));
}

function isCurrent<Ticket extends StartTicket>(
  chat: StartingChat<Ticket>,
  ticket: Ticket,
): boolean {
  return chat.launchTicket === ticket;
}

async function ensureFolder(cwd: string): Promise<void> {
  const isFolder = await stat(cwd).then(
    (entry) => entry.isDirectory(),
    (err: NodeJS.ErrnoException) => {
      const missing = err.code === 'ENOENT' || err.code === 'ENOTDIR';
      throw new ThreadOpError(
        'spawn-failed',
        missing
          ? `agent failed to start: the folder ${cwd} does not exist`
          : `agent failed to start: the folder ${cwd} could not be opened (${err.code})`,
        { cause: err },
      );
    },
  );
  if (!isFolder) {
    throw new ThreadOpError('spawn-failed', `agent failed to start: ${cwd} is not a folder`);
  }
}
