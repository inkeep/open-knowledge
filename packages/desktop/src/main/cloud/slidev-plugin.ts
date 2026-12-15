import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import type {
  SlidevPluginFailureReason,
  SlidevPluginSize,
  SlidevPluginStatus,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { isProgramLookupSwitch } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import { RuntimeInstallError, stagedInstall } from '@inkeep/openknowledge-server';
import { windowsPathKey } from '../../shared/windows-env.ts';
import { getLogger } from '../desktop-logger.ts';
import { errnoCode } from '../errno-code.ts';
import type { ShownCloudWindowsDeps } from './shown-cloud-windows.ts';

export interface SlidevPluginManifest {
  readonly packageJson: string;
  readonly lockfile: string;
  readonly payload: string;
}

export interface CommandResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

export type RunCommand = (
  file: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly signal: AbortSignal;
  },
) => Promise<CommandResult>;

export interface SlidevPluginOptions {
  readonly manifest: SlidevPluginManifest;
  readonly root: string;
  readonly verifier: { readonly executable: string; readonly script: string };
  readonly runtimeSupported: () => boolean;
  readonly ensureRuntime: (signal: AbortSignal) => Promise<{ readonly binDir: string }>;
  readonly runtimeDownloadMB: () => Promise<number>;
  readonly run?: RunCommand;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly installDeadlineMs?: number;
  readonly suspectVerifyDeadlineMs?: number;
  readonly networkRetryDelaysMs?: readonly number[];
  readonly now?: () => number;
  readonly pid?: number;
}

export interface SlidevPlugin {
  status(): Promise<SlidevPluginStatus>;
  size(): Promise<SlidevPluginSize>;
  requestInstall(): Promise<SlidevPluginStatus>;
  suspect(): Promise<void>;
  removeOutdatedInstalls(): Promise<void>;
  stop(): void;
  payloadRoot(): Promise<string>;
}

export type SlidevInstallRefusal = 'not-main-frame' | 'not-brain-window';

export interface SlidevInstallSender {
  readonly webContentsId: number;
  readonly isMainFrame: boolean;
}

type SlidevInstallDeps = Pick<ShownCloudWindowsDeps, 'windowByContents' | 'noteBrain'>;

function admitsSlidevInstall(webContentsId: number, deps: SlidevInstallDeps): boolean {
  const window = deps.windowByContents(webContentsId);
  switch (window?.kind) {
    case 'main':
      return true;
    case 'note':
      return deps.noteBrain(window.id) !== undefined;
    default:
      return false;
  }
}

export async function installForSender(
  sender: SlidevInstallSender,
  deps: SlidevInstallDeps & {
    readonly plugin: Pick<SlidevPlugin, 'status' | 'requestInstall'>;
    readonly refused: (reason: SlidevInstallRefusal) => void;
  },
): Promise<SlidevPluginStatus> {
  if (!sender.isMainFrame) deps.refused('not-main-frame');
  else if (admitsSlidevInstall(sender.webContentsId, deps)) return deps.plugin.requestInstall();
  else deps.refused('not-brain-window');
  return deps.plugin.status();
}

const REGISTRY = 'https://registry.npmjs.org/';
const ID_PATTERN = /^([0-9a-f]{16})(\.failed)?$/;
const STAGING_PREFIX = '.install-';
const FAILED_SUFFIX = '.failed';
const INSTALLED_ENTRIES = ['package.json', 'payload.mjs', 'node_modules'];
const STDERR_TAIL_BYTES = 8 * 1024;
const INSTALL_DEADLINE_MS = 15 * 60 * 1000;
const SUSPECT_VERIFY_DEADLINE_MS = 2 * 60 * 1000;
const KILL_GRACE_MS = 5000;
const NETWORK_RETRY_DELAYS_MS = [2000, 10_000];
const VERIFY_REFUSED = 2;
const FAILURE_REASONS = {
  unsupported: true,
  network: true,
  verify: true,
  internal: true,
} as const satisfies Record<SlidevPluginFailureReason, true>;
const NETWORK_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPIPE',
  'EPROTO',
  'ERR_SOCKET_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);
