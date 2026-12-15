import { randomUUID } from 'node:crypto';
import { access, constants, readdir, stat } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { tracedMkdir, tracedRename, tracedRm } from '../fs-traced.ts';
import {
  type DownloadOptions,
  type DownloadProgress,
  downloadToFileWithSha,
  extractArchive,
  fetchText,
  isWithin,
  sanitizeSegment,
  shaForFile,
} from './archive.ts';
import { envProxyFetch } from './env-proxy.ts';
import { cleanupStaleInstallArtifacts, type InstallLog, stagedInstall } from './staged-install.ts';

export type ManagedRuntimeKind = 'node' | 'uv';

const PINNED_NODE_VERSION = 'v24.24.0';
const PINNED_UV_VERSION = '0.11.28';

const NODE_DIST_BASE = 'https://nodejs.org/dist';
const UV_RELEASE_BASE = 'https://github.com/astral-sh/uv/releases/download';

const APPROX_SIZE_MB: Record<ManagedRuntimeKind, number> = { node: 45, uv: 20 };

interface ManagedNode {
  kind: 'node';
  binDir: string;
  npxBin: string;
  cacheDir: string;
}

interface ManagedUv {
  kind: 'uv';
  binDir: string;
  uvxBin: string;
  cacheDir: string;
}

export type ManagedRuntime = ManagedNode | ManagedUv;

export interface RuntimeDescriptor {
  kind: ManagedRuntimeKind;
  displayName: string;
  provides: string;
  version: string;
  approxSizeMB: number;
  sourceHost: string;
}

export function runtimeForInterpreter(kind: 'npx' | 'uvx'): ManagedRuntimeKind {
  return kind === 'npx' ? 'node' : 'uv';
}

export function describeRuntime(kind: ManagedRuntimeKind): RuntimeDescriptor {
  return kind === 'node'
    ? {
        kind: 'node',
        displayName: 'Node.js',
        provides: 'npx',
        version: PINNED_NODE_VERSION,
        approxSizeMB: APPROX_SIZE_MB.node,
        sourceHost: 'nodejs.org',
      }
    : {
        kind: 'uv',
        displayName: 'uv',
        provides: 'uvx',
        version: PINNED_UV_VERSION,
        approxSizeMB: APPROX_SIZE_MB.uv,
        sourceHost: 'github.com/astral-sh',
      };
}

function defaultRuntimeRoot(): string {
  return join(openKnowledgeUserHomeDir(), 'runtimes');
}

function versionOf(kind: ManagedRuntimeKind): string {
  return kind === 'node' ? PINNED_NODE_VERSION : PINNED_UV_VERSION;
}

function launcherNames(kind: ManagedRuntimeKind): string[] {
  const win = process.platform === 'win32';
  if (kind === 'node') return win ? ['npx.cmd', 'npx.exe'] : ['npx'];
  return win ? ['uvx.exe'] : ['uvx'];
}

interface ArtifactSpec {
  archiveUrl: string;
  checksumUrl: string;
  archiveName: string;
  isZip: boolean;
}

function nodeArtifact(): ArtifactSpec | null {
  const os = platform();
  const cpu = arch();
  const osKey =
    os === 'darwin' ? 'darwin' : os === 'linux' ? 'linux' : os === 'win32' ? 'win' : null;
  const cpuKey = cpu === 'arm64' ? 'arm64' : cpu === 'x64' ? 'x64' : null;
  if (osKey === null || cpuKey === null) return null;
  const isZip = os === 'win32';
  const ext = isZip ? 'zip' : 'tar.gz';
  const archiveName = `node-${PINNED_NODE_VERSION}-${osKey}-${cpuKey}.${ext}`;
  return {
    archiveUrl: `${NODE_DIST_BASE}/${PINNED_NODE_VERSION}/${archiveName}`,
    checksumUrl: `${NODE_DIST_BASE}/${PINNED_NODE_VERSION}/SHASUMS256.txt`,
    archiveName,
    isZip,
  };
}

function uvArtifact(): ArtifactSpec | null {
  const key = `${platform()}-${arch()}`;
  const triple: Record<string, string> = {
    'darwin-arm64': 'aarch64-apple-darwin',
    'darwin-x64': 'x86_64-apple-darwin',
    'linux-arm64': 'aarch64-unknown-linux-gnu',
    'linux-x64': 'x86_64-unknown-linux-gnu',
    'win32-x64': 'x86_64-pc-windows-msvc',
    'win32-arm64': 'aarch64-pc-windows-msvc',
  };
  const target = triple[key];
  if (target === undefined) return null;
  const isZip = platform() === 'win32';
  const ext = isZip ? 'zip' : 'tar.gz';
  const archiveName = `uv-${target}.${ext}`;
  return {
    archiveUrl: `${UV_RELEASE_BASE}/${PINNED_UV_VERSION}/${archiveName}`,
    checksumUrl: `${UV_RELEASE_BASE}/${PINNED_UV_VERSION}/${archiveName}.sha256`,
    archiveName,
    isZip,
  };
}

