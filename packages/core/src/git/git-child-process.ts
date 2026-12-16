import { mkdtempSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { boundedErrnoCode } from '../util/cause-code.ts';
import { type DeveloperToolShim, gitReadExecutables } from './git-executable.ts';
import { augmentGitSpawnPath } from './git-spawn-path.ts';

const PASSTHROUGH_ENV_KEYS = new Set([
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ALLUSERSPROFILE',
  'SystemRoot',
  'windir',
  'WINDIR',
  'ComSpec',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USERNAME',
  'USERDOMAIN',
  'PATHEXT',
  'XDG_CONFIG_HOME',
  'DEVELOPER_DIR',
  'PATH',
]);

const WINDOWS_ENV_KEYS = new Map(
  Array.from(PASSTHROUGH_ENV_KEYS, (key) => [key.toUpperCase(), key]),
);

function allowedEnvName(key: string): string | undefined {
  if (process.platform === 'win32') return WINDOWS_ENV_KEYS.get(key.toUpperCase());
  return PASSTHROUGH_ENV_KEYS.has(key) ? key : undefined;
}

const FIXED_ENV = {
  LANG: 'C',
  LC_ALL: 'C',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: '',
  GIT_PAGER: 'cat',
} as const;

export function scrubbedGitEnvironment(
  baseEnv: NodeJS.ProcessEnv = process.env,
  augmentPath = true,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(env)) {
    const allowed = allowedEnvName(key);
    if (allowed === key) continue;
    if (allowed !== undefined) env[allowed] ??= env[key];
    delete env[key];
  }
  const inherited = env.PATH ?? baseEnv.Path ?? '';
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

function isDirectory(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

let windowsHooksPath: string | undefined;

function emptyHooksPath(): string | null {
  if (process.platform !== 'win32') return '/dev/null';
  try {
    windowsHooksPath ??= mkdtempSync(join(tmpdir(), 'ok-git-no-hooks-'));
    return windowsHooksPath;
  } catch {
    return null;
  }
}

export interface GitReadOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly augmentPath?: boolean;
  readonly fallbackCandidates?: readonly string[];
  readonly developerToolShim?: DeveloperToolShim | null;
}

export interface GitReadProcess {
  readonly executable: string;
  readonly hooksPath: string;
  readonly cwd: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
}

export function gitReadSetup(options: GitReadOptions = {}) {
  const hooksPath = emptyHooksPath();
  if (hooksPath === null) return null;
  const env = scrubbedGitEnvironment(options.env, options.augmentPath);
  return {
    env,
    hooksPath,
    cwd: process.platform === 'win32' ? tmpdir() : '/',
    executables: gitReadExecutables(env, options.fallbackCandidates, options.developerToolShim),
  };
}

export type GitChildEnd =
  | { readonly kind: 'spawn-error'; readonly error: unknown }
  | { readonly kind: 'signal'; readonly signal: string }
  | { readonly kind: 'exit'; readonly status: number | null };

export function gitFailureCause(end: GitChildEnd): string {
  switch (end.kind) {
    case 'spawn-error':
      return `git-${boundedErrnoCode(end.error) ?? 'spawn-failed'}`;
    case 'signal':
      return `git-signal-${end.signal}`;
    case 'exit':
      return `git-exit-${end.status ?? 'unknown'}`;
  }
}