const FILESYSTEM_CODES = new Set([
  'ENOSPC',
  'EDQUOT',
  'EACCES',
  'EPERM',
  'EROFS',
  'EIO',
  'EMFILE',
  'ENFILE',
  'EBUSY',
]);
const PASSED_ENV = new Set(
  [
    'HOME',
    'TMPDIR',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'ALL_PROXY',
    'NODE_EXTRA_CA_CERTS',
    'SystemRoot',
    'windir',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'TEMP',
    'TMP',
    'ComSpec',
    'PATHEXT',
  ].map((key) => key.toLowerCase()),
);
const ABSENT: SlidevPluginStatus = { state: 'absent' };
const INSTALLING: SlidevPluginStatus = { state: 'installing' };
const READY: SlidevPluginStatus = { state: 'ready' };

const log = getLogger('slidev-plugin');

class SlidevPluginInstallFailure extends Error {
  readonly reason: SlidevPluginFailureReason;
  readonly persist: boolean;

  constructor(
    reason: SlidevPluginFailureReason,
    message: string,
    options?: ErrorOptions & { readonly persist?: boolean },
  ) {
    super(message, options);
    this.name = 'SlidevPluginInstallFailure';
    this.reason = reason;
    this.persist = options?.persist ?? true;
  }
}

class StopRequested extends Error {
  constructor() {
    super('the app is quitting');
    this.name = 'StopRequested';
  }
}

type InstallStage = 'setup' | 'runtime' | 'npm' | 'verify';

const DOWNLOAD_STAGES: ReadonlySet<InstallStage> = new Set(['runtime', 'npm']);

class InstallDeadlineExceeded extends Error {
  readonly stage: InstallStage;

  constructor(ms: number, stage: InstallStage) {
    super(`the Slidev plugin install did not finish within ${ms} ms (during ${stage})`);
    this.name = 'InstallDeadlineExceeded';
    this.stage = stage;
  }
}

function isFailureReason(value: string): value is SlidevPluginFailureReason {
  return Object.hasOwn(FAILURE_REASONS, value);
}

function tail(text: string): string {
  return text.length > STDERR_TAIL_BYTES ? text.slice(-STDERR_TAIL_BYTES) : text;
}

export const runCommand: RunCommand = (file, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    let escalation: NodeJS.Timeout | undefined;
    const terminate = () => {
      child.kill('SIGTERM');
      escalation = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      escalation.unref();
    };
    options.signal.addEventListener('abort', terminate, { once: true });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = tail(stderr + chunk);
    });
    child.once('error', (error) => {
      options.signal.removeEventListener('abort', terminate);
      reject(error);
    });
    child.once('close', (exitCode, signal) => {
      options.signal.removeEventListener('abort', terminate);
      clearTimeout(escalation);
      resolve({ exitCode, signal, stderr });
    });
    if (options.signal.aborted) terminate();
  });

function childEnv(
  parent: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  binDir?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(parent))
    if (value !== undefined && (PASSED_ENV.has(key.toLowerCase()) || isProgramLookupSwitch(key)))
      env[key] = value;
  const pathKey = platform === 'win32' ? windowsPathKey(parent) : 'PATH';
  const inherited = parent[pathKey];
  if (binDir === undefined) {
    if (inherited !== undefined) env[pathKey] = inherited;
    return env;
  }
  const separator = platform === 'win32' ? ';' : ':';
  env[pathKey] = inherited ? `${binDir}${separator}${inherited}` : binDir;
  return env;
}

function managedNode(binDir: string, platform: NodeJS.Platform) {
  return platform === 'win32'
    ? {
        node: join(binDir, 'node.exe'),
        npmCli: join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      }
    : {
        node: join(binDir, 'node'),
        npmCli: join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      };
}

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (let cursor = error; cursor !== undefined && cursor !== null && chain.length < 8; ) {
    if (chain.includes(cursor)) break;
    chain.push(cursor);
    cursor = cursor instanceof Error ? cursor.cause : undefined;
  }
  return chain;
}