function artifactFor(kind: ManagedRuntimeKind): ArtifactSpec | null {
  return kind === 'node' ? nodeArtifact() : uvArtifact();
}

export function runtimeDownloadSupported(kind: ManagedRuntimeKind): boolean {
  return artifactFor(kind) !== null;
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    const st = await stat(path);
    if (!st.isFile() && !st.isSymbolicLink()) return false;
    if (process.platform === 'win32') return true;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findLauncher(
  dir: string,
  names: string[],
  maxDepth: number,
): Promise<string | null> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if ((e.isFile() || e.isSymbolicLink()) && names.includes(e.name)) {
      return join(dir, e.name);
    }
  }
  if (maxDepth <= 0) return null;
  for (const e of entries) {
    if (e.isDirectory()) {
      const found = await findLauncher(join(dir, e.name), names, maxDepth - 1);
      if (found !== null) return found;
    }
  }
  return null;
}

function toRuntime(kind: ManagedRuntimeKind, launcher: string, root: string): ManagedRuntime {
  const binDir = dirname(launcher);
  const cacheDir = join(root, 'cache', kind);
  return kind === 'node'
    ? { kind: 'node', binDir, npxBin: launcher, cacheDir }
    : { kind: 'uv', binDir, uvxBin: launcher, cacheDir };
}

export async function findManagedRuntime(
  kind: ManagedRuntimeKind,
  root: string = defaultRuntimeRoot(),
): Promise<ManagedRuntime | null> {
  const versionDir = join(root, kind, sanitizeSegment(versionOf(kind)));
  try {
    if (!(await stat(versionDir)).isDirectory()) return null;
  } catch {
    return null;
  }
  const launcher = await findLauncher(versionDir, launcherNames(kind), 3);
  if (launcher === null || !(await isExecutable(launcher))) return null;
  return toRuntime(kind, launcher, root);
}

export interface EnsureRuntimeOptions {
  root?: string;
  onProgress?: (p: DownloadProgress) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  downloadTiming?: Pick<DownloadOptions, 'stallTimeoutMs' | 'retryDelayMs'>;
  beforeCommit?: () => Promise<void>;
  commitLockTimeoutMs?: number;
}

export class RuntimeInstallError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RuntimeInstallError';
  }
}

export class RuntimeDownloadError extends RuntimeInstallError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RuntimeDownloadError';
  }
}

export async function cleanupManagedRuntimeStaging(
  kind: ManagedRuntimeKind,
  log: InstallLog,
  root: string = defaultRuntimeRoot(),
): Promise<void> {
  await cleanupStaleInstallArtifacts(join(root, kind), log, '[managed-runtime]');
}

export async function quarantineManagedRuntime(
  kind: ManagedRuntimeKind,
  log: InstallLog,
  root: string = defaultRuntimeRoot(),
): Promise<boolean> {
  const versionDir = join(root, kind, sanitizeSegment(versionOf(kind)));
  const quarantined = join(
    dirname(versionDir),
    `.install-damaged-${sanitizeSegment(versionOf(kind))}-${randomUUID()}`,
  );
  try {
    await tracedRename(versionDir, quarantined);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
    log.warn({ err, kind, versionDir }, '[managed-runtime] could not quarantine damaged runtime');
    return false;
  }
  log.info({ kind, versionDir }, '[managed-runtime] quarantined damaged runtime');
  await tracedRm(quarantined, { recursive: true, force: true }).catch(() => {});
  return true;
}

interface SharedRuntimeInstall {
  readonly versionDir: string;
  readonly result: Promise<ManagedRuntime>;
  readonly abort: AbortController;
  readonly progressListeners: Set<(p: DownloadProgress) => void>;
  waiters: number;
}

const sharedRuntimeInstalls = new Map<string, SharedRuntimeInstall>();

function forgetSharedInstall(shared: SharedRuntimeInstall): void {
  if (sharedRuntimeInstalls.get(shared.versionDir) === shared) {
    sharedRuntimeInstalls.delete(shared.versionDir);
  }
}

function startSharedInstall(
  kind: ManagedRuntimeKind,
  log: InstallLog,
  root: string,
  versionDir: string,
  opts: EnsureRuntimeOptions,
): SharedRuntimeInstall {
  const abort = new AbortController();
  const progressListeners = new Set<(p: DownloadProgress) => void>();
  const shared: SharedRuntimeInstall = {
    versionDir,
    abort,
    progressListeners,
    waiters: 0,
    result: installManagedRuntime(kind, log, root, versionDir, {
      ...opts,
      signal: abort.signal,
      onProgress: (p) => {
        for (const listener of progressListeners) listener(p);
      },
    }),
  };
  sharedRuntimeInstalls.set(versionDir, shared);
  const forget = () => forgetSharedInstall(shared);
  shared.result.then(forget, forget);
  return shared;
}

function waitForSharedInstall(
  kind: ManagedRuntimeKind,
  shared: SharedRuntimeInstall,
  signal: AbortSignal,
): Promise<ManagedRuntime> {
  return new Promise((resolve, reject) => {
    const leave = () => {
      shared.waiters -= 1;
      if (shared.waiters > 0) {
        reject(asRuntimeInstallError(kind, signal.reason));
        return;
      }
      forgetSharedInstall(shared);
      shared.abort.abort(signal.reason);
    };
    if (signal.aborted) leave();
    else signal.addEventListener('abort', leave, { once: true });
    shared.result.then(resolve, reject).finally(() => signal.removeEventListener('abort', leave));
  });
}

