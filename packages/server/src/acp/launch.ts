import { type ChildProcess, type StdioOptions, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, createReadStream, type Dirent, existsSync, statSync } from 'node:fs';
import { access, chmod, lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  augmentAgentSpawnPath,
  BRAIN_PIN_ENV_NAMES,
  envWithoutDevChannel,
  OK_AGENT_NAME_ENV,
  OK_CONNECTION_ID_ENV,
  OK_HOSTED_AGENT_ENV,
} from '@inkeep/openknowledge-core';
import type { ThreadInstallFailureReason } from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  CLOUD_SIGN_IN_FILE_ENV,
  LOOPBACK_VIA_SANDBOX_PROXY_ENV,
} from '@inkeep/openknowledge-core/cloud-token-client';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { z } from 'zod';
import {
  tracedMkdir,
  tracedMkdirSync,
  tracedMkdtemp,
  tracedOpenUnlinkedSync,
  tracedRename,
  tracedRm,
  tracedWriteFile,
  tracedWriteFileSync,
} from '../fs-traced.ts';
import { createKeyedSerializer } from '../keyed-serializer.ts';
import type { PinoLogger } from '../logger.ts';
import { downloadToFileWithSha, extractArchive, isWithin, sanitizeSegment } from './archive.ts';
import {
  ACQUISITION_DETAIL_MAX_CHARS,
  createDiagnosticStderrCapture,
  redactDiagnostic,
} from './diagnostics.ts';
import { envProxyFetch } from './env-proxy.ts';
import {
  AgentInstallStore,
  agentUpdateNeedsForeground,
  clearFinishedAgentUpdate,
  resetAgentUpdates,
} from './install-store.ts';
import { mergeLoginShellPath, preferLoginShellPath } from './login-shell-path.ts';
import type { ManagedRuntime } from './managed-runtime.ts';
import type { RegistryAgent, RegistryBinaryTarget, TestAgentEntry } from './registry.ts';
import { STALE_INSTALL_ARTIFACT_AGE_MS, stagedInstall } from './staged-install.ts';

export type DirectNpxStart = {
  bin: string;
  binDir: string;
  args: string[];
};

export type ResolvedLaunch = {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  pathFromOverlay: boolean;
} & (
  | {
      kind: 'npx';
      installsOnStart?: true;
      managedNode?: true;
      directStart?: DirectNpxStart;
      incompleteClaude?: {
        nativeSpec: string;
        entry: string;
        recorded?: boolean;
        installer: ResolvedLaunch;
        confirm: () => Promise<void>;
      };
    }
  | { kind: 'uvx' }
  | { kind: 'binary' }
  | { kind: 'custom' }
);

export type NpxCacheEntry = string & { readonly __brand: 'NpxCacheEntry' };

export const MINIMUM_NPX_NODE_MAJOR = 22;

const NPX_REFUSE_INSTALL = ['--yes=false', '--loglevel=error'] as const;

const STABLE_RELEASE = String.raw`(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)`;
const STABLE_VERSION = new RegExp(`^${STABLE_RELEASE}$`);
const NPX_EXACT_PIN = new RegExp(
  String.raw`^(?<name>(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+)@(?<version>${STABLE_RELEASE})$`,
);
const PINNED_VERSION = new RegExp(
  String.raw`^(?<release>${STABLE_RELEASE})(?<prerelease>-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$`,
);

type AgentLaunchErrorOptions = ErrorOptions & {
  machineDetail?: string;
  npxCacheEntry?: NpxCacheEntry;
};

export class AgentLaunchError extends Error {
  readonly machineDetail?: string;
  readonly npxCacheEntry?: NpxCacheEntry;
  readonly installReason?: ThreadInstallFailureReason;
  readonly code:
    | 'unsupported-platform'
    | 'no-distribution'
    | 'install-failed'
    | 'command-not-found';
  constructor(
    code: 'install-failed',
    message: string,
    options: AgentLaunchErrorOptions & { installReason: ThreadInstallFailureReason },
  );
  constructor(
    code: Exclude<AgentLaunchError['code'], 'install-failed'>,
    message: string,
    options?: AgentLaunchErrorOptions & { installReason?: never },
  );
  constructor(
    code: AgentLaunchError['code'],
    message: string,
    options?: AgentLaunchErrorOptions & { installReason?: ThreadInstallFailureReason },
  ) {
    super(message, options);
    this.name = 'AgentLaunchError';
    this.code = code;
    this.installReason = options?.installReason;
    this.npxCacheEntry = options?.npxCacheEntry;
    this.machineDetail =
      options?.machineDetail === undefined
        ? undefined
        : redactDiagnostic(options.machineDetail).slice(-ACQUISITION_DETAIL_MAX_CHARS);
  }
}

export type AgentInstallFailure = AgentLaunchError & {
  readonly code: 'install-failed';
  readonly installReason: ThreadInstallFailureReason;
};

export function isAgentInstallFailure(err: unknown): err is AgentInstallFailure {
  return err instanceof AgentLaunchError && err.code === 'install-failed';
}

class BinaryVerificationError extends AgentLaunchError {
  declare readonly installReason: ThreadInstallFailureReason;
  constructor(message: string, installReason: ThreadInstallFailureReason, options?: ErrorOptions) {
    super('install-failed', message, { ...options, installReason });
  }
}

export function defaultBinaryCacheDir(): string {
  return join(openKnowledgeUserHomeDir(), 'acp-agents');
}

function isDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function mergedEnv(overlay?: Record<string, string>): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(envWithoutDevChannel(process.env))) {
    if (k.toLowerCase() === 'npm_config_overrides') continue;
    if (k === 'OK_RELEASE_VERSION' || k.toUpperCase() === 'OK_DESKTOP_DISABLE_OTLP') continue;
    base[k] = v;
  }
  base[pathKey(base)] = augmentAgentSpawnPath(envPath(base), {
    platform: process.platform,
    homeDir: homedir(),
    isDir,
    delimiter,
  });
  return { ...base, ...overlay };
}

export function agentSpawnPath(): string | undefined {
  return envPath(mergedEnv());
}

export function overlaySetsPath(overlay?: Record<string, string>): boolean {
  return overlay !== undefined && Object.keys(overlay).some((k) => k.toLowerCase() === 'path');
}

export function withHostedAgentMarker(env: Record<string, string>): Record<string, string> {
  return { ...env, [OK_HOSTED_AGENT_ENV]: '1' };
}

type PrepareRegistryLaunch = (launch: ResolvedLaunch) => Promise<ResolvedLaunch | null>;

type ProbedNpmOutcome = 'exact' | 'release-age-bounded';

type NpmPackageResolution = {
  outcome: 'forwarded' | ProbedNpmOutcome;
  acquired: string;
  elapsedMs: number;
};

type ResolvedNpmAcquisition =
  | {
      outcome: ProbedNpmOutcome;
      acquired: string;
      source: 'memo' | 'installed';
      elapsedMs: 0;
      waitedMs: 0;
    }
  | (NpmPackageResolution & { source: 'probe' | 'joined'; waitedMs: number });

type RegistryAcquisitionOptions = {
  reacquire?: boolean;
  retryRememberedInstallFailure?: boolean;
  install?: boolean;
  installedOnly?: boolean;
  installs?: AgentInstallStore;
  startUpdates?: boolean;
  stillWanted?: () => boolean;
  onAcquiring?: () => void;
  onResolved?: (resolution: ResolvedNpmAcquisition) => void;
  onInstallWaited?: (elapsedMs: number) => void;
  onNpmCacheLookup?: (elapsedMs: number, found: boolean) => void;
  onLaunchingInstalledVersion?: (version: string) => void;
  confirmUnverifiedBinary?: (target: RegistryBinaryTarget) => Promise<boolean>;
};

export type RegistryLaunchOptions = RegistryAcquisitionOptions & {
  isWindowsX64?: () => boolean;
  resume?: boolean;
};

export function isExactNpxPin(npxPackage: string): boolean {
  return NPX_EXACT_PIN.test(npxPackage);
}

export function resolveRegistryLaunch(
  agent: RegistryAgent,
  platformKey: string | null,
  log: PinoLogger,
  binaryCacheDir?: string,
): Promise<ResolvedLaunch>;
export function resolveRegistryLaunch(
  agent: RegistryAgent,
  platformKey: string | null,
  log: PinoLogger,
  binaryCacheDir: string | undefined,
  prepare: PrepareRegistryLaunch,
  acquisition?: RegistryLaunchOptions,
): Promise<ResolvedLaunch | null>;
export async function resolveRegistryLaunch(
  agent: RegistryAgent,
  platformKey: string | null,
  log: PinoLogger,
  binaryCacheDir: string = defaultBinaryCacheDir(),
  prepare?: PrepareRegistryLaunch,
  acquisition?: RegistryLaunchOptions,
): Promise<ResolvedLaunch | null> {
  let acquiringReported = false;
  const installs = acquisition?.installs ?? new AgentInstallStore({ dir: binaryCacheDir });
  const reporting: RegistryAcquisitionOptions = {
    ...acquisition,
    onAcquiring: () => {
      if (acquiringReported) return;
      acquiringReported = true;
      acquisition?.onAcquiring?.();
    },
  };
  const dist = agent.distribution;
  if (dist.npx !== undefined) {
    const pin = NPX_EXACT_PIN.exec(dist.npx.package);
    if (acquisition?.installedOnly === true && pin?.groups === undefined) return null;
    const raw: ResolvedLaunch = {
      cmd: 'npx',
      args: ['-y', dist.npx.package, ...(dist.npx.args ?? [])],
      env: mergedEnv(dist.npx.env),
      kind: 'npx',
      pathFromOverlay: overlaySetsPath(dist.npx.env),
    };
    const launch = prepare === undefined ? raw : await prepare(raw);
    if (launch === null) return null;
    if (pin?.groups === undefined)
      return launch.kind === 'npx' ? { ...launch, installsOnStart: true } : launch;
    const { name, version } = pin.groups;
    const exact = `${name}@${version}`;
    const earlierShapes = earlierRecordKeyShapes(launch);
    const installedKey = npxInstalledKey(launch, exact);
    const earlierInstalledKeys = earlierShapes.map((shape) =>
      npxInstalledKey(launch, exact, shape),
    );
    const installedRecord = join(binaryCacheDir, NPX_INSTALLED_RECORD);
    const lastInstalledRecord = join(binaryCacheDir, NPX_LAST_INSTALLED_RECORD);
    const packageKey = npxPackageKey(launch, name);
    const earlierPackageKeys = earlierShapes.map((shape) => npxPackageKey(launch, name, shape));
    const updateKey = JSON.stringify(['npx', launch.cmd, sortedLaunchEnv(launch), exact]);
    const rememberInstalled = async (installed: string): Promise<boolean> => {
      const pinInstalled = installed === exact;
      if (pinInstalled && !(await rememberNpxInstalled(installedRecord, installedKey, log)))
        return false;
      return rememberNpxLastInstalled(
        lastInstalledRecord,
        packageKey,
        installed.slice(name.length + 1),
        log,
        { keepNewer: pinInstalled },
      );
    };
    const incompleteRuntime = async (spec: string) => {
      if (
        agent.id !== 'claude-acp' ||
        name !== CLAUDE_ADAPTER ||
        !(acquisition?.isWindowsX64?.() ?? (process.platform === 'win32' && process.arch === 'x64'))
      )
        return null;
      const runtime = await missingWindowsClaudeRuntime(launch, spec);
      if (runtime.state === 'uninspected')
        log.warn(
          { err: runtime.err, package: spec, reason: runtime.reason },
          '[acp-launch] could not inspect the Windows Claude runtime; starting Claude without repairing it',
        );
      return runtime.state === 'incomplete'
        ? { entry: runtime.entry, nativeSpec: runtime.nativeSpec }
        : null;
    };
    const agentArgs = dist.npx.args ?? [];
    const prepareInstalled = async (
      spec: string,
      tree: Awaited<ReturnType<typeof incompleteRuntime>>,
      source: 'memo' | 'installed' | 'foreground',
    ) => {
      const installed = await installedNpxLaunch(
        launch,
        name,
        spec.slice(name.length + 1),
        agentArgs,
        log,
        acquisition,
      );
      if (tree === null || installed.kind !== 'npx') return installed;
      if (acquisition?.installedOnly) return null;
      return {
        ...installed,
        incompleteClaude: {
          ...tree,
          recorded:
            source !== 'foreground' ||
            (await readNpxLastInstalled(lastInstalledRecord))[packageKey] ===
              spec.slice(name.length + 1),
          installer: launch,
          confirm: async () => {
            if (source === 'installed') return;
            await rememberInstalled(spec);
            clearFinishedAgentUpdate(updateKey);
          },
        },
      };
    };
    if (acquisition?.install === true && acquisition.reacquire !== true) {
      const exactInstallRecorded = (keys: Set<string>) =>
        keys.has(installedKey) || earlierInstalledKeys.some((key) => keys.has(key));
      const launchRecordedInstall = async (keys: Set<string>) => {
        if (!keys.has(installedKey)) await rememberNpxInstalled(installedRecord, installedKey, log);
        const native = await incompleteRuntime(exact);
        if (
          native === null &&
          (await rememberNpxLastInstalled(lastInstalledRecord, packageKey, version, log, {
            keepNewer: true,
          }))
        )
          installs.learn(agent, { state: 'current' });
        acquisition.onResolved?.({
          acquired: exact,
          outcome: 'exact',
          source: 'memo',
          elapsedMs: 0,
          waitedMs: 0,
        });
        return prepareInstalled(exact, native, 'memo');
      };
      const installedKeys = await readNpxInstalled(installedRecord);
      if (acquisition.stillWanted?.() === false) return null;
      if (exactInstallRecorded(installedKeys)) return launchRecordedInstall(installedKeys);
      const lastInstalled = await readNpxLastInstalled(lastInstalledRecord);
      const installedUnderEarlierKey = earlierPackageKeys
        .map((key) => lastInstalled[key])
        .find((recorded) => recorded !== undefined);
      const installedVersion =
        lastInstalled[packageKey] ??
        (installedUnderEarlierKey === undefined
          ? undefined
          : await promoteNpxLastInstalled(
              lastInstalledRecord,
              packageKey,
              installedUnderEarlierKey,
              log,
            ));
      if (acquisition.stillWanted?.() === false) return null;
      if (installedVersion === version) {
        const recordedSince = await readNpxInstalled(installedRecord);
        if (acquisition.stillWanted?.() === false) return null;
        if (exactInstallRecorded(recordedSince)) return launchRecordedInstall(recordedSince);
      }
      const foregroundUpdatePending = agentUpdateNeedsForeground(updateKey);
      if (
        installedVersion !== undefined &&
        installedVersion !== version &&
        stableVersionAtMost(installedVersion, version) &&
        (!foregroundUpdatePending || acquisition.resume === true)
      ) {
        if (acquisition.installedOnly === true) {
          const entryHolds = await npxEntryHolds(launch, name, installedVersion, log);
          if (acquisition.stillWanted?.() === false) return null;
          if (!entryHolds) {
            installs.learn(agent, { state: 'missing' });
            return null;
          }
          installs.learn(agent, { state: 'older' });
          if (acquisition.startUpdates !== true) return null;
        }
        if (!foregroundUpdatePending)
          installs.scheduleUpdate(
            agent,
            updateKey,
            async () => {
              const acquired = await acquireNpmPackage(launch, name, version, log);
              await ensureNpmPackageInstalled(launch, acquired, log, {});
              if ((await incompleteRuntime(acquired)) !== null) return 'needs-foreground';
              if (acquired !== `${name}@${installedVersion}`)
                await warmBundledClaudeCli(launch, name, acquired, log);
              if (!(await rememberInstalled(acquired))) return 'unrecorded';
              return acquired === exact ? 'installed' : 'held-back';
            },
            { package: exact, installedVersion },
            log,
          );
        const installed = `${name}@${installedVersion}`;
        acquisition.onLaunchingInstalledVersion?.(installedVersion);
        acquisition.onResolved?.({
          acquired: installed,
          outcome: 'exact',
          source: 'installed',
          elapsedMs: 0,
          waitedMs: 0,
        });
        return prepareInstalled(installed, await incompleteRuntime(installed), 'installed');
      }
    }
    if (acquisition?.installedOnly === true) {
      installs.learn(agent, { state: 'missing' });
      return null;
    }
    const acquired = await acquireNpmPackage(launch, name, version, log, reporting);
    if (acquisition?.install === true) {
      const installWaitStartedAt = performance.now();
      await ensureNpmPackageInstalled(launch, acquired, log, reporting);
      acquisition.onInstallWaited?.(performance.now() - installWaitStartedAt);
      const native = await incompleteRuntime(acquired);
      if (native === null) {
        void warmBundledClaudeCli(launch, name, acquired, log);
        await rememberInstalled(acquired);
        clearFinishedAgentUpdate(updateKey);
        if (acquired === exact) installs.learn(agent, { state: 'current' });
      }
      return prepareInstalled(acquired, native, 'foreground');
    }
    return { ...launch, args: ['-y', acquired, ...(dist.npx.args ?? [])] };
  }
  if (dist.uvx !== undefined) {
    if (acquisition?.installedOnly === true) return null;
    const pin = /^(?<name>[A-Za-z0-9][A-Za-z0-9._-]*)(?:==|@)(?<version>\d+\.\d+\.\d+)$/.exec(
      dist.uvx.package,
    );
    const args =
      pin?.groups === undefined
        ? [dist.uvx.package]
        : [
            '--from',
            `${pin.groups.name}<=${pin.groups.version}`,
            '--isolated',
            '--upgrade-package',
            pin.groups.name,
            pin.groups.name,
          ];
    const launch: ResolvedLaunch = {
      cmd: 'uvx',
      args: [...args, ...(dist.uvx.args ?? [])],
      env: mergedEnv(dist.uvx.env),
      kind: 'uvx',
      pathFromOverlay: overlaySetsPath(dist.uvx.env),
    };
    return prepare === undefined ? launch : prepare(launch);
  }
  if (dist.binary !== undefined) {
    if (platformKey === null || dist.binary[platformKey] === undefined) {
      throw new AgentLaunchError(
        'unsupported-platform',
        `${agent.name} has no build for this platform`,
      );
    }
    const target = dist.binary[platformKey];
    const binaryLaunch = (root: string): ResolvedLaunch => {
      const cmd = resolve(root, target.cmd.replace(/\\/g, '/'));
      if (!isWithin(root, cmd)) {
        throw new AgentLaunchError(
          'install-failed',
          `${agent.name} manifest cmd escapes its archive`,
          { installReason: 'archive-unusable' },
        );
      }
      return {
        cmd,
        args: [...(target.args ?? [])],
        env: mergedEnv(target.env),
        kind: 'binary',
        pathFromOverlay: overlaySetsPath(target.env),
      };
    };
    if (acquisition?.installedOnly === true) {
      const installed = await startableInstalledBinary(agent, target, binaryCacheDir, log);
      if (installed !== null) {
        installs.learn(agent, { state: 'current' });
        const launch = binaryLaunch(installed);
        return prepare === undefined ? launch : prepare(launch);
      }
      installs.learn(agent, { state: 'missing' });
      if (acquisition.startUpdates !== true) return null;
    }
    const installedDuringUpdate =
      acquisition?.install === true && acquisition.reacquire !== true
        ? await verifiedBinaryToRunDuringUpdate(agent, target, binaryCacheDir, log)
        : null;
    if (installedDuringUpdate !== null && acquisition?.stillWanted?.() !== false) {
      installs.scheduleUpdate(
        agent,
        JSON.stringify([
          'binary',
          resolve(binaryCacheDir),
          agent.id,
          agent.version,
          target.archive,
        ]),
        async () => {
          await ensureBinaryInstalled(agent.id, agent.version, target, binaryCacheDir, log);
          return 'installed';
        },
        {
          package: `${agent.id}@${agent.version}`,
          installedVersion: installedDuringUpdate.version,
        },
        log,
      );
      acquisition?.onLaunchingInstalledVersion?.(installedDuringUpdate.version);
    }
    if (acquisition?.installedOnly === true) {
      if (installedDuringUpdate !== null) installs.learn(agent, { state: 'older' });
      return null;
    }
    const download: { startedAt: number | null } = { startedAt: null };
    const root =
      installedDuringUpdate?.root ??
      (await installs
        .acquire(agent, () =>
          ensureBinaryInstalled(agent.id, agent.version, target, binaryCacheDir, log, {
            onDownloadStart: () => {
              download.startedAt ??= performance.now();
              reporting.onAcquiring?.();
            },
            retryRememberedInstallFailure: acquisition?.retryRememberedInstallFailure === true,
            confirmUnverified: acquisition?.confirmUnverifiedBinary,
          }),
        )
        .catch(async (err: unknown) => {
          if (target.sha256 == null || err instanceof BinaryVerificationError) throw err;
          const installed = await newestInstalledBinaryAtMost(
            join(binaryCacheDir, sanitizeSegment(agent.id)),
            agent.version,
            target,
            log,
          );
          if (installed === null) throw err;
          log.warn(
            { err, id: agent.id, version: agent.version, installedVersion: installed.version },
            '[acp-launch] agent binary install failed — launching the newest installed version at or below the pin',
          );
          return installed.root;
        }));
    if (download.startedAt !== null) {
      acquisition?.onInstallWaited?.(performance.now() - download.startedAt);
    }
    const launch = binaryLaunch(root);
    return prepare === undefined ? launch : prepare(launch);
  }
  throw new AgentLaunchError('no-distribution', `${agent.name} has no supported distribution`);
}