function runtimeFailureReason(error: unknown): SlidevPluginFailureReason {
  const chain = errorChain(error);
  if (chain.some((link) => FILESYSTEM_CODES.has(errnoCode(link) ?? ''))) return 'internal';
  if (chain.some((link) => link instanceof RuntimeInstallError && /checksum/i.test(link.message)))
    return 'verify';
  const transport = chain.some(
    (link) =>
      NETWORK_CODES.has(errnoCode(link) ?? '') ||
      (link instanceof Error &&
        (link.name === 'AbortError' ||
          link.name === 'TimeoutError' ||
          /^(download|fetch) failed/.test(link.message))),
  );
  return transport ? 'network' : 'internal';
}

function npmFailureReason(stderr: string): SlidevPluginFailureReason {
  const code = /npm error code (\S+)/.exec(stderr)?.[1];
  if (code === undefined) return 'internal';
  if (code === 'EINTEGRITY') return 'verify';
  return NETWORK_CODES.has(code) || /^E(408|429|5\d\d)$/.test(code) ? 'network' : 'internal';
}

function abortFailure(signal: AbortSignal): SlidevPluginInstallFailure {
  const { reason } = signal;
  if (reason instanceof StopRequested)
    return new SlidevPluginInstallFailure('internal', 'install stopped at quit', {
      persist: false,
    });
  const download = reason instanceof InstallDeadlineExceeded && DOWNLOAD_STAGES.has(reason.stage);
  return new SlidevPluginInstallFailure(
    download ? 'network' : 'internal',
    'install deadline exceeded',
    { cause: reason },
  );
}

async function declaredSize(file: string): Promise<SlidevPluginSize> {
  const { openKnowledge } = JSON.parse(await readFile(file, 'utf8')) as {
    openKnowledge?: { readonly downloadMB?: unknown; readonly installedMB?: unknown };
  };
  const downloadMB = openKnowledge?.downloadMB;
  const installedMB = openKnowledge?.installedMB;
  if (typeof downloadMB !== 'number' || typeof installedMB !== 'number')
    throw new Error(`${file} has no openKnowledge download and installed sizes`);
  return { downloadMB, installedMB };
}

async function installId(manifest: SlidevPluginManifest): Promise<string> {
  const [packageJson, lockfile, payload] = await Promise.all([
    readFile(manifest.packageJson, 'utf8'),
    readFile(manifest.lockfile),
    readFile(manifest.payload),
  ]);
  const { openKnowledge: _displayOnly, ...installed } = JSON.parse(packageJson) as Record<
    string,
    unknown
  >;
  const hash = createHash('sha256');
  for (const bytes of [JSON.stringify(installed), lockfile, payload])
    hash.update(bytes).update('\0');
  return hash.digest('hex').slice(0, 16);
}

async function isInstalled(dir: string): Promise<boolean> {
  for (const entry of INSTALLED_ENTRIES) {
    try {
      await stat(join(dir, entry));
    } catch (error) {
      if (errnoCode(error) === 'ENOENT' || errnoCode(error) === 'ENOTDIR') return false;
      throw error;
    }
  }
  return true;
}

