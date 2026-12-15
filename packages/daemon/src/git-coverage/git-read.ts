import { execFile } from 'node:child_process';
import { accessSync, constants as fsConstants, mkdtempSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { augmentGitSpawnPath, pathspecArgs } from '@inkeep/openknowledge-core';
import { hasControlCharacter } from '@inkeep/openknowledge-core/util/doc-name';
import {
  compareSemver,
  type DeveloperToolShim,
  developerToolGitShim,
  fallbackPaths,
  isGitShimWithoutDeveloperTools,
  MIN_GIT_VERSION,
  parseGitVersion,
} from '@inkeep/openknowledge-server';

export interface TrustedGit {
  readonly executable: string;
  readonly version: string;
  readonly hooksPath: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

type GitUnavailableReason = 'not-found' | 'too-old' | 'probe-failed';

export type TrustedGitResolution =
  | { readonly kind: 'available'; readonly git: TrustedGit }
  | {
      readonly kind: 'unavailable';
      readonly reason: GitUnavailableReason;
      readonly detail: string | null;
    };

export interface ResolveTrustedGitOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly augmentPath?: boolean;
  readonly fallbackCandidates?: readonly string[];
  readonly developerToolShim?: DeveloperToolShim | null;
  readonly minVersion?: string;
  readonly probeTimeoutMs?: number;
}

export interface GitReadLimits {
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

export interface GitReadContext {
  readonly ceiling?: string;
  readonly acrossFilesystems?: boolean;
  readonly signal?: AbortSignal;
}

export type GitReadRequest =
  | { readonly kind: 'locate'; readonly dir: string }
  | { readonly kind: 'head-symref'; readonly dir: string }
  | {
      readonly kind: 'verify-ref';
      readonly dir: string;
      readonly ref: string;
      readonly peel: 'commit' | 'none';
    }
  | { readonly kind: 'verify-index-path'; readonly dir: string; readonly path: string }
  | { readonly kind: 'index-entries'; readonly dir: string; readonly paths: readonly string[] }
  | {
      readonly kind: 'tree-entries';
      readonly dir: string;
      readonly paths: readonly string[];
      readonly recursive: boolean;
    }
  | { readonly kind: 'gitmodules-file'; readonly dir: string; readonly file: string }
  | { readonly kind: 'gitmodules-blob'; readonly dir: string; readonly oid: string }
  | { readonly kind: 'local-branches'; readonly dir: string };

export type GitReadResult =
  | {
      readonly kind: 'exited';
      readonly code: number;
      readonly stdout: Buffer;
      readonly stderr: string;
    }
  | { readonly kind: 'limit'; readonly limit: 'timeout' | 'output' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'spawn-failed'; readonly code: string }
  | { readonly kind: 'invalid-request'; readonly detail: string };

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const STDERR_KEEP_BYTES = 4_096;
const POSIX_NULL_DEVICE = '/dev/null';

const PASSTHROUGH_ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ALLUSERSPROFILE',
  'SystemRoot',
  'WINDIR',
  'windir',
  'ComSpec',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USERNAME',
  'USERDOMAIN',
  'PATHEXT',
  'XDG_CONFIG_HOME',
] as const;

const FIXED_ENV: Readonly<Record<string, string>> = {
  LANG: 'C',
  LC_ALL: 'C',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_LAZY_FETCH: '1',
  GIT_PAGER: 'cat',
};

const BLOCKED_PROTOCOLS = ['ext', 'fd', 'file', 'git', 'http', 'https', 'ssh'] as const;

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const UNSAFE_REF_CHARACTERS = /[ ~^:?*[\\]/;
const SUBMODULE_PATH_QUERY = ['--get-regexp', '^submodule\\..*\\.path$'] as const;

let sharedResolution: Promise<TrustedGitResolution> | null = null;

export function resolveTrustedGit(
  options?: ResolveTrustedGitOptions,
): Promise<TrustedGitResolution> {
  if (options !== undefined) return probeTrustedGit(options);
  if (sharedResolution === null) {
    const pending = probeTrustedGit({});
    sharedResolution = pending;
    void pending.then((resolution) => {
      if (resolution.kind !== 'available' && sharedResolution === pending) sharedResolution = null;
    });
  }
  return sharedResolution;
}

async function probeTrustedGit(options: ResolveTrustedGitOptions): Promise<TrustedGitResolution> {
  const baseEnv = options.env ?? process.env;
  const env = buildReadEnv(baseEnv, options.augmentPath ?? true);
  const cwd = neutralCwd();
  const minVersion = options.minVersion ?? MIN_GIT_VERSION;
  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const candidates = executableCandidates(
    env.PATH ?? '',
    options.fallbackCandidates ?? fallbackPaths(process.platform),
  );
  const shim =
    options.developerToolShim === undefined ? developerToolGitShim(env) : options.developerToolShim;

  let tooOld: string | null = null;
  let probeFailure: string | null = null;
  for (const candidate of candidates) {
    if (!isRunnableFile(candidate) || isGitShimWithoutDeveloperTools(candidate, shim)) continue;
    const probed = await probeVersion(candidate, env, cwd, timeoutMs);
    if (probed.kind === 'failed') {
      probeFailure ??= `${candidate}: ${probed.detail}`;
      continue;
    }
    if (compareSemver(probed.version, minVersion) < 0) {
      tooOld ??= `${candidate}: ${probed.version} < ${minVersion}`;
      continue;
    }
    const hooksPath = emptyHooksPath();
    if (hooksPath === null) {
      return { kind: 'unavailable', reason: 'probe-failed', detail: 'no empty hooks directory' };
    }
    return {
      kind: 'available',
      git: { executable: candidate, version: probed.version, hooksPath, cwd, env },
    };
  }
  if (tooOld !== null) return { kind: 'unavailable', reason: 'too-old', detail: tooOld };
  if (probeFailure !== null) {
    return { kind: 'unavailable', reason: 'probe-failed', detail: probeFailure };
  }
  return { kind: 'unavailable', reason: 'not-found', detail: null };
}

function buildReadEnv(baseEnv: NodeJS.ProcessEnv, augmentPath: boolean): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of PASSTHROUGH_ENV_KEYS) {
    const value = baseEnv[key];
    if (value !== undefined) env[key] = value;
  }
  const inherited = baseEnv.PATH ?? baseEnv.Path ?? '';
  env.PATH = augmentPath
    ? augmentGitSpawnPath(inherited, {
        platform: process.platform,
        homeDir: homedir(),
        isDir: isDirectory,
        delimiter,
      })
    : inherited;
  return { ...env, ...FIXED_ENV };
}

