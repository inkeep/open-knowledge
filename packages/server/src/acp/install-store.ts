import type { PinoLogger } from '../logger.ts';
import {
  ACQUISITION_FRESHNESS_MS,
  AgentLaunchError,
  defaultBinaryCacheDir,
  isExactNpxPin,
  startableInstalledBinary,
} from './launch.ts';
import { type RegistryAgent, type RegistryBinaryTarget, registryPlatformKey } from './registry.ts';

export type LearnedInstall =
  | { readonly state: 'current' }
  | { readonly state: 'older' }
  | { readonly state: 'missing' };

export type AgentInstall =
  | LearnedInstall
  | { readonly state: 'unknown' }
  | { readonly state: 'installs-on-start' }
  | { readonly state: 'needs-consent' }
  | { readonly state: 'unsupported' };

export function canStartEarly(install: AgentInstall): boolean {
  return install.state === 'current' || install.state === 'unknown';
}

export class AgentInstallStore {
  readonly dir: string;
  private readonly platformKey = registryPlatformKey();
  private readonly learned = new Map<string, Map<string, LearnedInstall>>();

  constructor(opts: { readonly dir?: string } = {}) {
    this.dir = opts.dir ?? defaultBinaryCacheDir();
  }

  known(agent: RegistryAgent): AgentInstall | undefined {
    const fixed = this.fixedState(agent);
    if (fixed !== null) return fixed;
    const learned = this.learned.get(agent.id)?.get(agent.version);
    if (learned !== undefined) return learned;
    return agent.distribution.npx === undefined ? undefined : { state: 'unknown' };
  }

  uses(agentId: string): boolean {
    return [...(this.learned.get(agentId)?.values() ?? [])].some(
      (install) => install.state !== 'missing',
    );
  }

  async installed(agent: RegistryAgent, log: PinoLogger): Promise<AgentInstall> {
    const known = this.known(agent);
    if (known !== undefined) return known;
    const target = this.binaryTarget(agent);
    if (target === null) return { state: 'unsupported' };
    const root = await startableInstalledBinary(agent, target, this.dir, log);
    const install: LearnedInstall = root === null ? { state: 'missing' } : { state: 'current' };
    this.learn(agent, install);
    return install;
  }

  async acquire<T>(agent: RegistryAgent, run: () => Promise<T>): Promise<T> {
    try {
      const acquired = await run();
      this.learn(agent, { state: 'current' });
      return acquired;
    } catch (err) {
      this.forget(agent);
      throw err;
    }
  }

  scheduleUpdate(
    agent: RegistryAgent,
    key: string,
    install: () => Promise<AgentUpdateOutcome>,
    logContext: { readonly package: string; readonly installedVersion: string },
    log: PinoLogger,
  ): void {
    const current = agentUpdates.get(key);
    if (current?.state === 'running') {
      void current.installed.then((installed) => {
        if (installed) this.learn(agent, { state: 'current' });
      });
      return;
    }
    if (current?.state === 'waiting' && Date.now() < current.retryAt) return;
    log.info(logContext, '[acp-launch] updating agent in the background');
    const waitFor = (ms: number) =>
      agentUpdates.set(key, { state: 'waiting', retryAt: Date.now() + ms });
    const installed = install().then(
      (outcome) => {
        switch (outcome) {
          case 'installed':
            agentUpdates.delete(key);
            this.learn(agent, { state: 'current' });
            log.info(logContext, '[acp-launch] agent update installed in the background');
            return true;
          case 'needs-foreground':
            agentUpdates.set(key, { state: 'needs-foreground' });
            log.info(
              logContext,
              '[acp-launch] background agent update is missing the Windows Claude runtime; the next chat start updates the agent in the foreground',
            );
            return false;
          case 'unrecorded':
            waitFor(AGENT_UPDATE_RETRY_MS);
            log.warn(
              logContext,
              '[acp-launch] background agent update installed but could not be recorded; chats keep starting on the recorded version',
            );
            return false;
          case 'held-back':
            waitFor(ACQUISITION_FRESHNESS_MS);
            log.info(
              logContext,
              '[acp-launch] agent update held back by the release-date policy; chats start on the newest allowed release',
            );
            return false;
          default: {
            const unhandled: never = outcome;
            return unhandled;
          }
        }
      },
      (err: unknown) => {
        if (repairedOnlyInForeground(err)) agentUpdates.set(key, { state: 'needs-foreground' });
        else waitFor(AGENT_UPDATE_RETRY_MS);
        log.warn(
          { err, ...logContext },
          '[acp-launch] background agent update failed; chats keep starting on the installed version',
        );
        return false;
      },
    );
    agentUpdates.set(key, { state: 'running', installed });
  }

  learn(agent: RegistryAgent, install: LearnedInstall): void {
    if (this.fixedState(agent) !== null) return;
    const versions = this.learned.get(agent.id) ?? new Map<string, LearnedInstall>();
    versions.set(agent.version, install);
    this.learned.set(agent.id, versions);
  }

  forget(agent: { readonly id: string; readonly version?: string }): void {
    if (agent.version === undefined) this.learned.delete(agent.id);
    else this.learned.get(agent.id)?.delete(agent.version);
  }

  private fixedState(agent: RegistryAgent): AgentInstall | null {
    const { npx, uvx, binary } = agent.distribution;
    if (npx !== undefined)
      return isExactNpxPin(npx.package) ? null : { state: 'installs-on-start' };
    if (uvx !== undefined) return { state: 'installs-on-start' };
    if (binary === undefined) return { state: 'unsupported' };
    const target = this.binaryTarget(agent);
    if (target === null) return { state: 'unsupported' };
    return target.sha256 == null ? { state: 'needs-consent' } : null;
  }

  private binaryTarget(agent: RegistryAgent): RegistryBinaryTarget | null {
    const { binary } = agent.distribution;
    if (binary === undefined || this.platformKey === null) return null;
    return binary[this.platformKey] ?? null;
  }
}

export type AgentUpdateOutcome = 'installed' | 'held-back' | 'needs-foreground' | 'unrecorded';

type AgentUpdate =
  | { readonly state: 'running'; readonly installed: Promise<boolean> }
  | { readonly state: 'waiting'; readonly retryAt: number }
  | { readonly state: 'needs-foreground' };

const AGENT_UPDATE_RETRY_MS = 10 * 60 * 1000;

const agentUpdates = new Map<string, AgentUpdate>();

export function resetAgentUpdates(): void {
  agentUpdates.clear();
}

export async function agentUpdatesSettled(): Promise<void> {
  await Promise.all(
    [...agentUpdates.values()].map((update) =>
      update.state === 'running' ? update.installed : undefined,
    ),
  );
}

export function agentUpdateNeedsForeground(key: string): boolean {
  return agentUpdates.get(key)?.state === 'needs-foreground';
}

export function clearFinishedAgentUpdate(key: string): void {
  if (agentUpdates.get(key)?.state !== 'running') agentUpdates.delete(key);
}

function repairedOnlyInForeground(err: unknown): boolean {
  return (
    err instanceof AgentLaunchError &&
    (err.npxCacheEntry !== undefined || err.installReason === 'checksum-mismatch')
  );
}