const installedNpxManifest = z.object({
  name: z.string(),
  version: z.string(),
  bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
});

const npxEntryManifest = z.object({ _npx: z.object({ packages: z.array(z.string()) }) });

function npxBinName(manifest: z.infer<typeof installedNpxManifest>): string | null {
  const unscoped = manifest.name.replace(/^@[^/]+\//, '');
  if (typeof manifest.bin === 'string') return unscoped;
  const bins = manifest.bin ?? {};
  const names = Object.keys(bins);
  const first = names[0];
  if (first !== undefined && new Set(Object.values(bins)).size === 1) return first;
  return bins[unscoped] === undefined ? null : unscoped;
}

async function directNpxStartFor(
  launch: ResolvedLaunch,
  name: string,
  version: string,
  args: readonly string[],
  log: PinoLogger,
  acquisition: RegistryAcquisitionOptions | undefined,
): Promise<DirectNpxStart | null> {
  if (process.platform === 'win32') return null;
  const spec = `${name}@${version}`;
  const lookupStartedAt = performance.now();
  const cache = await launchNpmCacheDir(
    launch,
    spec,
    acquisition?.reacquire === true,
    log,
    acquisition?.installedOnly !== true,
  );
  acquisition?.onNpmCacheLookup?.(performance.now() - lookupStartedAt, cache !== null);
  if (cache === null) return null;
  const entry = npxEntryDir(cache, spec);
  const modules = join(entry, 'node_modules');
  let manifest: z.infer<typeof installedNpxManifest>;
  try {
    const entryManifest = npxEntryManifest.safeParse(
      JSON.parse(await readFile(join(entry, 'package.json'), 'utf8')),
    );
    if (!entryManifest.success || !entryManifest.data._npx.packages.includes(spec)) return null;
    const parsed = installedNpxManifest.safeParse(
      JSON.parse(await readFile(join(modules, name, 'package.json'), 'utf8')),
    );
    if (!parsed.success) return null;
    manifest = parsed.data;
  } catch {
    return null;
  }
  if (manifest.name !== name || manifest.version !== version) return null;
  const binName = npxBinName(manifest);
  if (binName === null || basename(binName) !== binName) return null;
  const binDir = join(modules, '.bin');
  const bin = join(binDir, binName);
  return (await isExecutableFile(bin)) ? { bin, binDir, args: [...args] } : null;
}

async function installedNpxLaunch(
  launch: ResolvedLaunch,
  name: string,
  version: string,
  agentArgs: readonly string[],
  log: PinoLogger,
  acquisition: RegistryAcquisitionOptions | undefined,
): Promise<ResolvedLaunch> {
  const args = [...NPX_REFUSE_INSTALL, `${name}@${version}`, ...agentArgs];
  if (launch.kind !== 'npx') return { ...launch, args };
  const directStart = await directNpxStartFor(launch, name, version, agentArgs, log, acquisition);
  return directStart === null ? { ...launch, args } : { ...launch, args, directStart };
}

export function directNpxLaunch(
  launch: ResolvedLaunch & { kind: 'npx' },
  directStart: DirectNpxStart,
): ResolvedLaunch & { kind: 'npx' } {
  const env: Record<string, string> = {
    ...launch.env,
    npm_config_loglevel: 'error',
    npm_config_yes: '',
  };
  env[pathKey(env)] = prependPath(directStart.binDir, envPath(env));
  return {
    cmd: directStart.bin,
    args: [...directStart.args],
    env,
    kind: 'npx',
    pathFromOverlay: launch.pathFromOverlay,
  };
}

const npmPackedPackage = z.object({
  name: z.string(),
  version: z.string().regex(STABLE_VERSION),
});
export const npmPackResult = z
  .union([
    z.array(npmPackedPackage),
    z.record(z.string(), npmPackedPackage).transform((packages) => Object.values(packages)),
  ])
  .pipe(z.tuple([npmPackedPackage]));

function stableVersionAtMost(version: string, ceiling: string): boolean {
  const upper = ceiling.split('.').map(BigInt);
  for (const [i, part] of version.split('.').map(BigInt).entries()) {
    if (part !== upper[i]) return part < upper[i];
  }
  return true;
}

function datedNpmRefusal(detail: string): boolean {
  return /\bETARGET\b/.test(detail) && /with a date before/.test(detail);
}

export function packageAcquisitionFailure(
  launch: ResolvedLaunch,
  detail: string,
  cause?: unknown,
): AgentLaunchError | null {
  const npmRefusal = launch.kind === 'npx' && datedNpmRefusal(detail);
  const uvRefusal =
    launch.kind === 'uvx' &&
    /No solution found when resolving tool dependencies/.test(detail) &&
    /filtered by `exclude-newer`/.test(detail);
  if (!npmRefusal && !uvRefusal) return null;
  return new AgentLaunchError(
    'install-failed',
    "No allowed release is available under your package manager's release-date policy. Try again after an allowed release becomes available.",
    { cause, machineDetail: detail, installReason: 'release-too-new' },
  );
}

const NPM_ERROR_CODE = /^npm (?:error|ERR!) code (\S+)/m;

const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EAI_FAIL',
  'FETCH_ERROR',
  'ERR_SOCKET_TIMEOUT',
  'ECONNECTIONTIMEOUT',
  'EIDLETIMEOUT',
  'ERESPONSETIMEOUT',
  'ETRANSFERTIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const STORAGE_ERROR_CODES: ReadonlySet<string> = new Set([
  'EACCES',
  'EPERM',
  'ENOSPC',
  'EROFS',
  'EDQUOT',
]);

function npmFailureReason(detail: string): ThreadInstallFailureReason {
  const code = NPM_ERROR_CODE.exec(stripVTControlCharacters(detail))?.[1];
  if (code === undefined) return 'installer-error';
  if (NETWORK_ERROR_CODES.has(code)) return 'download-failed';
  if (STORAGE_ERROR_CODES.has(code)) return 'disk-or-permission';
  if (code === 'E404' || code === 'ETARGET' || code === 'ENOVERSIONS') return 'package-unavailable';
  if (code === 'EINTEGRITY') return 'checksum-mismatch';
  return 'installer-error';
}

function causeHasCode(err: unknown, codes: ReadonlySet<string>): boolean {
  for (let cause = err; cause instanceof Error; cause = cause.cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code !== undefined && codes.has(code)) return true;
  }
  return false;
}

function isStorageFailure(err: unknown): boolean {
  return causeHasCode(err, STORAGE_ERROR_CODES);
}

export function downloadFailureReason(err: unknown): ThreadInstallFailureReason | null {
  if (isStorageFailure(err)) return 'disk-or-permission';
  if (causeHasCode(err, NETWORK_ERROR_CODES)) return 'download-failed';
  return null;
}

const NPM_ENOENT_PATH_LINES: readonly RegExp[] = [
  /^npm (?:error|ERR!) path (.+?)\s*$/m,
  /ENOENT: no such file or directory, open '([^'\n]+)'/,
];

const NPX_CACHE_PACKAGE_JSON =
  /^((?:[A-Za-z]:)?[\\/](?:.*[\\/])?_npx[\\/][0-9a-f]{8,64})[\\/]package\.json$/i;

const PARENT_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

export function staleNpxCacheEntry(detail: string): NpxCacheEntry | null {
  if (!/\bENOENT\b/.test(detail)) return null;
  for (const pattern of NPM_ENOENT_PATH_LINES) {
    const path = pattern.exec(detail)?.[1];
    const entry = path === undefined ? undefined : NPX_CACHE_PACKAGE_JSON.exec(path)?.[1];
    if (entry !== undefined && !PARENT_SEGMENT.test(entry)) return entry as NpxCacheEntry;
  }
  return null;
}

export function npxInstallRefused(detail: string): boolean {
  return /^npm (?:error|ERR!) npx canceled due to missing packages and no YES option: /m.test(
    stripVTControlCharacters(detail),
  );
}

function refusesNpxInstall(args: readonly string[]): boolean {
  return NPX_REFUSE_INSTALL.every((flag, index) => args[index] === flag);
}

export function allowNpxInstall(args: readonly string[]): string[] {
  return refusesNpxInstall(args) ? ['-y', ...args.slice(NPX_REFUSE_INSTALL.length)] : [...args];
}