function executableCandidates(pathValue: string, fallbacks: readonly string[]): string[] {
  const names = process.platform === 'win32' ? ['git.exe'] : ['git'];
  const fromPath = pathValue
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter((dir) => dir !== '' && isAbsolute(dir))
    .flatMap((dir) => names.map((name) => join(dir, name)));
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const candidate of [...fromPath, ...fallbacks]) {
    if (!isAbsolute(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    ordered.push(candidate);
  }
  return ordered;
}

function isRunnableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== 'win32') accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function neutralCwd(): string {
  return process.platform === 'win32' ? tmpdir() : '/';
}

function emptyHooksPath(): string | null {
  if (process.platform !== 'win32') return POSIX_NULL_DEVICE;
  try {
    return mkdtempSync(join(tmpdir(), 'ok-git-no-hooks-'));
  } catch {
    return null;
  }
}

type VersionProbe =
  | { readonly kind: 'ok'; readonly version: string }
  | { readonly kind: 'failed'; readonly detail: string };

function probeVersion(
  executable: string,
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number,
): Promise<VersionProbe> {
  return new Promise((resolve) => {
    execFile(
      executable,
      ['--version'],
      {
        cwd,
        env,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024,
        encoding: 'utf8',
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          resolve({ kind: 'failed', detail: error.message.slice(0, STDERR_KEEP_BYTES) });
          return;
        }
        const version = parseGitVersion(stdout);
        resolve(
          version === null
            ? { kind: 'failed', detail: 'unparseable version' }
            : { kind: 'ok', version },
        );
      },
    );
  });
}

export function gitInvocationPrefix(git: TrustedGit, dir: string): string[] {
  const config = [
    'core.fsmonitor=false',
    `core.hooksPath=${git.hooksPath}`,
    'core.untrackedCache=false',
    'submodule.recurse=false',
    'protocol.allow=never',
    ...BLOCKED_PROTOCOLS.map((name) => `protocol.${name}.allow=never`),
  ];
  return [
    '--no-pager',
    '--no-optional-locks',
    ...config.flatMap((entry) => ['-c', entry]),
    '-C',
    dir,
  ];
}

