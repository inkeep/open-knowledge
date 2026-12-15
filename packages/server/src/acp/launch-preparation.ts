import type { McpServerStdio } from '@agentclientprotocol/sdk';
import { currentDesktopProduct } from '@inkeep/openknowledge-core';
import type { ThreadAgentInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { resolveBundledSkillDir } from '../build-skill-zip.ts';
import type { PinoLogger } from '../logger.ts';
import { stageBrainSkill } from './brain-skill-staging.ts';
import { AgentInstallStore, canStartEarly } from './install-store.ts';
import {
  AgentLaunchError,
  brokenInterpreterHint,
  declinedRepairHint,
  envPath,
  expiredFallbackHint,
  expiredIncompatibleNodeHint,
  expiredRepairHint,
  incompatibleManagedRuntimeHint,
  incompatibleNodeHint,
  isPathQualified,
  type ProbeVerdict,
  preflightLaunch,
  probeInterpreterHealth,
  probeNpxNodeCompatibility,
  type RegistryLaunchOptions,
  type ResolvedLaunch,
  resolveRegistryLaunch,
  resolveTestAgentLaunch,
  rewriteLaunchToManagedRuntime,
  undeletableManagedRuntimeHint,
  unrepairableManagedRuntimeHint,
  withLoginShellPath,
  withPreferredLoginShellPath,
} from './launch.ts';
import {
  getSharedLoginShellPathProvider,
  resetSharedLoginShellPathProvider,
} from './login-shell-path.ts';
import {
  cleanupManagedRuntimeStaging,
  findManagedRuntime,
  type ManagedRuntime,
  type ManagedRuntimeKind,
  quarantineManagedRuntime,
  runtimeDownloadSupported,
  runtimeForInterpreter,
} from './managed-runtime.ts';
import type { OpenTimeline } from './open-timeline.ts';
import {
  type AcpRegistry,
  loadTestAgents,
  type RegistryAgent,
  registryPlatformKey,
  type TestAgentEntry,
} from './registry.ts';
import { ThreadOpError } from './thread-op-error.ts';

export interface AgentRef {
  readonly source: 'registry' | 'custom';
  readonly id: string;
}

export type PreparedAgent =
  | { readonly info: ThreadAgentInfo; readonly custom: TestAgentEntry; readonly manifest: null }
  | { readonly info: ThreadAgentInfo; readonly custom: null; readonly manifest: RegistryAgent };

export type CloudMcpCheck =
  | { readonly kind: 'answered'; readonly server: McpServerStdio | null }
  | { readonly kind: 'failed'; readonly err: unknown };

export class RuntimeConsentRefusedError extends AgentLaunchError {
  readonly refusal: 'declined' | 'timeout';
  constructor(refusal: 'declined' | 'timeout', message: string) {
    super('command-not-found', message);
    this.name = 'RuntimeConsentRefusedError';
    this.refusal = refusal;
  }
}

export type ManagedRuntimeNeed = 'missing' | 'broken' | 'damaged';

export interface LaunchConsent {
  provideRuntime(
    runtimeKind: ManagedRuntimeKind,
    reason: ManagedRuntimeNeed,
  ): Promise<ManagedRuntime | null>;
}

export interface PreparationTicket {
  readonly openTimeline: OpenTimeline;
  readonly logContext: { readonly threadId?: string; readonly agentId: string };
  readonly acquisition: RegistryLaunchOptions;
  readonly recheckedInterpreters?: Set<string>;
  stillWanted(): boolean;
  consent?(): LaunchConsent;
}

export interface PreparedLaunch {
  agent(): Promise<PreparedAgent>;
  registryEntry(): Promise<RegistryAgent>;
  cloudMcp(openTimeline: OpenTimeline): Promise<CloudMcpCheck> | null;
  launch(ticket: PreparationTicket, registryEntry?: RegistryAgent): Promise<ResolvedLaunch | null>;
}

export interface LaunchPreparationOptions {
  readonly registry: AcpRegistry;
  readonly testAgentsFile?: string;
  readonly localDir: string;
  readonly projectSkillSourceDir?: string | null;
  readonly resolveCloudMcp?: () => Promise<McpServerStdio | null>;
  readonly resolveLoginShellPath?: () => Promise<string | null>;
  readonly runtimeInstall?: { readonly root?: string };
  readonly log: PinoLogger;
}

interface LaunchCheckOwner {
  readonly logContext: PreparationTicket['logContext'];
  readonly consent: LaunchConsent | null;
  readonly recheckedInterpreters: Set<string> | null;
  stillWanted(): boolean;
}

interface InterpreterProbeFailure {
  kind: 'unhealthy' | 'incompatible';
  detail: string;
}

type InterpreterProbeOutcome =
  | { readonly kind: 'runs' }
  | { readonly kind: 'abandoned' }
  | InterpreterProbeFailure;

function registryAgentFrom(manifest: RegistryAgent): PreparedAgent {
  return {
    info: {
      id: manifest.id,
      name: manifest.name,
      iconUrl: manifest.icon,
      source: 'registry',
      version: manifest.version,
    },
    custom: null,
    manifest,
  };
}

export class LaunchPreparation {
  readonly installs = new AgentInstallStore();
  readonly loginShellPath: () => Promise<string | null>;
  private readonly opts: LaunchPreparationOptions;
  private readonly healthyInterpreters = new Set<string>();
  private projectSkillStaging: Promise<string> | null = null;

  constructor(opts: LaunchPreparationOptions) {
    this.opts = opts;
    this.loginShellPath =
      opts.resolveLoginShellPath ?? (() => getSharedLoginShellPathProvider(opts.log)());
  }

  prepare(agentRef: AgentRef, catalogEntry?: RegistryAgent): PreparedLaunch {
    let agent: Promise<PreparedAgent> | undefined;
    const lookUp = (): Promise<PreparedAgent> => {
      agent ??=
        catalogEntry === undefined
          ? this.lookUpAgent(agentRef)
          : Promise.resolve(registryAgentFrom(catalogEntry));
      return agent;
    };
    return {
      agent: lookUp,
      registryEntry: async () => {
        if (catalogEntry !== undefined) return catalogEntry;
        const manifest = await this.opts.registry.getAgent(agentRef.id);
        if (manifest === undefined) throw new ThreadOpError('unknown-agent', 'agent vanished');
        return manifest;
      },
      cloudMcp: (openTimeline) => this.checkCloudMcp(openTimeline),
      launch: async (ticket, registryEntry) =>
        this.resolveLaunch(
          registryEntry === undefined ? await lookUp() : registryAgentFrom(registryEntry),
          ticket,
        ),
    };
  }

  outdated(agent: ThreadAgentInfo): boolean {
    if (agent.source !== 'registry') return false;
    const known = this.opts.registry.knownAgent(agent.id);
    if (known === undefined || known.version === agent.version) return false;
    const install = this.installs.known(known)?.state;
    return install !== 'older' && install !== 'missing';
  }

  earlyStart(agentRef: AgentRef): boolean | Promise<boolean> {
    if (agentRef.source !== 'registry') return true;
    const agent = this.opts.registry.knownAgent(agentRef.id);
    if (agent === undefined) return true;
    const known = this.installs.known(agent);
    if (known !== undefined) return canStartEarly(known);
    return this.installs.installed(agent, this.opts.log).then(canStartEarly);
  }

  rereadLoginShellPath(): void {
    resetSharedLoginShellPathProvider();
  }

  stageProjectSkill(): Promise<string> | null {
    const source = this.opts.projectSkillSourceDir;
    if (source === null) return null;
    this.projectSkillStaging ??= this.stageProjectSkillFrom(source).finally(() => {
      this.projectSkillStaging = null;
    });
    return this.projectSkillStaging;
  }

  private async stageProjectSkillFrom(source: string | undefined): Promise<string> {
    return stageBrainSkill({
      localDir: this.opts.localDir,
      sourceDir: source ?? resolveBundledSkillDir('discovery', { checkDesktop: false }),
      product: currentDesktopProduct(),
      log: this.opts.log,
      logContext: { localDir: this.opts.localDir },
    });
  }

  private async lookUpAgent(agent: AgentRef): Promise<PreparedAgent> {
    if (agent.source === 'custom') {
      const file = this.opts.testAgentsFile;
      const custom =
        file === undefined
          ? undefined
          : (await loadTestAgents(file)).find((c) => c.id === agent.id);
      if (custom === undefined) {
        throw new ThreadOpError('unknown-agent', 'This agent is no longer available.');
      }
      return {
        info: { id: custom.id, name: custom.name, source: 'custom' },
        custom,
        manifest: null,
      };
    }
    let manifest: Awaited<ReturnType<AcpRegistry['getAgent']>>;
    try {
      manifest = await this.opts.registry.getAgent(agent.id, {
        ignoreCachedFailure: true,
        serveExpired: true,
      });
    } catch (err) {
      throw new ThreadOpError(
        'install-failed',
        `agent registry unavailable: ${err instanceof Error ? err.message : String(err)}`,
        { installReason: 'download-failed' },
      );
    }
    if (manifest === undefined) {
      throw new ThreadOpError('unknown-agent', `agent '${agent.id}' is not in the registry`);
    }
    return registryAgentFrom(manifest);
  }

  private checkCloudMcp(openTimeline: OpenTimeline): Promise<CloudMcpCheck> | null {
    const { resolveCloudMcp } = this.opts;
    if (resolveCloudMcp === undefined) return null;
    return openTimeline
      .time('cloudMcp', async () => resolveCloudMcp())
      .then(
        (server): CloudMcpCheck => ({ kind: 'answered', server }),
        (err: unknown): CloudMcpCheck => ({ kind: 'failed', err }),
      );
  }

  private resolveLaunch(
    agent: PreparedAgent,
    ticket: PreparationTicket,
  ): Promise<ResolvedLaunch | null> {
    const check = (candidate: ResolvedLaunch): Promise<ResolvedLaunch | null> =>
      ticket.openTimeline.time('launchCheck', () => this.ensureLaunchable(ticket, candidate));
    if (agent.custom !== null) return check(resolveTestAgentLaunch(agent.custom));
    return resolveRegistryLaunch(
      agent.manifest,
      registryPlatformKey(),
      this.opts.log,
      this.installs.dir,
      check,
      { ...ticket.acquisition, installs: this.installs },
    );
  }

  private async ensureLaunchable(
    ticket: PreparationTicket,
    launch: ResolvedLaunch,
  ): Promise<ResolvedLaunch | null> {
    const owner: LaunchCheckOwner = {
      logContext: ticket.logContext,
      stillWanted: () => ticket.stillWanted(),
      consent: ticket.consent?.() ?? null,
      recheckedInterpreters: ticket.recheckedInterpreters ?? null,
    };
    let candidate: ResolvedLaunch;
    try {
      await preflightLaunch(launch);
      candidate = await this.onLoginShellPathIfEligible(launch, withLoginShellPath);
    } catch (err) {
      if (!(err instanceof AgentLaunchError) || err.code !== 'command-not-found') throw err;
      const viaLoginShell = await this.retryWithLoginShellPath(launch);
      if (viaLoginShell === null)
        return this.fallbackToManagedRuntime(owner, launch, err, undefined);
      candidate = viaLoginShell;
    }
    if (!owner.stillWanted()) return null;
    return this.ensureInterpreterRuns(owner, candidate);
  }

  private async ensureInterpreterRuns(
    owner: LaunchCheckOwner,
    launch: ResolvedLaunch,
  ): Promise<ResolvedLaunch | null> {
    if (launch.kind !== 'npx' && launch.kind !== 'uvx') return launch;
    const probed = await this.probeInterpreterOnce(owner, launch);
    if (probed.kind === 'abandoned' || !owner.stillWanted()) return null;
    if (probed.kind === 'runs') return launch;
    const failure = probed;

    if (failure.kind === 'incompatible') {
      const preferred = await this.onLoginShellPathIfEligible(launch, withPreferredLoginShellPath);
      if (!owner.stillWanted()) return null;
      if (envPath(preferred.env) !== envPath(launch.env)) {
        try {
          await preflightLaunch(preferred);
          const preferredProbe = await this.probeInterpreterOnce(owner, preferred);
          if (preferredProbe.kind === 'abandoned' || !owner.stillWanted()) return null;
          if (preferredProbe.kind === 'runs') {
            this.opts.log.info(
              owner.logContext,
              '[acp-threads] compatible Node resolved via the preferred login-shell PATH',
            );
            return preferred;
          }
          this.opts.log.debug(
            {
              ...owner.logContext,
              cmd: preferred.cmd,
              kind: preferred.kind,
              failureKind: preferredProbe.kind,
              detail: preferredProbe.detail,
            },
            '[acp-threads] preferred login-shell PATH did not provide a compatible Node',
          );
        } catch (err) {
          if (!(err instanceof AgentLaunchError) || err.code !== 'command-not-found') throw err;
        }
      }
    }

    if (owner.consent !== null) {
      this.opts.log.warn(
        {
          ...owner.logContext,
          cmd: launch.cmd,
          kind: launch.kind,
          failureKind: failure.kind,
          detail: failure.detail,
        },
        '[acp-threads] interpreter cannot run this agent — offering the managed runtime',
      );
    }
    const incompatible = failure.kind === 'incompatible';
    const declined = new AgentLaunchError(
      'command-not-found',
      incompatible
        ? incompatibleNodeHint(launch, failure.detail)
        : brokenInterpreterHint(launch, failure.detail),
    );
    const expired = new AgentLaunchError(
      'command-not-found',
      incompatible
        ? expiredIncompatibleNodeHint(launch, failure.detail)
        : expiredFallbackHint(launch, declined.message),
    );
    return this.fallbackToManagedRuntime(owner, launch, declined, { declined, expired });
  }

  private async fallbackToManagedRuntime(
    owner: LaunchCheckOwner,
    launch: ResolvedLaunch,
    cause: AgentLaunchError,
    refusalCauses: { declined: AgentLaunchError; expired: AgentLaunchError } | undefined,
  ): Promise<ResolvedLaunch | null> {
    if (launch.kind !== 'npx' && launch.kind !== 'uvx') throw cause;
    const runtimeKind = runtimeForInterpreter(launch.kind);
    if (!runtimeDownloadSupported(runtimeKind)) throw cause;
    const runtime = await this.provideManagedRuntime(
      owner,
      runtimeKind,
      refusalCauses === undefined ? 'missing' : 'broken',
    ).catch((err: unknown) => {
      if (refusalCauses !== undefined && err instanceof RuntimeConsentRefusedError) {
        throw err.refusal === 'timeout' ? refusalCauses.expired : refusalCauses.declined;
      }
      throw err;
    });
    if (runtime === null || !owner.stillWanted()) return null;
    const rewritten = rewriteLaunchToManagedRuntime(launch, runtime);
    await preflightLaunch(rewritten);
    const managedProbe = await this.probeInterpreterOnce(owner, rewritten);
    if (managedProbe.kind === 'abandoned') return null;
    if (managedProbe.kind === 'runs') return rewritten;
    if (managedProbe.kind === 'incompatible') {
      throw new AgentLaunchError(
        'install-failed',
        incompatibleManagedRuntimeHint(managedProbe.detail),
        { installReason: 'runtime-unavailable' },
      );
    }
    return this.repairManagedRuntime(owner, launch, runtimeKind, managedProbe.detail);
  }

  private async repairManagedRuntime(
    owner: LaunchCheckOwner,
    launch: ResolvedLaunch,
    runtimeKind: ManagedRuntimeKind,
    detail: string,
  ): Promise<ResolvedLaunch | null> {
    if (owner.consent === null || !owner.stillWanted()) return null;
    const logContext = { ...owner.logContext, runtime: runtimeKind, detail };
    this.opts.log.warn(
      logContext,
      "[acp-threads] OpenKnowledge's own managed runtime failed to run — replacing it",
    );
    const cleared = await quarantineManagedRuntime(
      runtimeKind,
      this.opts.log,
      this.opts.runtimeInstall?.root,
    );
    if (!cleared) {
      throw new AgentLaunchError('install-failed', undeletableManagedRuntimeHint(launch, detail), {
        installReason: 'runtime-unavailable',
      });
    }

    const fresh = await this.provideManagedRuntime(owner, runtimeKind, 'damaged').catch(
      (err: unknown) => {
        if (err instanceof RuntimeConsentRefusedError) {
          throw new AgentLaunchError(
            'command-not-found',
            err.refusal === 'timeout' ? expiredRepairHint(launch) : declinedRepairHint(launch),
          );
        }
        throw err;
      },
    );
    if (fresh === null) return null;
    const rewritten = rewriteLaunchToManagedRuntime(launch, fresh);
    await preflightLaunch(rewritten);
    const freshProbe = await this.probeInterpreterOnce(owner, rewritten);
    if (freshProbe.kind === 'abandoned') return null;
    if (freshProbe.kind === 'runs') return rewritten;
    this.opts.log.error(
      { ...logContext, detail: freshProbe.detail },
      '[acp-threads] a freshly downloaded managed runtime failed to run',
    );
    throw new AgentLaunchError(
      'install-failed',
      freshProbe.kind === 'incompatible'
        ? incompatibleManagedRuntimeHint(freshProbe.detail)
        : unrepairableManagedRuntimeHint(rewritten, freshProbe.detail),
      { installReason: 'runtime-unavailable' },
    );
  }

  private async probeInterpreterOnce(
    owner: LaunchCheckOwner,
    launch: ResolvedLaunch,
  ): Promise<InterpreterProbeOutcome> {
    if (!owner.stillWanted()) return { kind: 'abandoned' };
    const healthKey = JSON.stringify([launch.cmd, envPath(launch.env) ?? '']);
    const rechecked = owner.recheckedInterpreters;
    if (rechecked !== null && !rechecked.has(healthKey)) {
      rechecked.add(healthKey);
      this.healthyInterpreters.delete(healthKey);
    }
    if (this.healthyInterpreters.has(healthKey)) return { kind: 'runs' };
    const health = await probeInterpreterHealth(launch, undefined, this.opts.log);
    if (!owner.stillWanted()) return { kind: 'abandoned' };
    if (health.kind === 'failed') return { kind: 'unhealthy', detail: health.detail };
    const compatibility: ProbeVerdict =
      launch.kind === 'npx'
        ? await probeNpxNodeCompatibility(launch, undefined, this.opts.log)
        : { kind: 'healthy' };
    if (compatibility.kind === 'healthy' && health.kind === 'healthy') {
      this.healthyInterpreters.add(healthKey);
    }
    if (!owner.stillWanted()) return { kind: 'abandoned' };
    switch (compatibility.kind) {
      case 'failed':
        return { kind: 'incompatible', detail: compatibility.detail };
      case 'healthy':
      case 'timed-out':
        return { kind: 'runs' };
      default: {
        const unhandled: never = compatibility;
        return unhandled;
      }
    }
  }

  private async retryWithLoginShellPath(launch: ResolvedLaunch): Promise<ResolvedLaunch | null> {
    const retry = await this.onLoginShellPathIfEligible(launch, withLoginShellPath);
    if (envPath(retry.env) === envPath(launch.env)) return null;
    try {
      await preflightLaunch(retry);
    } catch (err) {
      if (!(err instanceof AgentLaunchError)) throw err;
      this.opts.log.debug(
        { cmd: launch.cmd, kind: launch.kind },
        '[acp] login-shell PATH did not resolve the command either',
      );
      return null;
    }
    this.opts.log.info(
      { cmd: launch.cmd, kind: launch.kind },
      '[acp] command resolved via the login-shell PATH; skipping the managed-runtime offer',
    );
    return retry;
  }

  private async onLoginShellPathIfEligible(
    launch: ResolvedLaunch,
    withPath: (launch: ResolvedLaunch, loginShellPath: string) => ResolvedLaunch,
  ): Promise<ResolvedLaunch> {
    if (launch.pathFromOverlay || isPathQualified(launch.cmd)) return launch;
    const loginShellPath = await this.loginShellPath().catch(() => null);
    if (loginShellPath === null) return launch;
    return withPath(launch, loginShellPath);
  }

  private async provideManagedRuntime(
    owner: LaunchCheckOwner,
    runtimeKind: ManagedRuntimeKind,
    reason: ManagedRuntimeNeed,
  ): Promise<ManagedRuntime | null> {
    const root = this.opts.runtimeInstall?.root;
    if (owner.consent !== null) {
      await cleanupManagedRuntimeStaging(runtimeKind, this.opts.log, root);
    }
    const existing = await findManagedRuntime(runtimeKind, root).catch(() => null);
    if (existing !== null) return existing;
    if (owner.consent === null || !owner.stillWanted()) return null;
    return owner.consent.provideRuntime(runtimeKind, reason);
  }
}