export function refusedNpxPackage(args: readonly string[]): string | undefined {
  return refusesNpxInstall(args) ? args[NPX_REFUSE_INSTALL.length] : undefined;
}

async function npmCommand(launch: ResolvedLaunch): Promise<string | null> {
  let npx = launch.cmd;
  if (!isPathQualified(npx)) {
    if (process.platform === 'win32') npx = resolveWindowsCommand(npx, envPath(launch.env));
    else {
      for (const dir of (envPath(launch.env) ?? '').split(delimiter)) {
        if (dir !== '' && (await isExecutableFile(join(dir, npx)))) {
          npx = join(dir, npx);
          break;
        }
      }
    }
  }
  if (!isPathQualified(npx))
    throw new AgentLaunchError(
      'install-failed',
      'Could not locate npm for the selected agent runtime.',
      { installReason: 'runtime-unavailable' },
    );
  const npm = join(dirname(npx), basename(npx).replace(/^npx/i, 'npm'));
  return (await isExecutableFile(npm)) ? npm : null;
}

async function probeNpmPackage(
  launch: ResolvedLaunch,
  descriptor: string,
  cmd: string,
): Promise<{ code: number | null; stdout: string; detail: string }> {
  const child = spawnAcpAgent({
    ...launch,
    kind: 'npx',
    cmd,
    args: ['pack', descriptor, '--dry-run', '--ignore-scripts', '--json'],
  });
  let stdout = '';
  let stderr = '';
  let size = 0;
  let failure: { message: string; installReason: ThreadInstallFailureReason } | undefined;
  const stop = (message: string, installReason: ThreadInstallFailureReason): void => {
    if (failure !== undefined) return;
    failure = { message, installReason };
    void terminateAgentTree(child, { graceMs: 100 });
  };
  const timer = setTimeout(() => stop('npm package acquisition timed out.', 'timed-out'), 30_000);
  timer.unref();
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    size += Buffer.byteLength(chunk);
    if (size > 16 * 1024 * 1024)
      stop('npm package acquisition output exceeded its limit.', 'installer-error');
    else stdout += chunk;
  });
  const stderrCapture = createDiagnosticStderrCapture((line) => {
    stderr = `${stderr}${line}\n`.slice(-ACQUISITION_DETAIL_MAX_CHARS);
  });
  child.stderr?.on('end', stderrCapture.end);
  child.stderr?.on('data', (chunk: string) => {
    size += Buffer.byteLength(chunk);
    stderrCapture.write(chunk);
    if (size > 16 * 1024 * 1024)
      stop('npm package acquisition output exceeded its limit.', 'installer-error');
  });
  child.once('error', (err) => {
    failure = { message: err.message, installReason: 'installer-error' };
  });
  try {
    const code = await new Promise<number | null>((resolvePromise) =>
      child.once('close', resolvePromise),
    );
    const detail = `${stdout}\n${stderr}`.trim();
    if (failure !== undefined)
      throw new AgentLaunchError('install-failed', failure.message, {
        machineDetail: detail,
        installReason: failure.installReason,
      });
    return { code, stdout, detail };
  } finally {
    clearTimeout(timer);
    await terminateAgentTree(child, { graceMs: 100 });
  }
}

export const ACQUISITION_FRESHNESS_MS = 60 * 60 * 1000;

type HeldNpmPackage = {
  acquired: string;
  outcome: ProbedNpmOutcome;
  probedAt: number;
};

type AcquiredNpmPackage =
  | { state: 'probing'; probe: Promise<NpmPackageResolution> }
  | ({ state: 'held' } & HeldNpmPackage)
  | ({ state: 'revalidating'; probe: Promise<NpmPackageResolution> } & HeldNpmPackage);

const acquiredNpmPackages = new Map<string, AcquiredNpmPackage>();

type InstalledNpmPackage = { state: 'installing'; install: Promise<void> } | { state: 'installed' };

const installedNpmPackages = new Map<string, InstalledNpmPackage>();

export function resetAcquisitionCache(): void {
  acquiredNpmPackages.clear();
  installedNpmPackages.clear();
  resetAgentUpdates();
  npmCacheRoots.clear();
  failedLaunchNpmCacheLookups.clear();
}

function sortedLaunchEnv(launch: ResolvedLaunch): [string, string][] {
  return Object.entries(launch.env).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}

const NPX_INSTALLED_RECORD = 'npx-installed.json';
const NPX_LAST_INSTALLED_RECORD = 'npx-last-installed.json';

const NPM_RUN_CONFIG = new Set([
  'npm_config_call',
  'npm_config_global_prefix',
  'npm_config_globalconfig',
  'npm_config_init_module',
  'npm_config_local_prefix',
  'npm_config_node_gyp',
  'npm_config_npm_version',
  'npm_config_prefix',
  'npm_config_user_agent',
]);

type NpmConfigScope = 'install' | 'whole';

function npmConfigEnv(launch: ResolvedLaunch, scope: NpmConfigScope): [string, string][] {
  return sortedLaunchEnv(launch).filter(([key]) => {
    const name = key.toLowerCase();
    return name.startsWith('npm_config_') && (scope === 'whole' || !NPM_RUN_CONFIG.has(name));
  });
}

function npmInstaller(launch: ResolvedLaunch): string | { managed: 'node' } {
  return launch.kind === 'npx' && launch.managedNode === true ? { managed: 'node' } : launch.cmd;
}

type RecordKeyShape = {
  readonly installer: string | { managed: 'node' };
  readonly scope: NpmConfigScope;
};

function currentRecordKeyShape(launch: ResolvedLaunch): RecordKeyShape {
  return { installer: npmInstaller(launch), scope: 'install' };
}

function earlierRecordKeyShapes(launch: ResolvedLaunch): RecordKeyShape[] {
  return [
    { installer: launch.cmd, scope: 'install' },
    { installer: npmInstaller(launch), scope: 'whole' },
    { installer: launch.cmd, scope: 'whole' },
  ];
}

function npxInstalledKey(
  launch: ResolvedLaunch,
  acquired: string,
  { installer, scope }: RecordKeyShape = currentRecordKeyShape(launch),
): string {
  return createHash('sha256')
    .update(JSON.stringify([installer, npmConfigEnv(launch, scope), acquired]))
    .digest('hex');
}

const UNREADABLE_NPX_RECORD = Symbol('unreadable npx record');