export function createSlidevPlugin(options: SlidevPluginOptions): SlidevPlugin {
  const run = options.run ?? runCommand;
  const platform = options.platform ?? process.platform;
  const parentEnv = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const pid = options.pid ?? process.pid;
  const deadlineMs = options.installDeadlineMs ?? INSTALL_DEADLINE_MS;
  const retryDelaysMs = options.networkRetryDelaysMs ?? NETWORK_RETRY_DELAYS_MS;
  const suspectedIds = new Set<string>();
  let preparing: Promise<{ id: string; dir: string }> | undefined;
  let flight: Promise<SlidevPluginStatus> | undefined;
  let flightRuntimeMB: Promise<number> | undefined;
  let running: AbortController | undefined;
  let failure: SlidevPluginFailureReason | undefined;

  const prepared = () => {
    preparing ??= installId(options.manifest).then(
      (id) => ({ id, dir: join(options.root, id) }),
      (error: unknown) => {
        preparing = undefined;
        throw error;
      },
    );
    return preparing;
  };
  const failureMarker = (id: string) => join(options.root, `${id}${FAILED_SUFFIX}`);

  async function readPersistedFailure(id: string): Promise<SlidevPluginFailureReason | undefined> {
    let text: string;
    try {
      text = await readFile(failureMarker(id), 'utf8');
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') return undefined;
      log.warn(
        { event: 'slidev.plugin.failure-marker.unreadable', err: error, id },
        'Could not read the Slidev plugin failure record',
      );
      return undefined;
    }
    const reason = text.trim();
    return isFailureReason(reason) ? reason : 'internal';
  }

  async function persistFailure(id: string, reason: SlidevPluginFailureReason): Promise<void> {
    await mkdir(options.root, { recursive: true, mode: cloudStateDirectoryMode(options.root) });
    await writeFile(failureMarker(id), `${reason}\n`);
  }

  async function populate(
    stagingDir: string,
    signal: AbortSignal,
    progress: { stage: InstallStage },
  ): Promise<string> {
    progress.stage = 'runtime';
    const runtime = await options.ensureRuntime(signal).catch((error: unknown) => {
      if (signal.aborted) throw abortFailure(signal);
      throw new SlidevPluginInstallFailure(
        runtimeFailureReason(error),
        'managed Node.js install failed',
        { cause: error },
      );
    });
    progress.stage = 'setup';
    const tree = join(stagingDir, 'tree');
    const userConfig = join(stagingDir, 'user.npmrc');
    const globalConfig = join(stagingDir, 'global.npmrc');
    await Promise.all([writeFile(userConfig, ''), writeFile(globalConfig, '')]);
    await mkdir(tree, { recursive: true, mode: cloudStateDirectoryMode(tree) });
    await Promise.all([
      copyFile(options.manifest.packageJson, join(tree, 'package.json')),
      copyFile(options.manifest.lockfile, join(tree, 'package-lock.json')),
      copyFile(options.manifest.payload, join(tree, 'payload.mjs')),
    ]);
    const { node, npmCli } = managedNode(runtime.binDir, platform);
    progress.stage = 'npm';
    const npm = await run(
      node,
      [
        npmCli,
        'ci',
        '--ignore-scripts',
        '--omit=dev',
        '--no-audit',
        '--no-fund',
        '--no-progress',
        '--update-notifier=false',
        `--registry=${REGISTRY}`,
        `--userconfig=${userConfig}`,
        `--globalconfig=${globalConfig}`,
        `--cache=${join(stagingDir, 'cache')}`,
      ],
      { cwd: tree, env: childEnv(parentEnv, platform, runtime.binDir), signal },
    );
    if (signal.aborted) throw abortFailure(signal);
    if (npm.exitCode !== 0) {
      log.warn(
        {
          event: 'slidev.plugin.npm.failed',
          exitCode: npm.exitCode,
          signal: npm.signal,
          stderr: tail(npm.stderr),
        },
        'npm could not install the Slidev plugin',
      );
      throw new SlidevPluginInstallFailure(
        npmFailureReason(npm.stderr),
        `npm ci exited ${npm.exitCode ?? npm.signal}`,
      );
    }
    progress.stage = 'verify';
    const verified = await run(
      options.verifier.executable,
      [options.verifier.script, tree, '--natives'],
      { cwd: tree, env: { ...childEnv(parentEnv, platform), ELECTRON_RUN_AS_NODE: '1' }, signal },
    );
    if (signal.aborted) throw abortFailure(signal);
    if (verified.exitCode !== 0) {
      log.warn(
        {
          event: 'slidev.plugin.verify.failed',
          exitCode: verified.exitCode,
          signal: verified.signal,
          stderr: tail(verified.stderr),
        },
        'The installed Slidev plugin failed verification',
      );
      throw new SlidevPluginInstallFailure(
        verified.exitCode === VERIFY_REFUSED ? 'verify' : 'internal',
        `verify.mjs exited ${verified.exitCode ?? verified.signal}`,
      );
    }
    return tree;
  }

  async function installOnce(): Promise<SlidevPluginStatus> {
    const startedAt = now();
    const controller = new AbortController();
    const progress: { stage: InstallStage } = { stage: 'setup' };
    running = controller;
    const deadline = setTimeout(
      () => controller.abort(new InstallDeadlineExceeded(deadlineMs, progress.stage)),
      deadlineMs,
    );
    let id: string | undefined;
    try {
      const target = await prepared();
      id = target.id;
      failure = undefined;
      await rm(failureMarker(target.id), { force: true });
      if (!options.runtimeSupported())
        throw new SlidevPluginInstallFailure('unsupported', 'no managed Node.js for this platform');
      for (let attempt = 0; ; attempt++) {
        try {
          await stagedInstall({
            versionDir: target.dir,
            stagingLabel: target.id,
            findInstalled: async () => ((await isInstalled(target.dir)) ? target.dir : null),
            prepare: (stagingDir) => populate(stagingDir, controller.signal, progress),
            log,
            logPrefix: '[slidev-plugin]',
            logContext: { id: target.id },
            installedMessage: 'Slidev plugin installed',
            missingAfterCommitMessage: 'installed Slidev plugin not found after commit',
          });
          break;
        } catch (error) {
          if (controller.signal.reason instanceof StopRequested)
            throw abortFailure(controller.signal);
          const delayMs = retryDelaysMs[attempt];
          const retryable =
            error instanceof SlidevPluginInstallFailure &&
            error.reason === 'network' &&
            progress.stage === 'runtime' &&
            !controller.signal.aborted &&
            delayMs !== undefined;
          if (!retryable) throw error;
          log.warn(
            { event: 'slidev.plugin.install.retry', attempt: attempt + 1, delayMs, err: error },
            'Slidev plugin download failed; trying again',
          );
          await sleep(delayMs, undefined, { signal: controller.signal }).catch(() => {
            throw abortFailure(controller.signal);
          });
        }
      }
      log.info(
        { event: 'slidev.plugin.ready', id: target.id, durationMs: now() - startedAt },
        'Slidev plugin is ready',
      );
      return READY;
    } catch (error) {
      const known = error instanceof SlidevPluginInstallFailure ? error : undefined;
      const reason = known?.reason ?? 'internal';
      log.warn(
        { event: 'slidev.plugin.install.failed', reason, err: error },
        'Slidev plugin install failed',
      );
      if (known?.persist === false) return ABSENT;
      failure = reason;
      if (id !== undefined)
        await persistFailure(id, reason).catch((err: unknown) => {
          log.warn(
            { event: 'slidev.plugin.failure-marker.unwritable', err, id },
            'Could not record the Slidev plugin failure',
          );
        });
      return { state: 'failed', reason };
    } finally {
      clearTimeout(deadline);
      running = undefined;
    }
  }

  async function status(): Promise<SlidevPluginStatus> {
    if (flight) return INSTALLING;
    const { id, dir } = await prepared();
    const installed = await isInstalled(dir);
    if (flight) return INSTALLING;
    if (installed) return READY;
    const reason = failure ?? (await readPersistedFailure(id));
    if (flight) return INSTALLING;
    return reason === undefined ? ABSENT : { state: 'failed', reason };
  }

  function install(): Promise<SlidevPluginStatus> {
    flight ??= installOnce().finally(() => {
      flight = undefined;
      flightRuntimeMB = undefined;
    });
    return flight;
  }

  async function quarantine(id: string, dir: string): Promise<void> {
    const damaged = join(options.root, `${STAGING_PREFIX}damaged-${id}-${randomUUID()}`);
    try {
      await rename(dir, damaged);
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') return;
      log.warn(
        { event: 'slidev.plugin.quarantine.failed', err: error, id },
        'Could not set aside a damaged Slidev plugin install',
      );
      await rm(dir, { recursive: true, force: true });
      return;
    }
    await rm(damaged, { recursive: true, force: true }).catch((err: unknown) => {
      log.warn(
        { event: 'slidev.plugin.quarantine.cleanup-failed', err, id },
        'Could not remove a damaged Slidev plugin install',
      );
    });
  }

  async function removeEntry(path: string, name: string): Promise<void> {
    await rm(path, { recursive: true, force: true }).catch((err: unknown) => {
      log.warn(
        { event: 'slidev.plugin.cleanup.failed', err, entry: name },
        'Could not remove an outdated Slidev plugin file',
      );
    });
  }

  return {
    status,
    async size() {
      const declared = await declaredSize(options.manifest.packageJson);
      if (flight) flightRuntimeMB ??= options.runtimeDownloadMB();
      const runtimeMB = flightRuntimeMB ?? options.runtimeDownloadMB();
      return {
        downloadMB: declared.downloadMB + (await runtimeMB),
        installedMB: declared.installedMB,
      };
    },
    async requestInstall() {
      const current = await status();
      if (current.state === 'ready' || current.state === 'installing') return current;
      void install();
      return INSTALLING;
    },
    async suspect() {
      if (flight) return;
      const { id, dir } = await prepared();
      if (suspectedIds.has(id) || !(await isInstalled(dir))) return;
      suspectedIds.add(id);
      const signal = AbortSignal.timeout(
        options.suspectVerifyDeadlineMs ?? SUSPECT_VERIFY_DEADLINE_MS,
      );
      let verified: CommandResult;
      try {
        verified = await run(
          options.verifier.executable,
          [options.verifier.script, dir, '--natives'],
          {
            cwd: dir,
            env: { ...childEnv(parentEnv, platform), ELECTRON_RUN_AS_NODE: '1' },
            signal,
          },
        );
      } catch (error) {
        log.warn(
          { event: 'slidev.plugin.recheck.inconclusive', id, err: error },
          'Could not re-check the installed Slidev plugin; keeping it',
        );
        return;
      }
      if (verified.exitCode === 0 || flight) return;
      if (verified.exitCode !== VERIFY_REFUSED) {
        log.warn(
          {
            event: 'slidev.plugin.recheck.inconclusive',
            id,
            exitCode: verified.exitCode,
            signal: verified.signal,
            timedOut: signal.aborted,
            stderr: tail(verified.stderr),
          },
          'The Slidev plugin re-check ended without a verdict; keeping the install',
        );
        return;
      }
      log.warn(
        {
          event: 'slidev.plugin.damaged',
          id,
          exitCode: verified.exitCode,
          signal: verified.signal,
          stderr: tail(verified.stderr),
        },
        'The installed Slidev plugin failed verification after a compiler exited early',
      );
      await quarantine(id, dir);
    },
    async removeOutdatedInstalls() {
      const { id } = await prepared();
      let entries: Dirent[];
      try {
        entries = await readdir(options.root, { withFileTypes: true });
      } catch (error) {
        if (errnoCode(error) !== 'ENOENT')
          log.warn(
            { event: 'slidev.plugin.cleanup.unreadable', err: error },
            'Could not read the Slidev plugin folder for cleanup',
          );
        return;
      }
      const ownStaging = `-${pid}-`;
      for (const entry of entries) {
        const owned = ID_PATTERN.exec(entry.name);
        const outdated = owned !== null && owned[1] !== id;
        const abandoned =
          owned === null &&
          entry.name.startsWith(STAGING_PREFIX) &&
          !entry.name.includes(ownStaging);
        if (outdated || abandoned) await removeEntry(join(options.root, entry.name), entry.name);
      }
    },
    stop() {
      running?.abort(new StopRequested());
    },
    async payloadRoot() {
      return (await prepared()).dir;
    },
  };
}