export async function ensureManagedRuntime(
  kind: ManagedRuntimeKind,
  log: InstallLog,
  opts: EnsureRuntimeOptions = {},
): Promise<ManagedRuntime> {
  const root = opts.root ?? defaultRuntimeRoot();
  const versionDir = join(root, kind, sanitizeSegment(versionOf(kind)));
  const shared =
    sharedRuntimeInstalls.get(versionDir) ?? startSharedInstall(kind, log, root, versionDir, opts);
  const { onProgress, signal } = opts;
  shared.waiters += 1;
  if (onProgress !== undefined) shared.progressListeners.add(onProgress);
  try {
    return await (signal === undefined
      ? shared.result
      : waitForSharedInstall(kind, shared, signal));
  } finally {
    if (onProgress !== undefined) shared.progressListeners.delete(onProgress);
  }
}

function asRuntimeInstallError(kind: ManagedRuntimeKind, err: unknown): RuntimeInstallError {
  if (err instanceof RuntimeInstallError) return err;
  return new RuntimeInstallError(
    `installing ${kind} ${versionOf(kind)} failed: ${err instanceof Error ? err.message : String(err)}`,
    { cause: err },
  );
}

async function installManagedRuntime(
  kind: ManagedRuntimeKind,
  log: InstallLog,
  root: string,
  versionDir: string,
  opts: EnsureRuntimeOptions,
): Promise<ManagedRuntime> {
  try {
    return await stagedInstall<ManagedRuntime>({
      versionDir,
      stagingLabel: sanitizeSegment(versionOf(kind)),
      findInstalled: () => findManagedRuntime(kind, root),
      prepare: async (stagingDir) => {
        const spec = artifactFor(kind);
        if (spec === null) {
          throw new RuntimeInstallError(`no ${kind} build for ${platform()}-${arch()}`);
        }
        const archivePath = join(stagingDir, spec.archiveName);
        log.info(
          { kind, version: versionOf(kind), url: spec.archiveUrl },
          '[managed-runtime] downloading runtime',
        );
        const paired = new AbortController();
        const signal =
          opts.signal === undefined ? paired.signal : AbortSignal.any([opts.signal, paired.signal]);
        const abortPair = (error: unknown): never => {
          paired.abort(error);
          throw error;
        };
        const fetchImpl = envProxyFetch(log, opts.fetchImpl);
        const [download, checksumFetch] = await Promise.allSettled([
          downloadToFileWithSha(spec.archiveUrl, archivePath, {
            signal,
            onProgress: opts.onProgress,
            onRetry: ({ attempt, receivedBytes, totalBytes, resumeFromBytes, error }) =>
              log.warn(
                {
                  kind,
                  version: versionOf(kind),
                  attempt,
                  receivedBytes,
                  totalBytes,
                  resumeFromBytes,
                  err: error,
                },
                '[managed-runtime] runtime download interrupted, retrying',
              ),
            fetchImpl,
            ...opts.downloadTiming,
          }).catch(abortPair),
          fetchText(spec.checksumUrl, { signal, fetchImpl }).catch(abortPair),
        ]);
        if (download.status === 'rejected' || checksumFetch.status === 'rejected') {
          const reason: unknown = paired.signal.reason;
          throw new RuntimeDownloadError(
            `installing ${kind} ${versionOf(kind)} failed: ${reason instanceof Error ? reason.message : String(reason)}`,
            { cause: reason },
          );
        }
        const actualSha = download.value;
        const checksums = checksumFetch.value;
        const expectedSha = shaForFile(checksums, spec.archiveName);
        if (expectedSha === null) {
          throw new RuntimeInstallError(`no published checksum for ${spec.archiveName}`);
        }
        if (actualSha !== expectedSha) {
          throw new RuntimeInstallError(
            `checksum mismatch for ${spec.archiveName}: got ${actualSha}, expected ${expectedSha}`,
          );
        }

        const extractDir = join(stagingDir, 'extracted');
        await tracedMkdir(extractDir, { recursive: true });
        await extractArchive(archivePath, extractDir, spec.isZip);
        const launcher = await findLauncher(extractDir, launcherNames(kind), 3);
        if (launcher === null || !isWithin(extractDir, launcher)) {
          throw new RuntimeInstallError(`extracted ${kind} archive has no usable launcher`);
        }
        return extractDir;
      },
      log,
      logPrefix: '[managed-runtime]',
      logContext: { kind, version: versionOf(kind) },
      installedMessage: 'runtime installed',
      missingAfterCommitMessage: `installed ${kind} runtime not found after extract`,
      beforeCommit: opts.beforeCommit,
      commitLockTimeoutMs: opts.commitLockTimeoutMs,
    });
  } catch (err) {
    throw asRuntimeInstallError(kind, err);
  }
}