async function readNpxRecordForUpdate(
  record: string,
  log: PinoLogger,
): Promise<unknown | typeof UNREADABLE_NPX_RECORD> {
  let text: string;
  try {
    text = await readFile(record, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    log.warn(
      { err, record: basename(record) },
      '[acp-launch] could not read the agent install record, so it was left unchanged',
    );
    return UNREADABLE_NPX_RECORD;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function npxInstalledKeys(parsed: unknown): Set<string> {
  return new Set(
    Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === 'string') : [],
  );
}

async function readNpxInstalled(record: string): Promise<Set<string>> {
  try {
    return npxInstalledKeys(JSON.parse(await readFile(record, 'utf8')));
  } catch {
    return new Set();
  }
}

function rememberNpxInstalled(record: string, key: string, log: PinoLogger): Promise<boolean> {
  return serializeNpxRecordUpdate(record, async () => {
    const parsed = await readNpxRecordForUpdate(record, log);
    if (parsed === UNREADABLE_NPX_RECORD) return false;
    const keys = npxInstalledKeys(parsed);
    if (keys.has(key)) return true;
    keys.add(key);
    return writeNpxRecord(record, [...keys], log);
  });
}

const npxLastInstalled = z.record(z.string(), z.string().regex(STABLE_VERSION));

function npxPackageKey(
  launch: ResolvedLaunch,
  name: string,
  { installer, scope }: RecordKeyShape = currentRecordKeyShape(launch),
): string {
  return createHash('sha256')
    .update(JSON.stringify(['last-installed', installer, npmConfigEnv(launch, scope), name]))
    .digest('hex');
}

function npxLastInstalledVersions(parsed: unknown): Record<string, string> {
  const versions = npxLastInstalled.safeParse(parsed);
  return versions.success ? versions.data : {};
}

async function readNpxLastInstalled(record: string): Promise<Record<string, string>> {
  try {
    return npxLastInstalledVersions(JSON.parse(await readFile(record, 'utf8')));
  } catch {
    return {};
  }
}

function updateNpxLastInstalled(
  record: string,
  update: (versions: Record<string, string>) => Record<string, string> | null,
  log: PinoLogger,
): Promise<boolean> {
  return serializeNpxRecordUpdate(record, async () => {
    const parsed = await readNpxRecordForUpdate(record, log);
    if (parsed === UNREADABLE_NPX_RECORD) return false;
    const next = update(npxLastInstalledVersions(parsed));
    return next === null || writeNpxRecord(record, next, log);
  });
}

function rememberNpxLastInstalled(
  record: string,
  packageKey: string,
  version: string,
  log: PinoLogger,
  { keepNewer = false }: { readonly keepNewer?: boolean } = {},
): Promise<boolean> {
  return updateNpxLastInstalled(
    record,
    (versions) => {
      const recorded = versions[packageKey];
      if (recorded === version) return null;
      if (keepNewer && recorded !== undefined && !stableVersionAtMost(recorded, version))
        return null;
      return { ...versions, [packageKey]: version };
    },
    log,
  );
}

async function promoteNpxLastInstalled(
  record: string,
  packageKey: string,
  version: string,
  log: PinoLogger,
): Promise<string> {
  let started = version;
  await updateNpxLastInstalled(
    record,
    (versions) => {
      const recorded = versions[packageKey];
      if (recorded === undefined) return { ...versions, [packageKey]: version };
      started = recorded;
      return null;
    },
    log,
  );
  return started;
}

const serializeNpxRecordUpdate = createKeyedSerializer();

async function writeNpxRecord(record: string, content: unknown, log: PinoLogger): Promise<boolean> {
  const tmp = `${record}.${process.pid}-${randomUUID()}.tmp`;
  try {
    await tracedMkdir(dirname(record), {
      recursive: true,
      mode: cloudStateDirectoryMode(dirname(record)),
    });
    await tracedWriteFile(tmp, JSON.stringify(content));
    await tracedRename(tmp, record);
    return true;
  } catch (err) {
    log.warn(
      { err, record: basename(record) },
      '[acp-launch] could not record the installed agent package',
    );
    await tracedRm(tmp, { force: true }).catch(() => {});
    return false;
  }
}

function acquisitionKey(launch: ResolvedLaunch, name: string, ceiling: string): string {
  return JSON.stringify([launch.cmd, sortedLaunchEnv(launch), name, ceiling]);
}

function ensureNpmPackageInstalled(
  launch: ResolvedLaunch,
  acquired: string,
  log: PinoLogger,
  acquisition: RegistryAcquisitionOptions,
  nativeSpec?: string,
): Promise<void> {
  const key = JSON.stringify([launch.cmd, sortedLaunchEnv(launch), acquired, nativeSpec]);
  const cached = installedNpmPackages.get(key);
  if (cached?.state === 'installing') {
    acquisition.onAcquiring?.();
    return cached.install;
  }
  if (cached?.state === 'installed' && acquisition.reacquire !== true) return Promise.resolve();
  acquisition.onAcquiring?.();
  const install = installNpmPackage(launch, acquired, log, nativeSpec);
  const entry: InstalledNpmPackage = { state: 'installing', install };
  installedNpmPackages.set(key, entry);
  const replace = (next: InstalledNpmPackage | null): void => {
    if (installedNpmPackages.get(key) !== entry) return;
    if (next === null) installedNpmPackages.delete(key);
    else installedNpmPackages.set(key, next);
  };
  void install.then(
    () => replace({ state: 'installed' }),
    () => replace(null),
  );
  return install;
}

async function installNpmPackage(
  launch: ResolvedLaunch,
  acquired: string,
  log: PinoLogger,
  nativeSpec?: string,
): Promise<void> {
  const startedAt = Date.now();
  const packages = nativeSpec === undefined ? [acquired] : [acquired, nativeSpec];
  const installLaunch = {
    ...launch,
    kind: 'npx' as const,
    args: ['--yes', ...packages.map((spec) => `--package=${spec}`), '--call=exit 0'],
  };
  let stderr = '';
  let rawStderr = '';
  const stderrCapture = createDiagnosticStderrCapture(
    (line) => {
      stderr = `${stderr}${line}\n`.slice(-ACQUISITION_DETAIL_MAX_CHARS);
    },
    (rawLine) => {
      rawStderr = `${rawStderr}${rawLine}\n`.slice(-ACQUISITION_DETAIL_MAX_CHARS);
    },
  );
  const npxEntry = await libnpmexecInstallDir(launch, packages.join('\n'));
  const { code, signal, spawnFailure, stopped } =
    process.platform === 'win32'
      ? await runPipedInstall(installLaunch, acquired, stderrCapture, log, npxEntry)
      : await runFileBackedInstall(installLaunch, acquired, stderrCapture, log, npxEntry);
  if (spawnFailure === undefined && code === 0) {
    log.info(
      { package: acquired, elapsedMs: Date.now() - startedAt },
      '[acp-launch] agent package installed',
    );
    return;
  }
  const detail = `${stderr}${spawnFailure ?? ''}`.trim() || (signal ?? `exit code ${code}`);
  if (stopped !== null) {
    const cleanup = await removeStoppedNpxInstall(npxEntry, acquired, log);
    const stop =
      stopped === 'stalled'
        ? `Installing ${acquired} made no progress for ${NPM_PACKAGE_INSTALL_STALL_MS / 60_000} minutes.`
        : `Installing ${acquired} did not finish within ${NPM_PACKAGE_INSTALL_CEILING_MS / 60_000} minutes.`;
    throw new AgentLaunchError('install-failed', `${stop}${leftoverNpxEntryNote(cleanup)}`, {
      machineDetail: detail,
      installReason: 'timed-out',
    });
  }
  const npxCacheEntry = staleNpxCacheEntry(rawStderr) ?? undefined;
  if (npxCacheEntry === undefined) {
    const refusal = spawnFailure === undefined ? packageAcquisitionFailure(launch, detail) : null;
    if (refusal !== null) throw refusal;
  }
  throw new AgentLaunchError('install-failed', `Could not install ${acquired}.`, {
    machineDetail: detail,
    npxCacheEntry,
    installReason: spawnFailure === undefined ? npmFailureReason(detail) : 'installer-error',
  });
}

const BUNDLED_CLAUDE_CLI_WARM_TIMEOUT_MS = 60_000;
const BUNDLED_CLAUDE_CLI_STOP_WAIT_MS = 5_000;
const CLAUDE_AGENT_SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';

const CLAUDE_ADAPTER = '@agentclientprotocol/claude-agent-acp';
const CLAUDE_BIN = 'claude-agent-acp';
const WINDOWS_CLAUDE_RUNTIME = '@anthropic-ai/claude-agent-sdk-win32-x64';

async function present(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    (err: unknown) => {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return false;
      throw err;
    },
  );
}

async function packageInEntry(from: string, name: string, entry: string): Promise<string | null> {
  for (const dir of createRequire(from).resolve.paths(name) ?? []) {
    if (!isWithin(entry, dir)) break;
    const candidate = join(dir, name);
    if (await present(candidate)) {
      if ((await realpath(candidate)) !== candidate)
        throw new Error('Unsupported linked npm installation');
      return candidate;
    }
  }
  return null;
}

const claudeSdkManifest = z.object({
  name: z.literal(CLAUDE_AGENT_SDK_PACKAGE),
  version: z.string(),
  optionalDependencies: z.object({ [WINDOWS_CLAUDE_RUNTIME]: z.string().regex(STABLE_VERSION) }),
});

type WindowsClaudeRuntimeUninspected =
  | 'npm-cache-unlocated'
  | 'npx-entry-linked'
  | 'npx-entry-packages'
  | 'adapter-shape'
  | 'sdk-not-found'
  | 'paired-entry-absent'
  | 'paired-runtime-mismatch'
  | 'runtime-inspection-error';

type WindowsClaudeRuntimeInspection =
  | { state: 'complete'; sdkVersion: string }
  | { state: 'incomplete'; entry: string; nativeSpec: string; sdkVersion: string }
  | { state: 'uninspected'; reason: WindowsClaudeRuntimeUninspected; err?: unknown };

async function missingWindowsClaudeRuntime(
  launch: ResolvedLaunch,
  spec: string,
  cacheDir?: string,
  pairedRuntime?: string,
): Promise<WindowsClaudeRuntimeInspection> {
  const uninspected = (reason: WindowsClaudeRuntimeUninspected) =>
    ({ state: 'uninspected', reason }) as const;
  try {
    const lookup =
      cacheDir === undefined
        ? await npmCacheRoot(launch)
        : { located: true as const, dir: cacheDir };
    if (!lookup.located) return uninspected('npm-cache-unlocated');
    const packages = pairedRuntime === undefined ? [spec] : [spec, pairedRuntime];
    const requestedEntry = npxEntryDir(await realpath(lookup.dir), packages.join('\n'));
    if (pairedRuntime !== undefined && !(await present(requestedEntry)))
      return uninspected('paired-entry-absent');
    const entry = await realpath(requestedEntry);
    if (entry !== requestedEntry) return uninspected('npx-entry-linked');
    const marker = npxEntryManifest.parse(
      JSON.parse(await readFile(join(entry, 'package.json'), 'utf8')),
    );
    if (
      marker._npx.packages.length !== packages.length ||
      !packages.every((pkg) => marker._npx.packages.includes(pkg))
    )
      return uninspected('npx-entry-packages');
    const modules = join(entry, 'node_modules');
    const adapter = join(modules, CLAUDE_ADAPTER);
    if (
      (await realpath(adapter)) !== adapter ||
      !(await stat(join(modules, '.bin', `${CLAUDE_BIN}.cmd`))).isFile()
    )
      return uninspected('adapter-shape');
    const manifest = installedNpxManifest.parse(
      JSON.parse(await readFile(join(adapter, 'package.json'), 'utf8')),
    );
    if (
      manifest.name !== CLAUDE_ADAPTER ||
      spec !== `${manifest.name}@${manifest.version}` ||
      npxBinName(manifest) !== CLAUDE_BIN
    )
      return uninspected('adapter-shape');
    const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[CLAUDE_BIN];
    if (!bin) return uninspected('adapter-shape');
    const source = resolve(adapter, bin);
    if (!isWithin(adapter, source) || (await realpath(source)) !== source)
      return uninspected('adapter-shape');
    const sdk = await packageInEntry(source, CLAUDE_AGENT_SDK_PACKAGE, entry);
    if (sdk === null) return uninspected('sdk-not-found');
    const sdkJson = join(sdk, 'package.json');
    const declared = claudeSdkManifest.parse(JSON.parse(await readFile(sdkJson, 'utf8')));
    const nativeSpec = `${WINDOWS_CLAUDE_RUNTIME}@${declared.optionalDependencies[WINDOWS_CLAUDE_RUNTIME]}`;
    const native = await packageInEntry(sdkJson, WINDOWS_CLAUDE_RUNTIME, entry);
    if (native !== null && (await present(join(native, 'claude.exe')))) {
      if (pairedRuntime !== undefined) {
        const manifest = installedNpxManifest.parse(
          JSON.parse(await readFile(join(native, 'package.json'), 'utf8')),
        );
        if (
          pairedRuntime !== nativeSpec ||
          `${manifest.name}@${manifest.version}` !== nativeSpec ||
          !(await lstat(join(native, 'claude.exe'))).isFile()
        )
          return uninspected('paired-runtime-mismatch');
      }
      return { state: 'complete', sdkVersion: declared.version };
    }
    return {
      state: 'incomplete',
      entry,
      nativeSpec,
      sdkVersion: declared.version,
    };
  } catch (err) {
    return { state: 'uninspected', reason: 'runtime-inspection-error', err };
  }
}

type WindowsClaudeNpmPolicyUnknown =
  | 'npm-not-found'
  | 'npm-differs-from-installer'
  | 'npm-config-incomplete'
  | 'npm-config-exit'
  | 'npm-config-warning'
  | 'npm-config-unrecognized'
  | 'isolated-cwd-changed'
  | 'adapter-outside-npx-cache'
  | 'npx-entry-changed'
  | 'npm-policy-error';

type WindowsClaudeNpmPolicy =
  | { policy: 'allowed'; sdkVersion: string }
  | { policy: 'omitted' }
  | {
      policy: 'unknown';
      reason: WindowsClaudeNpmPolicyUnknown | WindowsClaudeRuntimeUninspected;
      err?: unknown;
    };

async function windowsClaudeNpmPolicy(
  launch: ResolvedLaunch,
  spec: string,
  tree: NonNullable<Extract<ResolvedLaunch, { kind: 'npx' }>['incompleteClaude']>,
): Promise<WindowsClaudeNpmPolicy> {
  const unknown = (reason: WindowsClaudeNpmPolicyUnknown) =>
    ({ policy: 'unknown', reason }) as const;
  try {
    const npm = await npmCommand(launch);
    if (npm === null) return unknown('npm-not-found');
    if (
      npm !== (await npmCommand(tree.installer)) ||
      JSON.stringify(npmConfigEnv(launch, 'whole')) !==
        JSON.stringify(npmConfigEnv(tree.installer, 'whole'))
    )
      return unknown('npm-differs-from-installer');
    const child = spawnAcpAgent({
      ...launch,
      kind: 'npx',
      cmd: npm,
      args: [
        'config',
        'get',
        'omit',
        'include',
        'optional',
        'cache',
        'prefix',
        'package',
        'script-shell',
        '--loglevel=verbose',
      ],
    });
    child.stdin?.end();
    let stdout = '';
    let stderr = '';
    let incomplete = false;
    const capture = (text: string) => {
      if (text.length > ACQUISITION_DETAIL_MAX_CHARS * 4) incomplete = true;
      return text.slice(0, ACQUISITION_DETAIL_MAX_CHARS * 4);
    };
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout = capture(stdout + chunk);
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = capture(stderr + chunk);
    });
    child.on('error', () => {
      incomplete = true;
    });
    const timer = setTimeout(() => {
      incomplete = true;
      void terminateAgentTree(child, { graceMs: 100 });
    }, NPM_CONFIG_READ_TIMEOUT_MS);
    timer.unref();
    const code = await new Promise<number | null>((done) => child.once('close', done));
    clearTimeout(timer);
    if (incomplete) return unknown('npm-config-incomplete');
    if (code !== 0) return unknown('npm-config-exit');
    if (/error loading .* config|invalid config|ignoring workspace config/i.test(stderr))
      return unknown('npm-config-warning');
    const rows =
      /^omit=([^\r\n]*)\r?\ninclude=([^\r\n]*)\r?\noptional=(null|true|false)\r?\ncache=([^\r\n]+)\r?\nprefix=([^\r\n]+)\r?\npackage=\r?\nscript-shell=null$/.exec(
        stdout.trimEnd(),
      );
    if (rows === null) return unknown('npm-config-unrecognized');
    const [, omit, include, optional, cache, prefix] = rows;
    if (!isAbsolute(cache) || !isAbsolute(prefix)) return unknown('npm-config-unrecognized');
    const types = [omit, include].flatMap((list) => (list === '' ? [] : list.split(',')));
    if (!types.every((type) => ['dev', 'prod', 'optional', 'peer'].includes(type)))
      return unknown('npm-config-unrecognized');
    const isolated = acpNpxIsolatedCwd();
    const isolatedFiles = await readdir(isolated);
    if (isolatedFiles.some((file) => file !== 'package.json' && file !== '.npmrc'))
      return unknown('isolated-cwd-changed');
    const marker = z
      .object({
        name: z.literal(ACP_NPX_ISOLATED_MARKER.name),
        version: z.literal(ACP_NPX_ISOLATED_MARKER.version),
        private: z.literal(ACP_NPX_ISOLATED_MARKER.private),
      })
      .strict();
    if (
      !marker.safeParse(JSON.parse(await readFile(join(isolated, 'package.json'), 'utf8'))).success
    )
      return unknown('isolated-cwd-changed');
    if (
      (await present(join(prefix, 'node_modules', CLAUDE_ADAPTER))) ||
      (await present(join(prefix, CLAUDE_BIN))) ||
      (await present(join(prefix, spec)))
    )
      return unknown('adapter-outside-npx-cache');
    for (let dir = isolated; ; dir = dirname(dir)) {
      if (await present(join(dir, 'node_modules', '.bin', spec)))
        return unknown('adapter-outside-npx-cache');
      if (dirname(dir) === dir) break;
    }
    const current = await missingWindowsClaudeRuntime(launch, spec, cache);
    if (current.state === 'uninspected')
      return { policy: 'unknown', reason: current.reason, err: current.err };
    if (
      current.state !== 'incomplete' ||
      current.nativeSpec !== tree.nativeSpec ||
      current.entry !== tree.entry
    )
      return unknown('npx-entry-changed');
    if (
      !include.split(',').includes('optional') &&
      optional !== 'true' &&
      (omit.split(',').includes('optional') || optional === 'false')
    )
      return { policy: 'omitted' };
    return { policy: 'allowed', sdkVersion: current.sdkVersion };
  } catch (err) {
    return { policy: 'unknown', reason: 'npm-policy-error', err };
  }
}

const missingWindowsRuntimeError = z.object({
  data: z.object({
    details: z.literal(
      'Claude native binary not found for win32-x64. Reinstall @anthropic-ai/claude-agent-sdk without --omit=optional, or set CLAUDE_CODE_EXECUTABLE.',
    ),
  }),
});

function pairedWindowsClaudeLaunch(
  launch: Extract<ResolvedLaunch, { kind: 'npx' }>,
  spec: string,
  nativeSpec: string,
): ResolvedLaunch {
  return {
    ...launch,
    directStart: undefined,
    args: [
      ...NPX_REFUSE_INSTALL,
      `--package=${spec}`,
      `--package=${nativeSpec}`,
      CLAUDE_BIN,
      ...launch.args.slice(NPX_REFUSE_INSTALL.length + 1),
    ],
  };
}

export async function reuseWindowsClaudeLaunch(
  launch: Extract<ResolvedLaunch, { kind: 'npx' }>,
  threadId: string,
  log: PinoLogger,
): Promise<ResolvedLaunch> {
  const tree = launch.incompleteClaude;
  const spec = refusedNpxPackage(launch.args);
  if (
    !tree?.recorded ||
    !spec?.startsWith(`${CLAUDE_ADAPTER}@`) ||
    launch.env.CLAUDE_CODE_EXECUTABLE
  )
    return launch;
  const paired = await missingWindowsClaudeRuntime(
    launch,
    spec,
    dirname(dirname(tree.entry)),
    tree.nativeSpec,
  );
  if (paired.state !== 'complete') {
    if (paired.state === 'uninspected' && paired.reason !== 'paired-entry-absent')
      log.warn(
        { err: paired.err, threadId, package: spec, reason: paired.reason },
        '[acp-launch] could not verify the installed Windows Claude runtime pair',
      );
    return launch;
  }
  const policy = await windowsClaudeNpmPolicy(launch, spec, tree);
  if (policy.policy !== 'allowed' || policy.sdkVersion !== paired.sdkVersion) return launch;
  return pairedWindowsClaudeLaunch(launch, spec, tree.nativeSpec);
}

export async function recoverWindowsClaudeLaunch(
  launch: ResolvedLaunch,
  error: unknown,
  threadId: string,
  log: PinoLogger,
  acquisition: RegistryAcquisitionOptions,
): Promise<ResolvedLaunch | 'omitted' | null> {
  const spec = refusedNpxPackage(launch.args);
  const decline = (
    reason: 'not-installed-command' | 'other-agent-error' | 'no-longer-wanted',
  ): null => {
    log.info(
      { threadId, package: spec, reason },
      '[acp-launch] did not repair the Windows Claude runtime; reporting the agent error',
    );
    return null;
  };
  if (
    launch.kind !== 'npx' ||
    launch.incompleteClaude === undefined ||
    !spec?.startsWith(`${CLAUDE_ADAPTER}@`)
  )
    return decline('not-installed-command');
  if (!missingWindowsRuntimeError.safeParse(error).success) return decline('other-agent-error');
  const { nativeSpec } = launch.incompleteClaude;
  const policy = await windowsClaudeNpmPolicy(launch, spec, launch.incompleteClaude);
  if (policy.policy === 'unknown') {
    log.warn(
      { err: policy.err, threadId, package: spec, reason: policy.reason },
      '[acp-launch] could not read the npm policy for the Windows Claude runtime; reporting the agent error',
    );
    return null;
  }
  if (acquisition.stillWanted?.() === false) return decline('no-longer-wanted');
  if (policy.policy === 'omitted') {
    log.info(
      { threadId, package: spec, runtime: nativeSpec },
      '[acp-launch] npm omits optional dependencies; did not install the Windows Claude runtime',
    );
    return 'omitted';
  }
  log.info(
    { threadId, package: spec, runtime: nativeSpec },
    '[acp-launch] installing the missing Windows Claude runtime beside the agent',
  );
  const installWaitStartedAt = performance.now();
  await ensureNpmPackageInstalled(
    launch.incompleteClaude.installer,
    spec,
    log,
    { ...acquisition, reacquire: true },
    nativeSpec,
  );
  acquisition.onInstallWaited?.(performance.now() - installWaitStartedAt);
  return pairedWindowsClaudeLaunch(launch, spec, nativeSpec);
}

type ClaudeCliRun =
  | { kind: 'exited'; code: number | null; signal: NodeJS.Signals | null; stderr: string }
  | { kind: 'timed-out' }
  | { kind: 'not-started'; reason: string };

let glibcRuntime: boolean | undefined;

function linuxRuntimeUsesGlibc(): boolean {
  glibcRuntime ??= reportsGlibcRuntime();
  return glibcRuntime;
}

