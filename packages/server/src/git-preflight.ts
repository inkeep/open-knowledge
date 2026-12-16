import { type SpawnSyncOptions, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, join, delimiter as PATH_DELIM } from 'node:path';
import {
  type DeveloperToolShim,
  developerToolGitShim,
  fallbackPaths,
  isGitShimWithoutDeveloperTools,
  isRunnableFile,
} from '@inkeep/openknowledge-core/git-repository';
import { withHiddenWindowsConsole } from './child-process-windows-hide.ts';

export {
  type DeveloperToolShim,
  developerToolGitShim,
  fallbackPaths,
  isGitShimWithoutDeveloperTools,
};

export const MIN_GIT_VERSION = '2.31.0';

const PROBE_TIMEOUT_MS = 5000;

export interface GitDetected {
  readonly ok: true;
  readonly version: string;
  readonly resolvedPath: string;
  readonly source: 'PATH' | 'fallback';
}

type GitProbeFailureReason = 'enoent' | 'spawn-failed' | 'unparseable' | 'timeout' | 'nonzero';

export interface GitProbeFailures {
  readonly path: GitProbeFailureReason;
  readonly fallback: GitProbeFailureReason | null;
}

export interface GitNotDetected {
  readonly ok: false;
  readonly probe: GitProbeFailures;
}

export type GitDetection = GitDetected | GitNotDetected;

export function detectGit(): GitDetection {
  const locations = gitLocations();
  const onPath = findOnPath('git', envValue('PATH') ?? '', usableGit(locations));
  const stage1: ProbeResult =
    onPath === null ? { kind: 'fail', reason: 'enoent' } : probeGit(onPath);
  if (stage1.kind === 'ok') {
    return {
      ok: true,
      version: stage1.version,
      resolvedPath: stage1.resolvedPath,
      source: 'PATH',
    };
  }

  let fallback: GitProbeFailureReason | null = null;
  let fallbackTimedOut = false;
  for (const candidate of locations.standard) {
    if (
      !existsSync(candidate) ||
      isGitShimWithoutDeveloperTools(candidate, locations.developerToolShim)
    )
      continue;
    const result = probeGit(candidate);
    if (result.kind === 'ok') {
      return {
        ok: true,
        version: result.version,
        resolvedPath: candidate,
        source: 'fallback',
      };
    }
    fallback = result.reason;
    fallbackTimedOut ||= result.reason === 'timeout';
  }

  return {
    ok: false,
    probe: { path: stage1.reason, fallback: fallbackTimedOut ? 'timeout' : fallback },
  };
}

type ProbeResult =
  | { kind: 'ok'; version: string; resolvedPath: string }
  | { kind: 'fail'; reason: GitProbeFailureReason };

function probeGit(command: string): ProbeResult {
  const opts: SpawnSyncOptions = withHiddenWindowsConsole({
    encoding: 'utf-8',
    timeout: PROBE_TIMEOUT_MS,
    env: { ...process.env, LANG: 'C', LC_ALL: 'C' },
  });
  // oxlint-disable-next-line ok/require-windowshide-on-spawn -- windowsHide is set on `opts` via withHiddenWindowsConsole above; the rule can't see through the by-reference options variable.
  const result = spawnSync(command, ['--version'], opts);
  if (result.error) {
    if ('signal' in result && result.signal === 'SIGTERM')
      return { kind: 'fail', reason: 'timeout' };
    return { kind: 'fail', reason: 'spawn-failed' };
  }
  if (result.status !== 0) {
    return { kind: 'fail', reason: 'nonzero' };
  }
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const version = parseGitVersion(stdout);
  if (version === null) return { kind: 'fail', reason: 'unparseable' };
  return { kind: 'ok', version, resolvedPath: command };
}

export function parseGitVersion(stdout: string): string | null {
  const match = stdout.match(/git version (\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return `${match[1]}.${match[2]}.${match[3]}`;
}

const SAFE_COMMAND_NAME_RE = /^[a-zA-Z0-9_.-]+$/;

const resolveOnPathCache = new Map<string, string>();

export function __resetResolveOnPathCacheForTests(): void {
  resolveOnPathCache.clear();
}

function envValue(name: string): string | undefined {
  if (process.platform !== 'win32') return process.env[name];
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : process.env[key];
}

function commandFileNames(name: string): readonly string[] {
  if (process.platform !== 'win32') return [name];
  const configured = (envValue('PATHEXT') ?? '')
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith('.'));
  const extensions = configured.length > 0 ? configured : ['.com', '.exe', '.bat', '.cmd'];
  const lower = name.toLowerCase();
  return extensions.some((ext) => lower.endsWith(ext))
    ? [name]
    : extensions.map((ext) => `${name}${ext}`);
}

export function resolveOnPath(name: string, pathOverride?: string): string | null {
  return findOnPath(name, pathOverride, isRunnableFile);
}

function findOnPath(
  name: string,
  pathOverride: string | undefined,
  accept: (path: string) => boolean,
): string | null {
  if (!SAFE_COMMAND_NAME_RE.test(name)) return null;
  const cacheKey = pathOverride === undefined ? name : `${pathOverride}\u0000${name}`;
  const cached = resolveOnPathCache.get(cacheKey);
  if (cached !== undefined) {
    if (accept(cached)) return cached;
    resolveOnPathCache.delete(cacheKey);
  }
  const dirs = (pathOverride ?? envValue('PATH') ?? '')
    .split(PATH_DELIM)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter((dir) => dir !== '' && isAbsolute(dir));
  const fileNames = commandFileNames(name);
  for (const dir of dirs) {
    for (const fileName of fileNames) {
      const candidate = join(dir, fileName);
      if (accept(candidate)) {
        resolveOnPathCache.set(cacheKey, candidate);
        return candidate;
      }
    }
  }
  return null;
}

export interface GitLocations {
  readonly standard: readonly string[];
  readonly developerToolShim: DeveloperToolShim | null;
}

let gitLocationsForTests: GitLocations | null = null;

export function __setGitLocationsForTests(locations: GitLocations | null): void {
  gitLocationsForTests = locations;
  resolveOnPathCache.clear();
}

function gitLocations(): GitLocations {
  return (
    gitLocationsForTests ?? {
      standard: fallbackPaths(process.platform),
      developerToolShim: developerToolGitShim(),
    }
  );
}

function usableGit(locations: GitLocations): (path: string) => boolean {
  return (path) =>
    isRunnableFile(path) && !isGitShimWithoutDeveloperTools(path, locations.developerToolShim);
}

export function gitExecutable(): string {
  const locations = gitLocations();
  const usable = usableGit(locations);
  const onPath = findOnPath('git', envValue('PATH') ?? '', usable);
  if (onPath !== null) return onPath;
  const notShim = (path: string) =>
    !isGitShimWithoutDeveloperTools(path, locations.developerToolShim);
  return locations.standard.find(usable) ?? locations.standard.find(notShim) ?? 'git';
}

export function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map((s) => Number.parseInt(s, 10) || 0);
  const pb = b.split('.').map((s) => Number.parseInt(s, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const av = pa[i] ?? 0;
    const bv = pb[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

export const PATH_DELIMITER: string = PATH_DELIM;