function requestArgs(request: GitReadRequest): string[] | string {
  switch (request.kind) {
    case 'locate':
      return [
        'rev-parse',
        '--path-format=absolute',
        '--show-toplevel',
        '--absolute-git-dir',
        '--git-common-dir',
      ];
    case 'head-symref':
      return ['symbolic-ref', '-q', 'HEAD'];
    case 'verify-ref': {
      if (!isReadableRefName(request.ref)) return `unsafe ref name: ${request.ref}`;
      const rev = request.peel === 'commit' ? `${request.ref}^{commit}` : request.ref;
      return ['rev-parse', '-q', '--verify', '--end-of-options', rev];
    }
    case 'verify-index-path':
      if (!isRepoRelativePath(request.path)) return `unsafe index path: ${request.path}`;
      return ['rev-parse', '-q', '--verify', '--end-of-options', `:${request.path}`];
    case 'index-entries':
      if (!request.paths.every(isRepoRelativePathOrRoot)) return 'unsafe pathspec';
      return ['ls-files', '--stage', '-z', ...pathspecArgs(request.paths)];
    case 'tree-entries':
      if (!request.paths.every(isRepoRelativePathOrRoot)) return 'unsafe pathspec';
      return [
        'ls-tree',
        ...(request.recursive ? ['-r'] : []),
        '-z',
        'HEAD',
        ...pathspecArgs(request.paths),
      ];
    case 'gitmodules-file':
      if (!isAbsolute(request.file)) return `gitmodules path must be absolute: ${request.file}`;
      return ['config', '--file', request.file, '--no-includes', '-z', ...SUBMODULE_PATH_QUERY];
    case 'gitmodules-blob':
      if (!OBJECT_ID.test(request.oid)) return `invalid object id: ${request.oid}`;
      return ['config', '--blob', request.oid, '--no-includes', '-z', ...SUBMODULE_PATH_QUERY];
    case 'local-branches':
      return ['for-each-ref', '--format=%(refname)', 'refs/heads/'];
  }
}

function isReadableRefName(ref: string): boolean {
  return (
    ref.startsWith('refs/') &&
    !ref.endsWith('/') &&
    !ref.endsWith('.lock') &&
    !ref.includes('..') &&
    !ref.includes('//') &&
    !ref.includes('@{') &&
    !UNSAFE_REF_CHARACTERS.test(ref) &&
    !hasControlCharacter(ref)
  );
}

function isRepoRelativePath(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.endsWith('/')) return false;
  if (path.includes('\\') || hasControlCharacter(path)) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function isRepoRelativePathOrRoot(path: string): boolean {
  return path === '.' || isRepoRelativePath(path);
}

export function runGitRead(
  git: TrustedGit,
  request: GitReadRequest,
  limits: GitReadLimits,
  context: GitReadContext = {},
): Promise<GitReadResult> {
  if (!isAbsolute(request.dir)) {
    return Promise.resolve({ kind: 'invalid-request', detail: 'directory must be absolute' });
  }
  const args = requestArgs(request);
  if (typeof args === 'string') return Promise.resolve({ kind: 'invalid-request', detail: args });
  if (context.signal?.aborted) return Promise.resolve({ kind: 'aborted' });

  const env: Record<string, string> = { ...git.env };
  if (context.ceiling !== undefined) env.GIT_CEILING_DIRECTORIES = context.ceiling;
  if (context.acrossFilesystems) env.GIT_DISCOVERY_ACROSS_FILESYSTEM = '1';

  return new Promise((resolve) => {
    execFile(
      git.executable,
      [...gitInvocationPrefix(git, request.dir), ...args],
      {
        cwd: git.cwd,
        env,
        timeout: Math.max(1, Math.floor(limits.timeoutMs)),
        killSignal: 'SIGKILL',
        maxBuffer: limits.maxOutputBytes,
        encoding: 'buffer',
        windowsHide: true,
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      },
      (error, stdout, stderr) => {
        resolve(classifyExecution(error, stdout, stderr));
      },
    );
  });
}

function classifyExecution(
  error: (Error & { code?: unknown; killed?: boolean; signal?: unknown }) | null,
  stdout: Buffer,
  stderr: Buffer,
): GitReadResult {
  const stderrText = stderr.subarray(0, STDERR_KEEP_BYTES).toString('utf8');
  if (error === null) return { kind: 'exited', code: 0, stdout, stderr: stderrText };
  if (error.name === 'AbortError') return { kind: 'aborted' };
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { kind: 'limit', limit: 'output' };
  if (error.killed === true || (typeof error.signal === 'string' && error.signal !== '')) {
    return { kind: 'limit', limit: 'timeout' };
  }
  if (typeof error.code === 'number') {
    return { kind: 'exited', code: error.code, stdout, stderr: stderrText };
  }
  return { kind: 'spawn-failed', code: typeof error.code === 'string' ? error.code : 'UNKNOWN' };
}