function reportsGlibcRuntime(): boolean {
  const reporter: NodeJS.ProcessReport & { excludeNetwork?: boolean } = process.report;
  const excludeNetwork = reporter.excludeNetwork;
  reporter.excludeNetwork = true;
  let report: unknown;
  try {
    report = reporter.getReport();
  } finally {
    reporter.excludeNetwork = excludeNetwork;
  }
  if (typeof report !== 'object' || report === null || !('header' in report)) return false;
  const { header } = report;
  return (
    typeof header === 'object' &&
    header !== null &&
    'glibcVersionRuntime' in header &&
    typeof header.glibcVersionRuntime === 'string'
  );
}

function claudeCliPackageNames(): string[] {
  const base = `${CLAUDE_AGENT_SDK_PACKAGE}-${process.platform}-${process.arch}`;
  if (process.platform !== 'linux') return [base];
  return linuxRuntimeUsesGlibc() ? [base, `${base}-musl`] : [`${base}-musl`, base];
}

function installedPackageDir(fromDir: string, name: string, stopAt: string): string | null {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (isDir(candidate)) return candidate;
    if (dir === stopAt || dirname(dir) === dir) return null;
  }
}

async function bundledClaudeCli(npxEntryDir: string, adapterName: string): Promise<string | null> {
  const sdk = installedPackageDir(
    join(npxEntryDir, 'node_modules', adapterName),
    CLAUDE_AGENT_SDK_PACKAGE,
    npxEntryDir,
  );
  if (sdk === null) return null;
  for (const name of claudeCliPackageNames()) {
    const dir = installedPackageDir(sdk, name, npxEntryDir);
    if (dir === null) continue;
    const cli = join(dir, process.platform === 'win32' ? 'claude.exe' : 'claude');
    if (await isExecutableFile(cli)) return cli;
  }
  return null;
}

async function runClaudeCliOnce(cli: string, env: Record<string, string>): Promise<ClaudeCliRun> {
  let child: ChildProcess;
  try {
    child = spawn(cli, ['--version'], {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
  } catch (err) {
    return { kind: 'not-started', reason: err instanceof Error ? err.message : String(err) };
  }
  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    if (stderr.length < PROBE_OUTPUT_MAX) stderr += chunk;
  });
  const ended = new Promise<ClaudeCliRun>((resolveRun) => {
    child.once('error', (err) => resolveRun({ kind: 'not-started', reason: err.message }));
    child.once('close', (code, signal) => resolveRun({ kind: 'exited', code, signal, stderr }));
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timed-out'>((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout('timed-out'), BUNDLED_CLAUDE_CLI_WARM_TIMEOUT_MS);
    timer.unref?.();
  });
  const first = await Promise.race([ended, timedOut]);
  clearTimeout(timer);
  if (first !== 'timed-out') return first;
  await terminateAgentTree(child, {
    graceMs: 0,
    forceWaitMs: BUNDLED_CLAUDE_CLI_STOP_WAIT_MS,
  }).catch(() => false);
  return { kind: 'timed-out' };
}

function claudeCliRunFailure(run: Exclude<ClaudeCliRun, { kind: 'timed-out' }>): string {
  if (run.kind === 'not-started') return redactDiagnostic(run.reason).slice(0, PROBE_DETAIL_MAX);
  const status = run.signal ?? `exit code ${run.code}`;
  const firstLine = run.stderr
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '');
  return redactDiagnostic(firstLine === undefined ? status : `${status}: ${firstLine}`).slice(
    0,
    PROBE_DETAIL_MAX,
  );
}

const claudeCliWarmUps = new Map<string, Promise<void>>();

export async function claudeCliWarmUpsSettled(): Promise<void> {
  await Promise.all(claudeCliWarmUps.values());
}

function warmBundledClaudeCli(
  launch: ResolvedLaunch,
  adapterName: string,
  acquired: string,
  log: PinoLogger,
): Promise<void> {
  const key = JSON.stringify([launch.cmd, sortedLaunchEnv(launch), acquired]);
  const running = claudeCliWarmUps.get(key);
  if (running !== undefined) return running;
  const warmUp = runBundledClaudeCliWarmUp(launch, adapterName, acquired, log)
    .catch((err: unknown) => {
      log.warn(
        { err, package: acquired },
        '[acp-launch] could not start the bundled Claude CLI warm-up',
      );
    })
    .finally(() => claudeCliWarmUps.delete(key));
  claudeCliWarmUps.set(key, warmUp);
  return warmUp;
}

async function runBundledClaudeCliWarmUp(
  launch: ResolvedLaunch,
  adapterName: string,
  acquired: string,
  log: PinoLogger,
): Promise<void> {
  if ((launch.env.CLAUDE_CODE_EXECUTABLE ?? '') !== '') return;
  const entry = await libnpmexecInstallDir(launch, acquired);
  if (!entry.located) return;
  const cli = await bundledClaudeCli(entry.dir, adapterName);
  if (cli === null) return;
  const prefix = join(tmpdir(), 'ok-claude-cli-warm-');
  const configDir = await tracedMkdtemp(prefix);
  const startedAt = performance.now();
  const run = await runClaudeCliOnce(cli, { ...launch.env, CLAUDE_CONFIG_DIR: configDir });
  const context = { package: acquired, elapsedMs: Math.round(performance.now() - startedAt) };
  if (run.kind === 'exited' && run.code === 0) {
    log.info(context, '[acp-launch] bundled Claude CLI warmed');
  } else if (run.kind === 'timed-out') {
    log.warn(context, '[acp-launch] bundled Claude CLI warm-up timed out');
  } else {
    log.warn(
      { ...context, reason: claudeCliRunFailure(run) },
      '[acp-launch] bundled Claude CLI warm-up failed',
    );
  }
  await tracedRm(configDir, { recursive: true, force: true }, prefix).catch((err: unknown) => {
    log.warn(
      { err, package: acquired },
      '[acp-launch] could not remove the bundled Claude CLI warm-up folder',
    );
  });
}

const NPM_CONFIG_READ_TIMEOUT_MS = 30_000;

type NpxInstallDirLookup = { located: true; dir: string } | { located: false; reason: string };

type NpmCacheLookup =
  | { located: true; dir: string }
  | { located: false; reason: string; npmOutput: string };

const npmCacheRoots = new Map<string, Promise<NpmCacheLookup>>();

const failedLaunchNpmCacheLookups = new Set<string>();

function npxEntryDir(cache: string, spec: string): string {
  return join(cache, '_npx', createHash('sha512').update(spec).digest('hex').slice(0, 16));
}

function npmCacheKey(launch: ResolvedLaunch): string {
  return JSON.stringify([
    launch.cmd,
    envPath(launch.env) ?? '',
    launch.env.HOME ?? '',
    npmConfigEnv(launch, 'whole'),
  ]);
}

function npmCacheRoot(launch: ResolvedLaunch): Promise<NpmCacheLookup> {
  const key = npmCacheKey(launch);
  const known = npmCacheRoots.get(key);
  if (known !== undefined) return known;
  const lookup = readNpmCacheRoot(launch).catch(
    (err: unknown): NpmCacheLookup => ({
      located: false,
      reason: err instanceof Error ? err.message : String(err),
      npmOutput: '',
    }),
  );
  npmCacheRoots.set(key, lookup);
  void lookup.then((found) => {
    if (!found.located && npmCacheRoots.get(key) === lookup) npmCacheRoots.delete(key);
  });
  return lookup;
}

async function launchNpmCacheDir(
  launch: ResolvedLaunch,
  spec: string,
  reacquire: boolean,
  log: PinoLogger,
  rememberFailure: boolean,
): Promise<string | null> {
  const key = npmCacheKey(launch);
  if (reacquire) failedLaunchNpmCacheLookups.delete(key);
  if (failedLaunchNpmCacheLookups.has(key)) return null;
  const cache = await npmCacheRoot(launch);
  if (cache.located) return cache.dir;
  const reason = cache.npmOutput === '' ? cache.reason : `${cache.reason}: ${cache.npmOutput}`;
  if (!rememberFailure) {
    log.warn(
      { package: spec, reason },
      '[acp-launch] could not find the npm cache while preparing an installed agent; did not prepare it',
    );
    return null;
  }
  failedLaunchNpmCacheLookups.add(key);
  log.warn(
    { package: spec, reason },
    '[acp-launch] could not find the npm cache; starting the agent through npx',
  );
  return null;
}

async function npxEntryHolds(
  launch: ResolvedLaunch,
  name: string,
  version: string,
  log: PinoLogger,
): Promise<boolean> {
  const spec = `${name}@${version}`;
  const entry = await libnpmexecInstallDir(launch, spec);
  if (!entry.located) return false;
  const manifestPath = join(entry.dir, 'node_modules', name, 'package.json');
  let text: string;
  try {
    text = await readFile(manifestPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
      log.warn(
        { err, package: spec },
        '[acp-launch] could not read the installed agent package manifest',
      );
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    log.warn(
      { err, package: spec },
      '[acp-launch] the installed agent package manifest is not JSON',
    );
    return false;
  }
  const manifest = installedNpxManifest.safeParse(parsed);
  if (!manifest.success) {
    log.warn(
      {
        package: spec,
        issues: manifest.error.issues.map(
          ({ path, code }) => `${path.length === 0 ? '(manifest)' : path.join('.')}: ${code}`,
        ),
      },
      '[acp-launch] the installed agent package manifest has fields the launch cannot use',
    );
    return false;
  }
  if (manifest.data.version === version) return true;
  log.warn(
    { package: spec, installedVersion: manifest.data.version },
    '[acp-launch] the installed agent package manifest names another version',
  );
  return false;
}

async function libnpmexecInstallDir(
  launch: ResolvedLaunch,
  acquired: string,
): Promise<NpxInstallDirLookup> {
  const cache = await npmCacheRoot(launch);
  return cache.located ? { located: true, dir: npxEntryDir(cache.dir, acquired) } : cache;
}

async function readNpmCacheRoot(launch: ResolvedLaunch): Promise<NpmCacheLookup> {
  const npm = await npmCommand(launch).catch(() => null);
  if (npm === null) return { located: false, reason: 'no npm was found beside npx', npmOutput: '' };
  const child = spawnAcpAgent({
    ...launch,
    kind: 'npx',
    cmd: npm,
    args: ['config', 'get', 'cache'],
  });
  child.stdin?.end();
  let stderr = '';
  const stderrCapture = createDiagnosticStderrCapture((line) => {
    stderr = `${stderr}${line}\n`.slice(-ACQUISITION_DETAIL_MAX_CHARS);
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', stderrCapture.write);
  child.stderr?.on('end', stderrCapture.end);
  let stdout = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout = `${stdout}${chunk}`.slice(0, 4_096);
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void terminateAgentTree(child, { graceMs: 100 });
  }, NPM_CONFIG_READ_TIMEOUT_MS);
  timer.unref();
  const exit = await new Promise<{ code: number | null } | { spawnError: string }>(
    (resolveExit) => {
      child.once('error', (err) => resolveExit({ spawnError: err.message }));
      child.once('close', (code) => resolveExit({ code }));
    },
  );
  clearTimeout(timer);
  const npmOutput = stderr.trim();
  if (timedOut) {
    return {
      located: false,
      reason: `npm config get cache did not answer within ${NPM_CONFIG_READ_TIMEOUT_MS / 1000} seconds`,
      npmOutput,
    };
  }
  if ('spawnError' in exit) {
    return {
      located: false,
      reason: `npm config get cache could not start: ${exit.spawnError}`,
      npmOutput,
    };
  }
  if (exit.code !== 0) {
    return {
      located: false,
      reason: `npm config get cache exited with code ${exit.code}`,
      npmOutput,
    };
  }
  const cache = stdout.trim();
  if (!isAbsolute(cache)) {
    return {
      located: false,
      reason: 'npm config get cache did not print an absolute path',
      npmOutput,
    };
  }
  return { located: true, dir: cache };
}

type StoppedInstallCleanup =
  | { kind: 'removed' }
  | { kind: 'absent' }
  | { kind: 'unlocated'; reason: string }
  | { kind: 'failed'; dir: string; reason: string };

async function removeStoppedNpxInstall(
  entry: NpxInstallDirLookup,
  acquired: string,
  log: PinoLogger,
): Promise<StoppedInstallCleanup> {
  if (!entry.located) {
    log.warn(
      { package: acquired, reason: entry.reason },
      '[acp-launch] could not locate the npx cache entry of the stopped agent package install',
    );
    return { kind: 'unlocated', reason: entry.reason };
  }
  const exists = await stat(entry.dir).then(
    () => true,
    (err: unknown) => !isMissingPath(err),
  );
  if (!exists) {
    log.info(
      { package: acquired },
      '[acp-launch] the stopped install left no npx cache entry to remove',
    );
    return { kind: 'absent' };
  }
  return tracedRm(entry.dir, { recursive: true, force: true }).then(
    (): StoppedInstallCleanup => {
      log.info({ package: acquired }, '[acp-launch] removed the stopped install npx cache entry');
      return { kind: 'removed' };
    },
    (err: unknown): StoppedInstallCleanup => {
      log.warn(
        { err, package: acquired },
        '[acp-launch] could not remove the stopped install npx cache entry',
      );
      return {
        kind: 'failed',
        dir: entry.dir,
        reason: err instanceof Error ? err.message : String(err),
      };
    },
  );
}

function leftoverNpxEntryNote(cleanup: StoppedInstallCleanup): string {
  switch (cleanup.kind) {
    case 'removed':
    case 'absent':
      return '';
    case 'unlocated':
      return ` Its partial npx cache entry may remain because it could not be located (${cleanup.reason}).`;
    case 'failed':
      return ` Its partial npx cache entry may remain at ${cleanup.dir} (${cleanup.reason}); delete that directory if the next start fails.`;
  }
}

function isMissingPath(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function treeBytes(dir: string, isRoot: boolean): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (!isRoot && isMissingPath(err)) return 0;
    throw err;
  }
  let total = 0;
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await treeBytes(path, false);
    else if (entry.isFile()) {
      total += await stat(path).then(
        (file) => file.size,
        (err: unknown) => {
          if (isMissingPath(err)) return 0;
          throw err;
        },
      );
    }
  }
  return total;
}

type NpxEntryObservation =
  | { state: 'present'; bytes: number }
  | { state: 'absent' }
  | { state: 'unreadable'; reason: string };

async function observeNpxEntry(entry: string): Promise<NpxEntryObservation> {
  try {
    return { state: 'present', bytes: await treeBytes(entry, true) };
  } catch (err) {
    if (isMissingPath(err)) return { state: 'absent' };
    return { state: 'unreadable', reason: err instanceof Error ? err.message : String(err) };
  }
}

type InstallStop = 'stalled' | 'ceiling';

interface InstallExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnFailure: string | undefined;
  stopped: InstallStop | null;
}

type DiagnosticStderrCapture = ReturnType<typeof createDiagnosticStderrCapture>;

