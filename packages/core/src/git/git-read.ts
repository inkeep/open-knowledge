import { execFile, type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { pathspecArgs } from '../git-pathspec.ts';
import { hasControlCharacter } from '../path-validation.ts';
import { boundedErrnoCode } from '../util/cause-code.ts';
import { type GitReadProcess, gitFailureCause, gitReadSetup } from './git-child-process.ts';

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

type GitDirRead = {
  readonly kind: 'reftable-refs' | 'head-symref';
  readonly gitDir: string;
};

const STDERR_KEEP_BYTES = 4_096;
const BLOCKED_PROTOCOLS = ['ext', 'fd', 'file', 'git', 'http', 'https', 'ssh'] as const;

const UNSAFE_REF_CHARACTERS = /[ ~^:?*[\\]/;
const SUBMODULE_PATH_QUERY = ['--get-regexp', '^submodule\\..*\\.path$'] as const;

export function gitInvocationPrefix(
  git: GitReadProcess,
  target: { readonly dir: string } | { readonly gitDir: string },
): string[] {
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
    ...('gitDir' in target ? [`--git-dir=${target.gitDir}`] : ['-C', target.dir]),
  ];
}

function requestArgs(request: GitReadRequest | GitDirRead): string[] | string {
  switch (request.kind) {
    case 'locate':
      return [
        'rev-parse',
        '--path-format=absolute',
        '--show-toplevel',
        '--absolute-git-dir',
        '--git-common-dir',
      ];
    case 'reftable-refs':
      return [
        'for-each-ref',
        '--include-root-refs',
        '--format=%(refname)%00%(objectname)%00%(symref)',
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
      if (!isObjectId(request.oid)) return `invalid object id: ${request.oid}`;
      return ['config', '--blob', request.oid, '--no-includes', '-z', ...SUBMODULE_PATH_QUERY];
    case 'local-branches':
      return ['for-each-ref', '--format=%(refname)', 'refs/heads/'];
  }
}

export function isObjectId(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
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

function prepareRead(
  git: GitReadProcess,
  request: GitReadRequest | GitDirRead,
  limits: GitReadLimits,
  context: GitReadContext = {},
) {
  const dir = 'gitDir' in request ? request.gitDir : request.dir;
  if (!isAbsolute(dir)) return 'directory must be absolute';
  const args = requestArgs(request);
  if (typeof args === 'string') return args;
  const env: NodeJS.ProcessEnv = { ...git.env };
  if (context.ceiling !== undefined) env.GIT_CEILING_DIRECTORIES = context.ceiling;
  if (context.acrossFilesystems) env.GIT_DISCOVERY_ACROSS_FILESYSTEM = '1';
  return {
    args: [...gitInvocationPrefix(git, request), ...args],
    options: {
      cwd: git.cwd,
      env,
      timeout: Math.max(1, Math.floor(limits.timeoutMs)),
      killSignal: 'SIGKILL' as const,
      maxBuffer: limits.maxOutputBytes,
    },
  };
}

export type SyncGitReadResult =
  | { readonly ok: true; readonly stdout: string; readonly status: number }
  | { readonly ok: false; readonly cause: string };

export function createSyncGitReader(limits: GitReadLimits, executable?: string) {
  let setup: ReturnType<typeof gitReadSetup>;
  try {
    setup = gitReadSetup();
  } catch (cause) {
    return { ok: false, cause: `environment-${boundedErrnoCode(cause) ?? 'unknown'}` } as const;
  }
  if (setup === null) return { ok: false, cause: 'git-no-empty-hooks-directory' } as const;
  const { executables, ...settings } = setup;
  const candidates =
    executable === undefined || executable === 'git' ? executables : [executable].values();
  const first = candidates.next().value;
  if (!first || !isAbsolute(first)) return { ok: false, cause: 'git-ENOENT' } as const;
  const git = { ...settings, executable: first };

  function read(request: GitDirRead): SyncGitReadResult {
    const invocation = prepareRead(git, request, limits);
    if (typeof invocation === 'string') return { ok: false, cause: 'git-invalid-request' };
    for (;;) {
      const result = spawnSync(git.executable, invocation.args, {
        ...invocation.options,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const code = boundedErrnoCode(result.error);
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') {
        const next = candidates.next();
        if (!next.done) {
          git.executable = next.value;
          continue;
        }
      }
      return classifySyncExecution(request, result);
    }
  }

  return { ok: true, read } as const;
}

function classifySyncExecution(
  request: GitDirRead,
  result: SpawnSyncReturns<string>,
): SyncGitReadResult {
  if (result.error !== undefined)
    return { ok: false, cause: gitFailureCause({ kind: 'spawn-error', error: result.error }) };
  if (result.signal !== null)
    return { ok: false, cause: gitFailureCause({ kind: 'signal', signal: result.signal }) };
  if (result.status !== 0 && !(request.kind === 'head-symref' && result.status === 1))
    return { ok: false, cause: gitFailureCause({ kind: 'exit', status: result.status }) };
  return { ok: true, stdout: result.stdout, status: result.status };
}

export function runGitRead(
  git: GitReadProcess,
  request: GitReadRequest,
  limits: GitReadLimits,
  context: GitReadContext = {},
): Promise<GitReadResult> {
  const invocation = prepareRead(git, request, limits, context);
  if (typeof invocation === 'string')
    return Promise.resolve({ kind: 'invalid-request', detail: invocation });
  if (context.signal?.aborted) return Promise.resolve({ kind: 'aborted' });

  return new Promise((resolve) => {
    execFile(
      git.executable,
      invocation.args,
      {
        ...invocation.options,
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