export const NPM_PACKAGE_INSTALL_STALL_MS = 10 * 60 * 1000;
export const NPM_PACKAGE_INSTALL_CEILING_MS = 30 * 60 * 1000;
export const NPM_PACKAGE_INSTALL_PROGRESS_POLL_MS = 60 * 1000;
const NPM_PACKAGE_INSTALL_STOP_GRACE_MS = 5_000;

function awaitInstallExit(
  child: ChildProcess,
  acquired: string,
  log: PinoLogger,
  npxEntry: NpxInstallDirLookup,
): Promise<InstallExit> {
  let spawnFailure: string | undefined;
  let stopped: InstallStop | null = null;
  child.once('spawn', () => {
    log.info({ package: acquired, installPid: child.pid }, '[acp-launch] installing agent package');
  });
  child.once('error', (err) => {
    spawnFailure = err.message;
  });
  let closed = false;
  let pollTimer: NodeJS.Timeout | undefined;
  const stop = (reason: InstallStop): void => {
    stopped = reason;
    clearTimeout(pollTimer);
    clearTimeout(ceilingTimer);
    log.warn(
      {
        package: acquired,
        installPid: child.pid,
        reason,
        stallMs: NPM_PACKAGE_INSTALL_STALL_MS,
        ceilingMs: NPM_PACKAGE_INSTALL_CEILING_MS,
      },
      '[acp-launch] stopping an agent package install that outlasted its bound',
    );
    void terminateAgentTree(child, { graceMs: NPM_PACKAGE_INSTALL_STOP_GRACE_MS });
  };
  let unobservableReported = false;
  const reportUnobservable = (reason: string): void => {
    if (unobservableReported) return;
    unobservableReported = true;
    log.warn(
      { package: acquired, reason, ceilingMs: NPM_PACKAGE_INSTALL_CEILING_MS },
      '[acp-launch] cannot observe agent package install progress; only the ceiling stops it while that lasts',
    );
  };
  let lastBytes: number | null = null;
  let unchangedMs = 0;
  const pollProgress = async (entry: string): Promise<void> => {
    const observation = await observeNpxEntry(entry);
    if (closed || stopped !== null) return;
    log.debug(
      {
        package: acquired,
        state: observation.state,
        bytes: observation.state === 'present' ? observation.bytes : null,
      },
      '[acp-launch] observed the agent package install npx cache entry',
    );
    if (observation.state === 'present') {
      if (lastBytes === observation.bytes) unchangedMs += NPM_PACKAGE_INSTALL_PROGRESS_POLL_MS;
      else {
        lastBytes = observation.bytes;
        unchangedMs = 0;
      }
      if (unchangedMs >= NPM_PACKAGE_INSTALL_STALL_MS) {
        stop('stalled');
        return;
      }
    } else {
      lastBytes = null;
      unchangedMs = 0;
      reportUnobservable(
        observation.state === 'absent'
          ? 'the npx cache entry does not exist'
          : `the npx cache entry could not be read: ${observation.reason}`,
      );
    }
    armPoll(entry);
  };
  const armPoll = (entry: string): void => {
    pollTimer = setTimeout(() => void pollProgress(entry), NPM_PACKAGE_INSTALL_PROGRESS_POLL_MS);
    pollTimer.unref();
  };
  if (npxEntry.located) armPoll(npxEntry.dir);
  else reportUnobservable(`the npx cache entry could not be located: ${npxEntry.reason}`);
  const ceilingTimer = setTimeout(() => stop('ceiling'), NPM_PACKAGE_INSTALL_CEILING_MS);
  ceilingTimer.unref();
  return new Promise((resolvePromise) =>
    child.once('close', (code, signal) => {
      closed = true;
      clearTimeout(pollTimer);
      clearTimeout(ceilingTimer);
      resolvePromise({ code, signal, spawnFailure, stopped });
    }),
  );
}

async function runFileBackedInstall(
  launch: ResolvedLaunch & { kind: 'npx' },
  acquired: string,
  capture: DiagnosticStderrCapture,
  log: PinoLogger,
  npxEntry: NpxInstallDirLookup,
): Promise<InstallExit> {
  const stderrPath = join(acpNpxIsolatedCwd(), `.install-stderr-${process.pid}-${randomUUID()}`);
  let fd: number;
  try {
    fd = tracedOpenUnlinkedSync(stderrPath);
  } catch (err) {
    return {
      code: null,
      signal: null,
      spawnFailure: err instanceof Error ? err.message : String(err),
      stopped: null,
    };
  }
  try {
    return await awaitInstallExit(
      spawnLaunch(launch, undefined, ['ignore', 'ignore', fd]),
      acquired,
      log,
      npxEntry,
    );
  } finally {
    await replayInstallStderr(fd, capture).catch((err: unknown) => {
      log.warn(
        { err, package: acquired },
        '[acp-launch] could not read the agent package install output',
      );
    });
  }
}

async function replayInstallStderr(fd: number, capture: DiagnosticStderrCapture): Promise<void> {
  try {
    for await (const chunk of createReadStream('', {
      fd,
      start: 0,
      encoding: 'utf8',
      autoClose: false,
    })) {
      capture.write(chunk);
    }
  } finally {
    capture.end();
    closeSync(fd);
  }
}

/* UPSTREAM(libuv/libuv#1659, microsoft/terminal#12464): an inherited stdio descriptor drops
   CREATE_NO_WINDOW and Windows Terminal may show the console cmd.exe then opens. */
function runPipedInstall(
  launch: ResolvedLaunch & { kind: 'npx' },
  acquired: string,
  capture: DiagnosticStderrCapture,
  log: PinoLogger,
  npxEntry: NpxInstallDirLookup,
): Promise<InstallExit> {
  const child = spawnAcpAgent(launch);
  child.stdin?.end();
  child.stdout?.resume();
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', capture.write);
  child.stderr?.on('end', capture.end);
  return awaitInstallExit(child, acquired, log, npxEntry);
}

function heldNpmPackage(entry: AcquiredNpmPackage | undefined): HeldNpmPackage | null {
  return entry === undefined || entry.state === 'probing' ? null : entry;
}

function openNpmProbe(entry: AcquiredNpmPackage | undefined): Promise<NpmPackageResolution> | null {
  return entry === undefined || entry.state === 'held' ? null : entry.probe;
}

function heldPackageStillCurrent(held: HeldNpmPackage): boolean {
  return held.outcome === 'exact' || Date.now() - held.probedAt < ACQUISITION_FRESHNESS_MS;
}

function acquireNpmPackage(
  launch: ResolvedLaunch,
  name: string,
  ceiling: string,
  log: PinoLogger,
  acquisition?: RegistryAcquisitionOptions,
): Promise<string> {
  const key = acquisitionKey(launch, name, ceiling);
  const cached = acquiredNpmPackages.get(key);
  const held = heldNpmPackage(cached);
  if (acquisition?.reacquire !== true && held !== null && heldPackageStillCurrent(held)) {
    acquisition?.onResolved?.({
      acquired: held.acquired,
      outcome: held.outcome,
      source: 'memo',
      elapsedMs: 0,
      waitedMs: 0,
    });
    return Promise.resolve(held.acquired);
  }
  const joined = openNpmProbe(cached);
  if (joined !== null) acquisition?.onAcquiring?.();
  const probe = joined ?? beginNpmAcquisition(key, held, launch, name, ceiling, log, acquisition);
  const source: 'probe' | 'joined' = joined === null ? 'probe' : 'joined';
  const waitStartedAt = performance.now();
  return probe.then((resolved) => {
    acquisition?.onResolved?.({
      ...resolved,
      source,
      waitedMs: performance.now() - waitStartedAt,
    });
    return resolved.acquired;
  });
}

function beginNpmAcquisition(
  key: string,
  held: HeldNpmPackage | null,
  launch: ResolvedLaunch,
  name: string,
  ceiling: string,
  log: PinoLogger,
  acquisition?: RegistryAcquisitionOptions,
): Promise<NpmPackageResolution> {
  const probe = acquireNpmPackageUncached(launch, name, ceiling, log, acquisition);
  const entry: AcquiredNpmPackage =
    held === null ? { state: 'probing', probe } : { ...held, state: 'revalidating', probe };
  acquiredNpmPackages.set(key, entry);
  const replace = (next: AcquiredNpmPackage | null): void => {
    if (acquiredNpmPackages.get(key) !== entry) return;
    if (next === null) acquiredNpmPackages.delete(key);
    else acquiredNpmPackages.set(key, next);
  };
  const restore = (): void => replace(held === null ? null : { ...held, state: 'held' });
  void probe.then((resolved) => {
    if (resolved.outcome === 'forwarded') restore();
    else
      replace({
        state: 'held',
        acquired: resolved.acquired,
        outcome: resolved.outcome,
        probedAt: Date.now(),
      });
  }, restore);
  return probe;
}

async function acquireNpmPackageUncached(
  launch: ResolvedLaunch,
  name: string,
  ceiling: string,
  log: PinoLogger,
  acquisition?: RegistryAcquisitionOptions,
): Promise<NpmPackageResolution> {
  let descriptor = `${name}@${ceiling}`;
  const npm = await npmCommand(launch);
  if (npm === null) {
    log.warn(
      { package: descriptor },
      '[acp-launch] package acquisition probe skipped: no executable npm sibling; forwarding the catalog pin to npx',
    );
    return { outcome: 'forwarded', acquired: descriptor, elapsedMs: 0 };
  }
  acquisition?.onAcquiring?.();
  const probeStartedAt = Date.now();
  let result = await probeNpmPackage(launch, descriptor, npm);
  let bounded = false;
  if (result.code !== 0 && datedNpmRefusal(result.detail)) {
    bounded = true;
    descriptor = `${name}@0.0.0 - ${ceiling}`;
    result = await probeNpmPackage(launch, descriptor, npm);
  }
  if (result.code !== 0) {
    const policy = bounded && /\b(?:ETARGET|ENOVERSIONS)\b/.test(result.detail);
    throw new AgentLaunchError(
      'install-failed',
      policy
        ? `No release of ${name} at or below ${ceiling} is available under your package manager's release-date policy. Try again after an allowed release becomes available.`
        : `Could not acquire ${descriptor}.`,
      {
        machineDetail: result.detail,
        installReason: policy ? 'release-too-new' : npmFailureReason(result.detail),
      },
    );
  }
  let selected: z.infer<typeof npmPackedPackage>;
  try {
    [selected] = npmPackResult.parse(JSON.parse(result.stdout));
  } catch (cause) {
    throw new AgentLaunchError(
      'install-failed',
      'npm returned invalid package acquisition metadata.',
      { cause, machineDetail: result.detail, installReason: 'installer-error' },
    );
  }
  if (
    selected.name !== name ||
    !stableVersionAtMost(selected.version, ceiling) ||
    (!bounded && selected.version !== ceiling)
  ) {
    throw new AgentLaunchError(
      'install-failed',
      `npm returned ${selected.name}@${selected.version} outside the requested constraint ${descriptor}.`,
      { machineDetail: result.detail, installReason: 'package-unavailable' },
    );
  }
  return {
    outcome: bounded ? 'release-age-bounded' : 'exact',
    acquired: `${name}@${selected.version}`,
    elapsedMs: Date.now() - probeStartedAt,
  };
}

export function resolveTestAgentLaunch(entry: TestAgentEntry): ResolvedLaunch {
  return {
    cmd: entry.command,
    args: [...(entry.args ?? [])],
    env: mergedEnv(entry.env),
    kind: 'custom',
    pathFromOverlay: overlaySetsPath(entry.env),
  };
}

export function rewriteLaunchToManagedRuntime(
  launch: ResolvedLaunch,
  runtime: ManagedRuntime,
): ResolvedLaunch {
  const env = { ...launch.env };
  env[pathKey(env)] = prependPath(runtime.binDir, envPath(env));
  const pathFromOverlay = launch.pathFromOverlay;
  if (runtime.kind === 'node') {
    env.npm_config_cache = runtime.cacheDir;
    return {
      cmd: runtime.npxBin,
      args: [...launch.args],
      env,
      kind: 'npx',
      managedNode: true,
      pathFromOverlay,
    };
  }
  env.UV_CACHE_DIR = runtime.cacheDir;
  return { cmd: runtime.uvxBin, args: [...launch.args], env, kind: 'uvx', pathFromOverlay };
}

export function withLoginShellPath(launch: ResolvedLaunch, loginShellPath: string): ResolvedLaunch {
  return { ...launch, env: withLoginShellPathEnv(launch.env, loginShellPath) };
}

export function withPreferredLoginShellPath(
  launch: ResolvedLaunch,
  loginShellPath: string,
): ResolvedLaunch {
  const env = { ...launch.env };
  env[pathKey(env)] = preferLoginShellPath(envPath(env), loginShellPath, delimiter);
  return { ...launch, env };
}

export function withLoginShellPathEnv(
  env: Record<string, string>,
  loginShellPath: string,
): Record<string, string> {
  const next = { ...env };
  next[pathKey(next)] = mergeLoginShellPath(envPath(next), loginShellPath, delimiter);
  return next;
}

export interface AgentCliEnv {
  readonly binDir: string;
  readonly vars: Readonly<Record<string, string>>;
}

const AGENT_CLI_VAR_KEYS = [
  ...BRAIN_PIN_ENV_NAMES,
  OK_AGENT_NAME_ENV,
  OK_CONNECTION_ID_ENV,
  CLOUD_SIGN_IN_FILE_ENV,
  LOOPBACK_VIA_SANDBOX_PROXY_ENV,
];

export function withAgentCliVars(
  env: Record<string, string>,
  cli: AgentCliEnv,
): Record<string, string> {
  const next = { ...env };
  for (const key of AGENT_CLI_VAR_KEYS) delete next[key];
  return Object.assign(next, cli.vars);
}

export function withAgentCliEnv(
  env: Record<string, string>,
  cli: AgentCliEnv,
): Record<string, string> {
  const next = withAgentCliVars(env, cli);
  const rest = (envPath(next) ?? '')
    .split(delimiter)
    .filter((dir) => dir !== '' && dir !== cli.binDir);
  next[pathKey(next)] = [cli.binDir, ...rest].join(delimiter);
  return next;
}

function pathKey(env: Record<string, string>): string {
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === 'path') return k;
  }
  return 'PATH';
}

function prependPath(dir: string, existing: string | undefined): string {
  return existing !== undefined && existing !== '' ? `${dir}${delimiter}${existing}` : dir;
}

export interface EnsureBinaryInstallOptions {
  confirmUnverified?: (target: RegistryBinaryTarget) => Promise<boolean>;
  fetchImpl?: typeof fetch;
  retryRememberedInstallFailure?: boolean;
  onDownloadStart?: () => void;
  beforeCommit?: () => Promise<void>;
  commitLockTimeoutMs?: number;
}

export async function startableInstalledBinary(
  agent: Pick<RegistryAgent, 'id' | 'version'>,
  target: RegistryBinaryTarget,
  cacheDir: string,
  log: PinoLogger,
): Promise<string | null> {
  if (target.sha256 == null) return null;
  return findInstalledBinary(
    join(cacheDir, sanitizeSegment(agent.id), sanitizeSegment(agent.version)),
    target,
    log,
  );
}

async function findInstalledBinary(
  versionDir: string,
  target: RegistryBinaryTarget,
  log: PinoLogger,
): Promise<string | null> {
  try {
    if (!(await stat(versionDir)).isDirectory()) return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn({ err, versionDir }, '[acp-launch] could not inspect cached agent binary');
    }
    return null;
  }

  const cmdPath = resolve(versionDir, target.cmd.replace(/\\/g, '/'));
  if (!isWithin(versionDir, cmdPath)) return null;
  if (!(await isExecutableFile(cmdPath))) {
    return null;
  }
  return versionDir;
}

async function newestInstalledBinaryAtMost(
  agentDir: string,
  pinned: string,
  target: RegistryBinaryTarget,
  log: PinoLogger,
  eligible: (version: string) => Promise<boolean> = async () => true,
): Promise<{ root: string; version: string } | null> {
  const pin = PINNED_VERSION.exec(pinned)?.groups;
  if (pin?.release === undefined) return null;
  const ceiling = pin.release;
  let names: string[];
  try {
    names = (await readdir(agentDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && STABLE_VERSION.test(entry.name))
      .map((entry) => entry.name)
      .filter(
        (version) =>
          stableVersionAtMost(version, ceiling) &&
          (pin.prerelease === undefined || version !== ceiling),
      );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn({ err, agentDir }, '[acp-launch] could not list installed agent versions');
    }
    return null;
  }
  names.sort((a, b) => (stableVersionAtMost(a, b) ? 1 : -1));
  for (const version of names) {
    if (!(await eligible(version))) continue;
    const root = await findInstalledBinary(join(agentDir, version), target, log);
    if (root !== null) return { root, version };
  }
  return null;
}

async function verifiedBinaryToRunDuringUpdate(
  agent: RegistryAgent,
  target: RegistryBinaryTarget,
  cacheDir: string,
  log: PinoLogger,
): Promise<{ root: string; version: string } | null> {
  if (target.sha256 == null) return null;
  const agentDir = join(cacheDir, sanitizeSegment(agent.id));
  const versionDir = join(agentDir, sanitizeSegment(agent.version));
  if ((await findInstalledBinary(versionDir, target, log)) !== null) return null;
  const markerPath = installFailureMarkerPath(agentDir, agent.version);
  if ((await readInstallFailureMarker(markerPath, target, log)) !== null) return null;
  return newestInstalledBinaryAtMost(agentDir, agent.version, target, log, (version) =>
    wasVerifiedAtInstall(agentDir, version, log),
  );
}

const verifiedInstall = z.object({ sha256: z.string().regex(/^[a-f\d]{64}$/i) });

function verifiedInstallMarkerPath(agentDir: string, version: string): string {
  return join(agentDir, `.verified-${sanitizeSegment(version)}`);
}

async function wasVerifiedAtInstall(
  agentDir: string,
  version: string,
  log: PinoLogger,
): Promise<boolean> {
  const markerPath = verifiedInstallMarkerPath(agentDir, version);
  let raw: string;
  try {
    raw = await readFile(markerPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn({ err, markerPath }, '[acp-launch] could not read the verified install record');
    }
    return false;
  }
  let marker: unknown;
  try {
    marker = JSON.parse(raw);
  } catch {
    marker = null;
  }
  if (verifiedInstall.safeParse(marker).success) return true;
  log.warn(
    { markerPath },
    '[acp-launch] verified install record is malformed, treating the copy as unverified',
  );
  return false;
}

class DeterministicInstallError extends Error {}

function installFailureMarkerPath(agentDir: string, version: string): string {
  return join(agentDir, `.install-failed-${sanitizeSegment(version)}`);
}

async function readInstallFailureMarker(
  markerPath: string,
  target: RegistryBinaryTarget,
  log: PinoLogger,
): Promise<{ readonly reason: string; readonly verification: boolean } | null> {
  let mtimeMs: number;
  let raw: string;
  try {
    mtimeMs = (await stat(markerPath)).mtimeMs;
    raw = await readFile(markerPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn({ err, markerPath }, '[acp-launch] could not read the install failure marker');
    }
    return null;
  }
  if (Date.now() - mtimeMs > STALE_INSTALL_ARTIFACT_AGE_MS) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed.archive !== target.archive ||
      parsed.cmd !== target.cmd ||
      parsed.sha256 !== (target.sha256 ?? null)
    ) {
      return null;
    }
    return typeof parsed.reason === 'string'
      ? { reason: parsed.reason, verification: parsed.kind === 'verification' }
      : null;
  } catch {
    log.warn(
      { markerPath },
      '[acp-launch] install failure marker is malformed — treating it as absent',
    );
    return null;
  }
}

async function writeInstallFailureMarker(
  markerPath: string,
  target: RegistryBinaryTarget,
  failure: { readonly reason: string; readonly kind: 'verification' | 'deterministic' },
  log: PinoLogger,
): Promise<void> {
  const payload = JSON.stringify({
    archive: target.archive,
    cmd: target.cmd,
    sha256: target.sha256 ?? null,
    reason: failure.reason,
    kind: failure.kind,
  });
  await tracedWriteFile(markerPath, payload).catch((err) => {
    log.warn({ err, markerPath }, '[acp-launch] could not record the failed binary install');
  });
}

interface InFlightBinaryInstall {
  result: Promise<string>;
  downloading: boolean;
  downloadStartListeners: Array<() => void>;
}

const inFlightBinaryInstalls = new Map<string, InFlightBinaryInstall>();

async function refuseRememberedInstallFailure(
  id: string,
  version: string,
  target: RegistryBinaryTarget,
  cacheDir: string,
  log: PinoLogger,
  opts: EnsureBinaryInstallOptions,
): Promise<void> {
  if (opts.retryRememberedInstallFailure === true) return;
  const versionDir = join(cacheDir, sanitizeSegment(id), sanitizeSegment(version));
  if ((await findInstalledBinary(versionDir, target, log)) !== null) return;
  const markerPath = installFailureMarkerPath(dirname(versionDir), version);
  const remembered = await readInstallFailureMarker(markerPath, target, log);
  if (remembered === null) return;
  const message = `installing ${id}@${version} failed: ${remembered.reason} (remembered from a recent attempt — retried when the manifest changes or after a day)`;
  if (remembered.verification) throw new BinaryVerificationError(message, 'recent-failure');
  throw new AgentLaunchError('install-failed', message, { installReason: 'recent-failure' });
}

export async function ensureBinaryInstalled(
  id: string,
  version: string,
  target: RegistryBinaryTarget,
  cacheDir: string,
  log: PinoLogger,
  opts: EnsureBinaryInstallOptions = {},
): Promise<string> {
  const checksum: unknown = target.sha256;
  if (checksum != null && (typeof checksum !== 'string' || !/^[a-f\d]{64}$/i.test(checksum))) {
    throw new BinaryVerificationError(
      'The agent binary manifest contains an invalid checksum.',
      'package-unavailable',
    );
  }
  if (checksum == null) {
    const archiveUrl = typeof target.archive === 'string' ? URL.parse(target.archive) : null;
    if (archiveUrl === null || !['https:', 'http:'].includes(archiveUrl.protocol)) {
      throw new BinaryVerificationError(
        'Invalid URL for the agent binary archive.',
        'package-unavailable',
      );
    }
    await refuseRememberedInstallFailure(id, version, target, cacheDir, log, opts);
    if ((await opts.confirmUnverified?.(target)) !== true) {
      throw new BinaryVerificationError(
        'Explicit approval is required to install or run an agent binary without a checksum.',
        'not-approved',
      );
    }
  }
  const key = JSON.stringify([
    resolve(cacheDir),
    id,
    version,
    target.archive,
    target.cmd,
    target.sha256 ?? null,
  ]);
  const running = inFlightBinaryInstalls.get(key);
  if (running !== undefined) {
    if (opts.onDownloadStart !== undefined) {
      if (running.downloading) opts.onDownloadStart();
      else running.downloadStartListeners.push(opts.onDownloadStart);
    }
    return running.result;
  }
  const entry: InFlightBinaryInstall = {
    result: Promise.resolve(''),
    downloading: false,
    downloadStartListeners: opts.onDownloadStart === undefined ? [] : [opts.onDownloadStart],
  };
  entry.result = installBinary(
    id,
    version,
    { ...target, sha256: checksum ?? undefined },
    cacheDir,
    log,
    {
      ...opts,
      onDownloadStart: () => {
        entry.downloading = true;
        for (const notify of entry.downloadStartListeners) notify();
      },
    },
  ).finally(() => inFlightBinaryInstalls.delete(key));
  inFlightBinaryInstalls.set(key, entry);
  return entry.result;
}

async function installBinary(
  id: string,
  version: string,
  target: RegistryBinaryTarget,
  cacheDir: string,
  log: PinoLogger,
  opts: EnsureBinaryInstallOptions,
): Promise<string> {
  await refuseRememberedInstallFailure(id, version, target, cacheDir, log, opts);
  const versionDir = join(cacheDir, sanitizeSegment(id), sanitizeSegment(version));
  const markerPath = installFailureMarkerPath(dirname(versionDir), version);
  const verifiedMarkerPath = verifiedInstallMarkerPath(dirname(versionDir), version);
  const verification: { sha256: string | null } = { sha256: null };
  let installReason: ThreadInstallFailureReason = 'installer-error';
  try {
    const root = await stagedInstall<string>({
      versionDir,
      stagingLabel: sanitizeSegment(version),
      findInstalled: () => findInstalledBinary(versionDir, target, log),
      prepare: async (stagingDir) => {
        await tracedRm(markerPath, { force: true });
        await tracedRm(verifiedMarkerPath, { force: true });
        opts.onDownloadStart?.();
        log.info({ id, version, archive: target.archive }, '[acp-launch] downloading agent binary');
        installReason = 'download-failed';
        const isZip = /\.zip$/i.test(new URL(target.archive).pathname);
        const archivePath = join(stagingDir, isZip ? 'archive.zip' : 'archive.tar.gz');
        const downloadStartedAt = Date.now();
        const sha = await downloadToFileWithSha(target.archive, archivePath, {
          fetchImpl: envProxyFetch(log, opts.fetchImpl),
          onRetry: ({ attempt, receivedBytes, totalBytes, resumeFromBytes, error }) =>
            log.warn(
              { id, version, attempt, receivedBytes, totalBytes, resumeFromBytes, err: error },
              '[acp-launch] agent binary download interrupted, retrying',
            ),
        });
        log.info(
          { id, version, elapsedMs: Date.now() - downloadStartedAt },
          '[acp-launch] agent binary downloaded',
        );
        if (target.sha256 !== undefined) {
          if (sha !== target.sha256.toLowerCase()) {
            throw new BinaryVerificationError(
              `archive checksum mismatch: expected ${target.sha256}, got ${sha}`,
              'checksum-mismatch',
            );
          }
          verification.sha256 = sha;
        } else {
          log.warn(
            { id, version, archive: target.archive },
            '[acp-launch] manifest carries no sha256 for the binary archive — installing unverified',
          );
        }

        installReason = 'archive-unusable';
        const extractDir = join(stagingDir, 'extracted');
        await tracedMkdir(extractDir, { recursive: true });
        await extractArchive(archivePath, extractDir, isZip);
        const cmdPath = resolve(extractDir, target.cmd.replace(/\\/g, '/'));
        if (!isWithin(extractDir, cmdPath)) {
          throw new DeterministicInstallError('manifest cmd escapes the extracted archive');
        }
        await chmod(cmdPath, 0o755).catch(() => {});
        if (!(await isExecutableFile(cmdPath))) {
          throw new DeterministicInstallError(
            `extracted agent archive has no usable command at ${target.cmd}`,
          );
        }
        installReason = 'installer-error';
        return extractDir;
      },
      log,
      logPrefix: '[acp-launch]',
      logContext: { id, version },
      installedMessage: 'agent binary installed',
      missingAfterCommitMessage: 'installed agent binary not found after extract',
      beforeCommit: opts.beforeCommit,
      commitLockTimeoutMs: opts.commitLockTimeoutMs,
    });
    if (verification.sha256 !== null) {
      await tracedWriteFile(
        verifiedMarkerPath,
        JSON.stringify({ sha256: verification.sha256 }),
      ).catch((err: unknown) => {
        log.warn({ err, id, version }, '[acp-launch] could not record the verified binary install');
      });
    }
    return root;
  } catch (err) {
    if (err instanceof BinaryVerificationError) {
      await writeInstallFailureMarker(
        markerPath,
        target,
        { reason: err.message, kind: 'verification' },
        log,
      );
      throw new BinaryVerificationError(
        `installing ${id}@${version} failed: ${err.message}`,
        err.installReason,
        { cause: err },
      );
    }
    if (err instanceof DeterministicInstallError) {
      await writeInstallFailureMarker(
        markerPath,
        target,
        { reason: err.message, kind: 'deterministic' },
        log,
      );
    }
    throw new AgentLaunchError(
      'install-failed',
      `installing ${id}@${version} failed: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err, installReason: isStorageFailure(err) ? 'disk-or-permission' : installReason },
    );
  }
}

export async function preflightLaunch(launch: ResolvedLaunch): Promise<void> {
  if (await isLaunchable(launch.cmd, envPath(launch.env))) return;
  throw new AgentLaunchError('command-not-found', missingCommandHint(launch));
}

function missingCommandHint(launch: ResolvedLaunch): string {
  switch (launch.kind) {
    case 'npx':
      return `\`${launch.cmd}\` was not found. This agent runs through npx, which ships with Node.js — install Node.js (https://nodejs.org) and make sure it is on your PATH.`;
    case 'uvx':
      return `\`${launch.cmd}\` was not found. This agent runs through uvx, which ships with uv — install uv (https://docs.astral.sh/uv/getting-started/installation/) and make sure it is on your PATH.`;
    case 'binary':
      return `the agent binary at ${launch.cmd} is missing or not executable.`;
    case 'custom':
      return `\`${launch.cmd}\` was not found on your PATH. A desktop app launched from the Dock or Finder doesn't inherit your shell's PATH, so an agent installed only in a shell-configured location won't be visible here — use an absolute path to the command, or install it to a standard location.`;
  }
}

export function brokenInterpreterHint(launch: ResolvedLaunch, detail: string): string {
  const cause =
    launch.kind === 'uvx'
      ? 'That usually means its uv is broken. Reinstall or repair uv and try again.'
      : 'That usually means its Node.js is broken — on macOS a common cause is a Homebrew `node` whose `icu4c` library was upgraded out from under it. Reinstall or repair Node.js and try again.';
  return `\`${launch.cmd}\` is installed but failed to run (${detail}). ${cause}`;
}

export function unrepairableManagedRuntimeHint(launch: ResolvedLaunch, detail: string): string {
  const runtime = launch.kind === 'uvx' ? 'uv' : 'Node.js';
  return `OpenKnowledge downloaded a fresh copy of ${runtime} and it still can't run (${detail}). Something on this machine is stopping it — antivirus, a security policy, or an unsupported CPU are the usual causes.`;
}

export function incompatibleManagedRuntimeHint(detail: string): string {
  return `OpenKnowledge's private Node.js runtime is incompatible (${detail}). Update OpenKnowledge and try again.`;
}

export function undeletableManagedRuntimeHint(launch: ResolvedLaunch, detail: string): string {
  const runtime = launch.kind === 'uvx' ? 'uv' : 'Node.js';
  return `OpenKnowledge's own copy of ${runtime} is damaged (${detail}) and couldn't be replaced — another agent may still be using it. Close other agent threads and try again.`;
}

export function declinedRepairHint(launch: ResolvedLaunch): string {
  const runtime = launch.kind === 'uvx' ? 'uv' : 'Node.js';
  return `OpenKnowledge's own copy of ${runtime} is damaged and can't run this agent. Start the agent again to let OpenKnowledge download a fresh copy.`;
}

export function expiredRepairHint(launch: ResolvedLaunch): string {
  const runtime = launch.kind === 'uvx' ? 'uv' : 'Node.js';
  return `OpenKnowledge's own copy of ${runtime} is damaged and can't run this agent. The offer to download a fresh copy expired before it was answered — start the agent again to get it back.`;
}

export function expiredFallbackHint(launch: ResolvedLaunch, base: string): string {
  const runtime = launch.kind === 'uvx' ? 'uv' : 'Node.js';
  return `${base} The offer to download a private copy of ${runtime} expired before it was answered — start the agent again to get it back.`;
}

const PROBE_OUTPUT_MAX = 2_000;
const PROBE_DETAIL_MAX = 300;

export type ProbeVerdict =
  | { kind: 'healthy' }
  | { kind: 'failed'; detail: string }
  | { kind: 'timed-out' };

const PROBE_HEALTHY: ProbeVerdict = { kind: 'healthy' };
const PROBE_TIMED_OUT: ProbeVerdict = { kind: 'timed-out' };

function probeFailed(detail: string): ProbeVerdict {
  return { kind: 'failed', detail };
}

export function probeInterpreterHealth(
  launch: ResolvedLaunch,
  timeoutMs = 5_000,
  log?: PinoLogger,
): Promise<ProbeVerdict> {
  const win = process.platform === 'win32';
  const resolved = win ? resolveWindowsCommand(launch.cmd, envPath(launch.env)) : launch.cmd;
  const wrap = win && /\.(cmd|bat)$/i.test(resolved);
  const { cmd, args } = wrap
    ? windowsCmdWrap(resolved, ['--version'])
    : { cmd: resolved, args: ['--version'] };
  return new Promise((settleProbe) => {
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, {
        env: launch.env,
        stdio: ['ignore', 'ignore', 'pipe'],
        shell: false,
        detached: !win,
        windowsHide: true,
        windowsVerbatimArguments: wrap,
      });
    } catch (err) {
      settleProbe(probeFailed(err instanceof Error ? err.message : String(err)));
      return;
    }
    let stderr = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < PROBE_OUTPUT_MAX) stderr += chunk;
    });
    let settled = false;
    const settle = (detail: ProbeVerdict): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settleProbe(detail);
    };
    const exitVerdict = (code: number | null, signal: NodeJS.Signals | null): ProbeVerdict => {
      if (signal === null && (code === null || code === 0)) return PROBE_HEALTHY;
      const firstStderrLine = stderr
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line !== '');
      const reason = signal ?? `exit code ${code}`;
      return probeFailed(
        firstStderrLine !== undefined
          ? `${reason}: ${firstStderrLine.slice(0, PROBE_DETAIL_MAX)}`
          : reason,
      );
    };
    let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    const timer = setTimeout(() => {
      if (exited !== null) {
        settle(exitVerdict(exited.code, exited.signal));
        return;
      }
      terminateAgentTree(child, { graceMs: 0, forceWaitMs: 0 }).catch(() => {});
      log?.debug(
        { cmd: launch.cmd, kind: launch.kind, timeoutMs },
        '[acp-launch] interpreter health probe timed out — proceeding with the launch',
      );
      settle(PROBE_TIMED_OUT);
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (err) => settle(probeFailed(err.message)));
    child.on('exit', (code, signal) => {
      exited = { code, signal };
    });
    child.on('close', (code, signal) => settle(exitVerdict(code, signal)));
  });
}

export function probeNpxNodeCompatibility(
  launch: ResolvedLaunch,
  timeoutMs = 5_000,
  log?: PinoLogger,
): Promise<ProbeVerdict> {
  const win = process.platform === 'win32';
  const resolved = resolveNpxNodeCommand(launch);
  return new Promise((settleProbe) => {
    let child: ChildProcess;
    try {
      child = spawn(resolved, ['--version'], {
        env: launch.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        detached: !win,
        windowsHide: true,
      });
    } catch (err) {
      settleProbe(
        probeFailed(
          `Node.js version probe could not start: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < PROBE_OUTPUT_MAX) stdout += chunk;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < PROBE_OUTPUT_MAX) stderr += chunk;
    });
    let settled = false;
    const settle = (detail: ProbeVerdict): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settleProbe(detail);
    };
    const timer = setTimeout(() => {
      terminateAgentTree(child, { graceMs: 0, forceWaitMs: 0 }).catch(() => {});
      log?.debug(
        { cmd: launch.cmd, kind: launch.kind, timeoutMs },
        '[acp-launch] Node.js compatibility probe timed out — proceeding with the launch',
      );
      settle(PROBE_TIMED_OUT);
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (err) => settle(probeFailed(`Node.js version probe failed: ${err.message}`)));
    child.on('close', (code, signal) => {
      if (signal !== null || (code !== null && code !== 0)) {
        const firstStderrLine = stderr
          .split('\n')
          .map((line) => line.trim())
          .find((line) => line !== '');
        const reason = signal ?? `exit code ${code}`;
        settle(
          probeFailed(
            firstStderrLine === undefined
              ? `Node.js version probe failed with ${reason}`
              : `Node.js version probe failed with ${reason}: ${firstStderrLine.slice(0, PROBE_DETAIL_MAX)}`,
          ),
        );
        return;
      }
      const version = stdout.trim();
      const match = /^v?(\d+)(?:\.|$)/.exec(version);
      if (match === null) {
        settle(
          probeFailed(
            version === ''
              ? 'Node.js version probe returned no version'
              : `Node.js reported an unrecognized version: ${version.slice(0, PROBE_DETAIL_MAX)}`,
          ),
        );
        return;
      }
      const major = Number.parseInt(match[1] ?? '', 10);
      settle(
        major >= MINIMUM_NPX_NODE_MAJOR
          ? PROBE_HEALTHY
          : probeFailed(
              `Node.js ${version} is incompatible; Node.js ${MINIMUM_NPX_NODE_MAJOR} or newer is required`,
            ),
      );
    });
  });
}

export function incompatibleNodeHint(launch: ResolvedLaunch, detail: string): string {
  return `\`${launch.cmd}\` cannot run this agent with the selected Node.js runtime (${detail}). Upgrade Node.js or let OpenKnowledge download a private compatible copy.`;
}

export function expiredIncompatibleNodeHint(launch: ResolvedLaunch, detail: string): string {
  return `\`${launch.cmd}\` cannot run this agent with the selected Node.js runtime (${detail}). The offer to download a private compatible copy of Node.js expired before it was answered — upgrade Node.js, or start the agent again to get it back.`;
}

export function envPath(env: Record<string, string>): string | undefined {
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === 'path') return v;
  }
  return process.env.PATH;
}

export function isPathQualified(cmd: string): boolean {
  const win = process.platform === 'win32';
  return isAbsolute(cmd) || cmd.includes('/') || (win && cmd.includes('\\'));
}

async function isLaunchable(cmd: string, pathEnv: string | undefined): Promise<boolean> {
  const win = process.platform === 'win32';
  if (isPathQualified(cmd)) {
    return isExecutableFile(cmd);
  }
  const exts = win
    ? [
        '',
        ...(process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map((e) => e.trim())
          .filter((e) => e !== ''),
      ]
    : [''];
  for (const dir of (pathEnv ?? '').split(delimiter)) {
    if (dir === '') continue;
    for (const ext of exts) {
      if (await isExecutableFile(join(dir, cmd + ext))) return true;
    }
  }
  return false;
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const st = await stat(candidate);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function windowsCommandCandidates(cmd: string, pathEnv: string | undefined): string[] {
  const exts = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((e) => e.trim())
    .filter((e) => e !== '');
  const candidates: string[] = [];
  for (const dir of (pathEnv ?? '').split(delimiter)) {
    if (dir === '') continue;
    for (const ext of exts) candidates.push(join(dir, cmd + ext));
  }
  return candidates;
}

export function resolveWindowsCommand(cmd: string, pathEnv: string | undefined): string {
  if (isAbsolute(cmd) || cmd.includes('\\') || cmd.includes('/')) return cmd;
  for (const candidate of windowsCommandCandidates(cmd, pathEnv)) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return cmd;
}

export function resolveNpxNodeCommand(
  launch: ResolvedLaunch,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return 'node';
  const pathEnv = envPath(launch.env);
  const resolvedNpx = resolveWindowsCommand(launch.cmd, pathEnv);
  const npxWasResolved =
    resolvedNpx !== launch.cmd ||
    isAbsolute(resolvedNpx) ||
    resolvedNpx.includes('/') ||
    resolvedNpx.includes('\\');
  if (npxWasResolved) {
    const siblingNode = join(dirname(resolvedNpx), 'node.exe');
    try {
      if (statSync(siblingNode).isFile()) return siblingNode;
    } catch {}
  }
  return resolveWindowsCommand('node', pathEnv);
}

export class LauncherArgumentError extends Error {
  constructor() {
    super('An argument cannot be passed safely to a Windows launcher script.');
    this.name = 'LauncherArgumentError';
  }
}

const CMD_UNQUOTED_ARG = /^[A-Za-z0-9#$*+\-./:?@\\_]+$/;
const CMD_UNPASSABLE_ARG = /[\0\r\n]/;
const CMD_PERCENT_LITERAL = '%%cd:~,';

function quoteCmdArg(arg: string): string {
  if (CMD_UNPASSABLE_ARG.test(arg)) throw new LauncherArgumentError();
  const quote = !CMD_UNQUOTED_ARG.test(arg) || arg.endsWith('\\');
  let text = '';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
      text += ch;
      continue;
    }
    if (ch === '"') text += `${'\\'.repeat(backslashes)}"`;
    if (ch === '%') text += CMD_PERCENT_LITERAL;
    backslashes = 0;
    text += ch;
  }
  return quote ? `"${text}${'\\'.repeat(backslashes)}"` : text;
}

export function windowsCmdWrap(cmd: string, args: string[]): { cmd: string; args: string[] } {
  const script = cmd.replaceAll('%', `${CMD_PERCENT_LITERAL}%`);
  const inner = [`"${script}"`, ...args.map(quoteCmdArg)].join(' ');
  return {
    cmd: process.env.ComSpec ?? 'cmd.exe',
    args: ['/e:ON', '/v:OFF', '/d', '/s', '/c', `"${inner}"`],
  };
}

const ACP_NPX_ISOLATED_MARKER = {
  name: 'openknowledge-acp-npx-isolated',
  version: '0.0.0',
  private: true,
} as const;

function acpNpxIsolatedCwd(): string {
  const dir = join(openKnowledgeUserHomeDir(), 'acp-npx-cwd');
  tracedMkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = join(dir, 'package.json');
  if (!existsSync(marker)) {
    tracedWriteFileSync(marker, `${JSON.stringify(ACP_NPX_ISOLATED_MARKER, null, 2)}\n`);
  }
  return dir;
}

export function spawnAcpAgent(launch: ResolvedLaunch & { kind: 'npx' }): ChildProcess;
export function spawnAcpAgent(
  launch: Exclude<ResolvedLaunch, { kind: 'npx' }>,
  brainCwd: string,
): ChildProcess;
export function spawnAcpAgent(launch: ResolvedLaunch, brainCwd?: string): ChildProcess {
  return spawnLaunch(launch, brainCwd, ['pipe', 'pipe', 'pipe']);
}

function spawnLaunch(
  launch: ResolvedLaunch,
  brainCwd: string | undefined,
  stdio: StdioOptions,
): ChildProcess {
  if (launch.kind === 'npx' && brainCwd !== undefined) {
    throw new Error('spawnAcpAgent does not accept a project cwd for npx launches.');
  }
  if (brainCwd === undefined ? launch.kind !== 'npx' : !isAbsolute(brainCwd)) {
    throw new Error(`spawnAcpAgent requires an absolute cwd, got: ${brainCwd}`);
  }
  const cwd = launch.kind === 'npx' ? acpNpxIsolatedCwd() : brainCwd;
  const win = process.platform === 'win32';
  const resolved = win ? resolveWindowsCommand(launch.cmd, envPath(launch.env)) : launch.cmd;
  const wrap = win && /\.(cmd|bat)$/i.test(resolved);
  const { cmd, args } = wrap
    ? windowsCmdWrap(resolved, launch.args)
    : { cmd: resolved, args: launch.args };
  return spawn(cmd, args, {
    cwd,
    env: withHostedAgentMarker(launch.env),
    stdio,
    shell: false,
    detached: !win,
    windowsHide: true,
    windowsVerbatimArguments: wrap,
  });
}

export function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function awaitExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (hasExited(child)) return Promise.resolve(true);
  return new Promise((resolvePromise) => {
    const onExit = (): void => {
      clearTimeout(timer);
      resolvePromise(true);
    };
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolvePromise(false);
    }, timeoutMs);
    timer.unref?.();
    child.once('exit', onExit);
  });
}

function signalAgentGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined || hasExited(child)) return;
  try {
    process.kill(-pid, signal);
    return;
  } catch {}
  try {
    child.kill(signal);
  } catch {}
}

export async function terminateAgentTree(
  child: ChildProcess,
  opts: { graceMs: number; forceWaitMs?: number },
): Promise<boolean> {
  const forceWaitMs = opts.forceWaitMs ?? 2_000;
  if (hasExited(child)) return true;
  if (process.platform === 'win32') {
    if (child.pid !== undefined) {
      try {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          shell: false,
          windowsHide: true,
        }).unref();
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    }
    return awaitExit(child, Math.max(opts.graceMs, forceWaitMs));
  }
  signalAgentGroup(child, 'SIGTERM');
  if (await awaitExit(child, opts.graceMs)) return true;
  signalAgentGroup(child, 'SIGKILL');
  return awaitExit(child, forceWaitMs);
}
