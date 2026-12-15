import { execFile as execFileCb, spawnSync } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { lstat, readdir, readFile as readFileAsync } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  attachmentFolderSegmentMatcher,
  DEFAULT_ATTACHMENT_FOLDER_PATH,
  isReservedConfigSegment,
  isTextDocumentName,
  LEGACY_SKILL_STORE_ROOT,
  LINKABLE_ASSET_EXTENSIONS,
  OPENKNOWLEDGE_DIR,
  RESERVED_CONFIG_SEGMENTS,
  RETIRED_CONFIG_DIR,
  RETIRED_SHADOW_STORE_DIR,
} from '@inkeep/openknowledge-core';
import {
  foldName,
  foldNameAsResolved,
  isGitDirName,
  isReservedBrainStatePath,
  shortNamePattern,
} from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import { discoverGitRepository } from '@inkeep/openknowledge-core/git-repository';
import {
  isSecretPath,
  isSecretPathOrAlias,
  pathHasSecretBearingDirSegment,
  type ReadFileHead,
  SECRET_FILE_HEAD_BYTES,
} from '@inkeep/openknowledge-core/secret-paths';
import { boundedErrnoCode, isAppleDoubleSidecarPath } from '@inkeep/openknowledge-core/server';
import {
  SERVED_SKILL_ROOTS,
  skillCompanionDocumentPaths,
} from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import ignore from 'ignore';
import { isReservedForUserTree } from './cc1-broadcast.ts';
import { withHiddenWindowsConsole } from './child-process-windows-hide.ts';
import { isSupportedDocFile, stripDocExtension } from './doc-extensions.ts';
import { isProjectRoot } from './fs/find-brain-root.ts';
import { isRelativePathOutsideRoot } from './fs/path-containment.ts';
import { gitExecutable } from './git-preflight.ts';
import { getLogger } from './logger.ts';
import { incrementInPlaceSkillRescanFailures } from './metrics.ts';
import { escapesRoot, toPosix } from './path-utils.ts';
import { withSpan } from './telemetry.ts';

const log = getLogger('content-filter');

const execFileAsync = promisify(execFileCb);

const EDITOR_HOST_DIRS = ['.claude', '.cursor', '.codex', '.agents', '.opencode', '.pi'] as const;

const DEPENDENCY_AND_BUILD_DIRS = [
  'node_modules',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  'vendor',
  'dist',
  'build',
  'out',
  'output',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.astro',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.tox',
  '.nox',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '.hypothesis',
  '.docusaurus',
  '.nyc_output',
  '.pnpm-store',
  '.gradle',
  'coverage',
] as const;

const BUILTIN_SKIP_DIRS = new Set([
  ...DEPENDENCY_AND_BUILD_DIRS,
  '.frizz',
  '.worktrees',
  '.git',
  ...RESERVED_CONFIG_SEGMENTS,
  RETIRED_SHADOW_STORE_DIR,
  ...EDITOR_HOST_DIRS,
  'Library',
  'Applications',
  '.Trash',
]);

export function pathHasBuiltinSkipSegment(relativePath: string): boolean {
  return relativePath.split('/').some((segment) => BUILTIN_SKIP_DIRS.has(segment));
}

export const VCS_AND_DEPENDENCY_DIRS: ReadonlySet<string> = new Set(['.git', 'node_modules']);

const FOLDED_VCS_AND_DEPENDENCY_DIRS = new Set([...VCS_AND_DEPENDENCY_DIRS].map(foldName));

const ALWAYS_SKIP_DIRS = new Set<string>([
  ...VCS_AND_DEPENDENCY_DIRS,
  ...RESERVED_CONFIG_SEGMENTS,
  RETIRED_SHADOW_STORE_DIR,
  '.frizz',
  '.worktrees',
  ...EDITOR_HOST_DIRS,
]);

const OK_ALWAYS_SKIP_CHILDREN = new Set(['worktrees', 'local']);

function isBuiltinSkipDirName(name: string): boolean {
  return BUILTIN_SKIP_DIRS.has(name) || ALWAYS_SKIP_DIRS.has(name.toLowerCase());
}

const LEADING_DOTS_ONLY_SEGMENT = /^\.+(?:\/|$)/;

function hasDotsOnlyLeadingSegment(brainRelPath: string): boolean {
  return LEADING_DOTS_ONLY_SEGMENT.test(brainRelPath);
}

function isOutsideIgnoreScope(brainRelPath: string): boolean {
  return escapesRoot(brainRelPath) || hasDotsOnlyLeadingSegment(brainRelPath);
}

const DEFAULT_ATTACHMENT_FOLDER_SEGMENTS: readonly ((candidate: string) => boolean)[] =
  DEFAULT_ATTACHMENT_FOLDER_PATH.replace(/^\.\//, '')
    .split('/')
    .map(attachmentFolderSegmentMatcher);

function defaultAttachmentFolderMatchesAt(dirSegments: readonly string[], start: number): boolean {
  return DEFAULT_ATTACHMENT_FOLDER_SEGMENTS.every((matches, offset) =>
    matches(dirSegments[start + offset] ?? ''),
  );
}

function isDefaultAttachmentFolderAsset(
  relativePath: string,
  hasDocumentInDir: (dir: string) => boolean,
): boolean {
  const ext = extname(relativePath).slice(1).toLowerCase();
  if (!LINKABLE_ASSET_EXTENSIONS.has(ext)) return false;

  const lastSlash = relativePath.lastIndexOf('/');
  const fileDir = lastSlash === -1 ? '' : relativePath.slice(0, lastSlash);
  const dirSegments = fileDir === '' ? [] : fileDir.split('/');
  for (
    let start = 0;
    start <= dirSegments.length - DEFAULT_ATTACHMENT_FOLDER_SEGMENTS.length;
    start++
  ) {
    if (!defaultAttachmentFolderMatchesAt(dirSegments, start)) continue;
    if (hasDocumentInDir(dirSegments.slice(0, start).join('/'))) return true;
  }
  return false;
}

function pathHasAlwaysSkipSegment(relativePath: string, showOk?: boolean): boolean {
  const segments = relativePath.split('/');
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const canonicalSegment = segment.toLowerCase();
    if (!ALWAYS_SKIP_DIRS.has(canonicalSegment)) continue;
    if (
      showOk &&
      canonicalSegment === OPENKNOWLEDGE_DIR &&
      !OK_ALWAYS_SKIP_CHILDREN.has((segments[i + 1] ?? '').toLowerCase())
    ) {
      continue;
    }
    return true;
  }
  return false;
}

export function isSkillBundlePathWithheld(below: string): boolean {
  return pathHasAlwaysSkipSegment(below) || isAlwaysSkipFile(below);
}

function skillDescendantIsSkipped(relativePath: string, root: string): boolean {
  return isSkillBundlePathWithheld(relativePath.slice(root.length + 1));
}

function isSkillContentFile(relativePath: string): boolean {
  return (
    relativePath.startsWith(`${LEGACY_SKILL_STORE_ROOT}/`) &&
    !skillDescendantIsSkipped(relativePath, LEGACY_SKILL_STORE_ROOT)
  );
}

function isSkillContentAncestorDir(relativePath: string): boolean {
  return (
    relativePath === OPENKNOWLEDGE_DIR ||
    relativePath === LEGACY_SKILL_STORE_ROOT ||
    isSkillContentFile(relativePath)
  );
}

const WATCHER_CARVE_OUT_CAPABLE_DIRS = new Set<string>([OPENKNOWLEDGE_DIR, ...EDITOR_HOST_DIRS]);
const WATCHER_SAFE_BUILTIN_SKIP_DIRS = new Set(
  [...BUILTIN_SKIP_DIRS].filter((dir) => !WATCHER_CARVE_OUT_CAPABLE_DIRS.has(dir)),
);

export const WATCHER_STRUCTURAL_IGNORE_DIRS = [
  '.git',
  'node_modules',
  `${OPENKNOWLEDGE_DIR}/local`,
  `${OPENKNOWLEDGE_DIR}/worktrees`,
  RETIRED_CONFIG_DIR,
] as const;

export function isStructurallyUnwatched(relativePath: string): boolean {
  const bounded = `/${relativePath}/`;
  return WATCHER_STRUCTURAL_IGNORE_DIRS.some((dir) => bounded.includes(`/${dir}/`));
}

const WATCHER_STRUCTURAL_IGNORE_GLOBS = WATCHER_STRUCTURAL_IGNORE_DIRS.flatMap((dir) => [
  dir,
  `${dir}/**`,
  `**/${dir}`,
  `**/${dir}/**`,
]);

function watcherPatternIsConfinedToAlwaysSkippedTree(pattern: string): boolean {
  const segments = pattern.replace(/^\/+/, '').replace(/\/+$/, '').split('/');
  if (segments.includes('..')) return false;

  if (segments.some((segment) => WATCHER_SAFE_BUILTIN_SKIP_DIRS.has(segment))) {
    return true;
  }

  return segments.some(
    (segment, index) =>
      isReservedConfigSegment(segment) &&
      OK_ALWAYS_SKIP_CHILDREN.has((segments[index + 1] ?? '').toLowerCase()),
  );
}

const WATCHER_MANAGED_CONTENT_PROBES = [
  '.gitignore',
  OPENKNOWLEDGE_DIR,
  `${OPENKNOWLEDGE_DIR}/config.yml`,
  `${OPENKNOWLEDGE_DIR}/.gitignore`,
  `${OPENKNOWLEDGE_DIR}/schemas/frontmatter.json`,
  `${OPENKNOWLEDGE_DIR}/skills/example/SKILL.md`,
  ...EDITOR_HOST_DIRS.flatMap((dir) => [dir, `${dir}/skills/example/SKILL.md`]),
] as const;

function patternIsUnsafeForWatcherIgnore(pattern: string): boolean {
  const candidate = pattern.trim();
  if (!candidate || candidate.startsWith('!') || candidate.startsWith('#')) return false;
  const segments = candidate.replace(/^\/+/, '').replace(/\/+$/, '').split('/');
  if (segments.includes('..')) return true;
  if (watcherPatternIsConfinedToAlwaysSkippedTree(candidate)) return false;
  if (segments.some((segment) => WATCHER_CARVE_OUT_CAPABLE_DIRS.has(segment))) return true;

  try {
    const matcher = ignore().add(candidate);
    return WATCHER_MANAGED_CONTENT_PROBES.some((path) => matcher.ignores(path));
  } catch {
    return true;
  }
}

function buildWatcherIgnoreGlobs(patterns: readonly string[]): string[] {
  const retained = patterns.filter(
    (pattern) =>
      pattern.length > 0 &&
      !pattern.startsWith('!') &&
      !pattern.startsWith('#') &&
      !patternIsUnsafeForWatcherIgnore(pattern),
  );
  return [...new Set([...retained, ...WATCHER_STRUCTURAL_IGNORE_GLOBS])];
}

export function isShareableOpenKnowledgeArtifact(relativePath: string): boolean {
  const segments = relativePath.split('/');
  const n = segments.length;
  if (segments[0] === OPENKNOWLEDGE_DIR) {
    if (n === 2 && (segments[1] === 'config.yml' || segments[1] === '.gitignore')) return true;
    if (n === 3 && segments[1] === 'schemas' && segments[2].toLowerCase().endsWith('.json')) {
      return true;
    }
  }
  return false;
}

export function isOpenKnowledgeSidecarPath(relativePath: string): boolean {
  return relativePath.split('/').some((segment) => isReservedConfigSegment(segment));
}

function isUnderAnySkillRoot(relativePath: string, roots: ReadonlySet<string>): boolean {
  for (const root of roots) {
    if (relativePath === root || relativePath.startsWith(`${root}/`)) return true;
  }
  return false;
}

function hasExactSkillManifest(contentDir: string, document: string): boolean {
  const path = join(contentDir, document);
  try {
    return (
      lstatSync(path, { throwIfNoEntry: false })?.isFile() === true &&
      readdirSync(dirname(path)).includes('SKILL.md')
    );
  } catch (err) {
    log.warn({ path, err }, 'Failed to inspect skill companion manifest');
    return false;
  }
}

async function probeSkillManifest(contentDir: string, document: string): Promise<boolean> {
  const path = join(contentDir, document);
  try {
    const stat = await lstat(path).catch((err: unknown) => {
      if (boundedErrnoCode(err) === 'ENOENT') return undefined;
      throw err;
    });
    return stat?.isFile() === true && (await readdir(dirname(path))).includes('SKILL.md');
  } catch (err) {
    log.warn({ path, err }, 'Failed to inspect skill companion manifest');
    return false;
  }
}

function isInPlaceSkillFile(relativePath: string, dirs: ReadonlySet<string>): boolean {
  if (dirs.size === 0) return false;
  for (const d of dirs) {
    if (relativePath.startsWith(`${d}/`) && !skillDescendantIsSkipped(relativePath, d)) {
      return true;
    }
  }
  return false;
}

function isInPlaceSkillAncestorDir(relativePath: string, dirs: ReadonlySet<string>): boolean {
  if (dirs.size === 0) return false;
  for (const d of dirs) {
    if (
      d === relativePath ||
      d.startsWith(`${relativePath}/`) ||
      (relativePath.startsWith(`${d}/`) && !skillDescendantIsSkipped(relativePath, d))
    ) {
      return true;
    }
  }
  return false;
}

const BUILTIN_SKIP_FILES = new Set<string>([
  '.ds_store',
  '.localized',
  'thumbs.db',
  'desktop.ini',
  '.directory',
]);

const BUILTIN_SKIP_FILE_PREFIXES = ['~$'] as const;
const BUILTIN_SKIP_FILE_SUFFIXES = ['.tmp'] as const;

export function isAlwaysSkipFile(relativePath: string): boolean {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1).toLowerCase();
  return (
    BUILTIN_SKIP_FILES.has(name) ||
    isAppleDoubleSidecarPath(name) ||
    BUILTIN_SKIP_FILE_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    BUILTIN_SKIP_FILE_SUFFIXES.some((suffix) => name.endsWith(suffix))
  );
}

type FloorVerdict =
  | { readonly decided: true; readonly withheld: boolean }
  | { readonly decided: false };

const WITHHELD = { decided: true, withheld: true } as const satisfies FloorVerdict;
const ADMITTED = { decided: true, withheld: false } as const satisfies FloorVerdict;
const UNDECIDED = { decided: false } as const satisfies FloorVerdict;

function decideFolderStructurallyWithheld(
  relativePath: string,
  admitsSkill: (relativePath: string) => boolean,
): FloorVerdict {
  if (isReservedForUserTree(stripDocExtension(relativePath))) return WITHHELD;
  if (isSkillContentFile(relativePath) || admitsSkill(relativePath)) return ADMITTED;
  if (pathHasAlwaysSkipSegment(relativePath)) return WITHHELD;
  return UNDECIDED;
}

function decideStructurallyWithheld(
  relativePath: string,
  admitsSkill: (relativePath: string) => boolean,
): FloorVerdict {
  const verdict = decideFolderStructurallyWithheld(relativePath, admitsSkill);
  if (verdict.decided || !isAlwaysSkipFile(relativePath)) return verdict;
  return WITHHELD;
}

function decideAlwaysWithheld(
  relativePath: string,
  admitsInPlaceSkill: (relativePath: string) => boolean,
  readHead?: ReadFileHead,
): FloorVerdict {
  if (isSecretPath(relativePath, readHead)) return WITHHELD;
  return decideStructurallyWithheld(relativePath, admitsInPlaceSkill);
}

export function isPathAlwaysWithheld(relativePath: string, readHead?: ReadFileHead): boolean {
  const verdict = decideAlwaysWithheld(relativePath, () => false, readHead);
  return verdict.decided && verdict.withheld;
}

function isSkillBundleFileByName(relativePath: string): boolean {
  return SERVED_SKILL_ROOTS.some(({ root }) => {
    if (!relativePath.startsWith(`${root}/`)) return false;
    const bundle = relativePath.slice(root.length + 1);
    const nameEnd = bundle.indexOf('/');
    return nameEnd > 0 && !isSkillBundlePathWithheld(bundle.slice(nameEnd + 1));
  });
}

const ALWAYS_SKIP_SHORT_NAME = shortNamePattern(ALWAYS_SKIP_DIRS);

function isStructurallyWithheldInbound(relativePath: string): boolean {
  const verdict = decideStructurallyWithheld(relativePath, isSkillBundleFileByName);
  return verdict.decided && verdict.withheld;
}

function isFolderStructurallyWithheldInbound(relativePath: string): boolean {
  const verdict = decideFolderStructurallyWithheld(relativePath, isSkillBundleFileByName);
  return verdict.decided && verdict.withheld;
}

function isNeverSyncedInbound(
  relativePath: string,
  structurallyWithheld: (relativePath: string) => boolean,
): boolean {
  const resolved = relativePath.split('/').map(foldNameAsResolved);
  return (
    resolved.some((segment) => ALWAYS_SKIP_SHORT_NAME.test(segment)) ||
    structurallyWithheld(relativePath) ||
    structurallyWithheld(resolved.join('/'))
  );
}

export function isNeverSyncedInboundPath(relativePath: string): boolean {
  return isNeverSyncedInbound(relativePath, isStructurallyWithheldInbound);
}

export function isNeverSyncedInboundFolder(relativePath: string): boolean {
  return isNeverSyncedInbound(relativePath, isFolderStructurallyWithheldInbound);
}

const LOCAL_VIEW_HIDDEN_DIRS: ReadonlySet<string> = new Set(DEPENDENCY_AND_BUILD_DIRS);

export function isLocalOnlyViewPath(relativePath: string): boolean {
  const segments = relativePath.split('/');
  if (!segments.some((segment) => segment.startsWith('.'))) return false;
  if (segments.some((segment) => LOCAL_VIEW_HIDDEN_DIRS.has(segment))) return false;
  if (isAlwaysSkipFile(relativePath)) return false;
  return (
    isNeverSyncedInboundPath(relativePath) ||
    isReservedBrainStatePath(relativePath) ||
    isSecretPath(relativePath)
  );
}

const VCS_AND_DEPENDENCY_SHORT_NAME = shortNamePattern(VCS_AND_DEPENDENCY_DIRS);

function pathHasVcsOrDependencyDirSegment(relativePath: string): boolean {
  return relativePath.split('/').some((segment) => {
    const resolved = foldNameAsResolved(segment);
    return (
      FOLDED_VCS_AND_DEPENDENCY_DIRS.has(resolved) ||
      isGitDirName(resolved) ||
      VCS_AND_DEPENDENCY_SHORT_NAME.test(resolved)
    );
  });
}

export function isPathWithheldFromReads(relativePath: string, readHead?: ReadFileHead): boolean {
  return (
    isSecretPathOrAlias(relativePath, readHead) || pathHasVcsOrDependencyDirSegment(relativePath)
  );
}

function readFileHead(path: string): Uint8Array | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    if (!fstatSync(fd).isFile()) return undefined;
    const head = new Uint8Array(SECRET_FILE_HEAD_BYTES);
    return head.subarray(0, readSync(fd, head, 0, head.length, 0));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function secretFileHeadAt(contentDir: string, relativePath: string): ReadFileHead {
  return () => readFileHead(join(contentDir, relativePath));
}

function isSingleDocAncestorDir(relativeDir: string, singleDocRelPath: string): boolean {
  return singleDocRelPath === relativeDir || singleDocRelPath.startsWith(`${relativeDir}/`);
}

/**
 * Consulted by both `isExcluded` and `isDirExcluded` so a walker pruning directories and a caller
 * classifying a single path agree (precedent #content-filter-decides-scope).
 */
function createDescendantBrainGate(
  contentDir: string,
  singleDocRelPath: string | undefined,
  isContentScopeExcluded?: (absolutePath: string) => boolean,
): {
  isInside: (relativePath: string, regularFile: boolean) => boolean;
  reset: () => void;
} {
  const enabled = singleDocRelPath === undefined;
  const cache = new Map<string, boolean>();

  function isRoot(absoluteDir: string): boolean {
    const cached = cache.get(absoluteDir);
    if (cached !== undefined) return cached;
    let hit: boolean;
    try {
      hit = isProjectRoot(absoluteDir);
    } catch {
      return false;
    }
    cache.set(absoluteDir, hit);
    return hit;
  }

  return {
    isInside(relativePath: string, regularFile: boolean): boolean {
      if (!enabled || relativePath === '') return false;
      if (isContentScopeExcluded?.(resolve(contentDir, relativePath))) return true;
      const segments = relativePath.split('/');
      if (regularFile) segments.pop();
      let prefix = contentDir;
      for (const segment of segments) {
        prefix = join(prefix, segment);
        if (isRoot(prefix)) return true;
      }
      return false;
    },
    reset(): void {
      cache.clear();
    },
  };
}

const IGNORE_FILE = '.gitignore';

/**
 * Mirroring these into `ContentFilter` keeps the sync walker and `git add` agreed on scope
 * (precedent #content-filter-decides-scope).
 */
function loadGitExcludeSources(brainDir: string, bytesAcc: { value: number }): string[] {
  const patterns: string[] = [];
  for (const path of gitExcludeFilePaths(brainDir))
    appendExcludeFileIfExists(path, bytesAcc, patterns, 'Git exclude file');
  return patterns;
}

const GIT_PROBE_TIMEOUT_MS = 5_000;

export const GIT_EXCLUDE_PROBES_ALLOWANCE_MS = 2 * GIT_PROBE_TIMEOUT_MS;

function gitExcludeFilePaths(brainDir: string): readonly string[] {
  const commonDir = readGitCommonDirSync(brainDir);
  if (commonDir === null) return [];
  return gitExcludePaths(commonDir, resolveGlobalExcludesfileSync(brainDir));
}

function gitExcludePaths(commonDir: string, globalExcludePath: string | null): readonly string[] {
  const paths = [join(commonDir, 'info', 'exclude')];
  if (globalExcludePath !== null) paths.push(globalExcludePath);
  return paths;
}

async function loadGitExcludeSourcesAsync(
  brainDir: string,
  bytesAcc: { value: number },
): Promise<string[]> {
  const commonDir = await readGitCommonDirAsync(brainDir);
  if (commonDir === null) return [];

  const patterns: string[] = [];
  const globalExcludePath = await resolveGlobalExcludesfileAsync(brainDir);
  for (const path of gitExcludePaths(commonDir, globalExcludePath))
    await appendExcludeFileIfExistsAsync(path, bytesAcc, patterns, 'Git exclude file');

  return patterns;
}

function readGitCommonDirSync(brainDir: string): string | null {
  const probe = spawnSync(
    gitExecutable(),
    ['rev-parse', '--git-common-dir'],
    withHiddenWindowsConsole({
      cwd: brainDir,
      encoding: 'utf-8',
      timeout: GIT_PROBE_TIMEOUT_MS,
    }),
  );
  if (probe.error !== undefined || probe.status === null) return readGitCommonDirFromDisk(brainDir);
  if (probe.status !== 0 || !probe.stdout) return null;
  return resolve(brainDir, probe.stdout.trim());
}

export async function readGitCommonDirAsync(brainDir: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      gitExecutable(),
      ['rev-parse', '--git-common-dir'],
      withHiddenWindowsConsole({
        cwd: brainDir,
        encoding: 'utf-8',
        timeout: GIT_PROBE_TIMEOUT_MS,
      }),
    );
    if (!stdout) return null;
    return resolve(brainDir, stdout.trim());
  } catch (error) {
    if (gitExitedWithStatus(error)) return null;
    return readGitCommonDirFromDisk(brainDir);
  }
}

function gitExitedWithStatus(error: unknown): boolean {
  return error instanceof Error && 'code' in error && typeof error.code === 'number';
}

function readGitCommonDirFromDisk(brainDir: string): string | null {
  const found = discoverGitRepository(brainDir);
  if (found.kind !== 'repository') return null;
  const commonDir = found.repository.readCommonDir();
  return commonDir.kind === 'resolved' ? commonDir.path : null;
}

function resolveGlobalExcludesfileSync(brainDir: string): string | null {
  const configProbe = spawnSync(
    gitExecutable(),
    ['config', '--get', '--type=path', 'core.excludesfile'],
    withHiddenWindowsConsole({
      cwd: brainDir,
      encoding: 'utf-8',
      timeout: GIT_PROBE_TIMEOUT_MS,
    }),
  );
  if (configProbe.status === 0 && configProbe.stdout) {
    const raw = configProbe.stdout.trim();
    if (raw) return raw;
  }
  return xdgGlobalIgnoreDefault();
}

async function resolveGlobalExcludesfileAsync(brainDir: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      gitExecutable(),
      ['config', '--get', '--type=path', 'core.excludesfile'],
      withHiddenWindowsConsole({
        cwd: brainDir,
        encoding: 'utf-8',
        timeout: GIT_PROBE_TIMEOUT_MS,
      }),
    );
    const raw = stdout.trim();
    if (raw) return raw;
  } catch {}
  return xdgGlobalIgnoreDefault();
}

function xdgGlobalIgnoreDefault(): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg && xdg.length > 0 ? xdg : join(homedir(), '.config');
  return join(base, 'git', 'ignore');
}

function appendExcludeFileIfExists(
  path: string,
  bytesAcc: { value: number },
  patterns: string[],
  label: string,
): void {
  if (!existsSync(path)) return;
  try {
    const content = readFileSync(path, 'utf-8');
    bytesAcc.value += content.length;
    patterns.push(...parseIgnorePatterns(content));
  } catch (err) {
    log.warn({ path, err }, `Failed to read ${label} at ${path}`);
  }
}

async function appendExcludeFileIfExistsAsync(
  path: string,
  bytesAcc: { value: number },
  patterns: string[],
  label: string,
): Promise<void> {
  if (!existsSync(path)) return;
  try {
    const content = await readFileAsync(path, 'utf-8');
    bytesAcc.value += content.length;
    patterns.push(...parseIgnorePatterns(content));
  } catch (err) {
    log.warn({ path, err }, `Failed to read ${label} at ${path}`);
  }
}

export interface ContentFilterOptions {
  includeGitExcludes?: boolean;
  includeIgnoreRules?: boolean;
  normalizeIgnorePaths?: boolean;
  liveIgnoreFiles?: boolean;
  skipUnreadableIgnoreFiles?: boolean;
  projectDir: string;
  contentDir: string;
  isContentScopeExcluded?: (absolutePath: string) => boolean;
  singleDocRelPath?: string;
  inPlaceSkillDirs?: ReadonlySet<string>;
  skillRootPaths?: ReadonlySet<string>;
  rescanInPlaceSkillDirs?: (priorAdmission: ReadonlySet<string>) => ReadonlySet<string>;
  onAfterRebuild?: () => void;
  includeAssets?: boolean;
  textOnlyDocuments?: boolean;
}

interface IgnoreMatcher {
  add(patterns: readonly string[]): void;
  ignores(path: string): boolean;
  ignoresCanonical(path: string): boolean;
}

function createIgnoreMatcher(normalizePaths = false): IgnoreMatcher {
  const raw = ignore();
  if (!normalizePaths) {
    const ignores = (path: string) => raw.ignores(path);
    return {
      add(patterns) {
        raw.add(patterns);
      },
      ignores,
      ignoresCanonical: ignores,
    };
  }
  const canonical = ignore();
  const ignoresCanonical = (path: string) => canonical.ignores(path.normalize('NFC'));
  return {
    add(patterns) {
      raw.add(patterns);
      canonical.add(patterns.map((pattern) => pattern.normalize('NFC')));
    },
    ignores(path) {
      return ignoresCanonical(path) || raw.ignores(path);
    },
    ignoresCanonical,
  };
}

export type RebuildResult =
  | {
      ok: true;
      patternCount: number;
      nestedFileCount: number;
      bytes: number;
      durationMs: number;
    }
  | {
      ok: false;
      error: { message: string };
    };

interface ContentFilterCommonReadOpts {
  showOk?: boolean;
}

interface IgnoreFileReadOpts {
  includeBuiltinPaths?: boolean;
}

type ContentFilterReadOpts = ContentFilterCommonReadOpts & {
  bypassFilters?: boolean;
};

type ContentFilterFileReadOpts = ContentFilterReadOpts & {
  regularFile?: boolean;
};

type ContentFilterPathReadOpts = ContentFilterReadOpts & {
  readHead?: ReadFileHead;
};
export type ContentDiscoveryFilter = Pick<
  ContentFilter,
  'isExcluded' | 'isDirExcluded' | 'isPathIgnored' | 'isSkillFolderFile' | 'isExcludedByIgnoreFiles'
>;

export type ContentDiscoverySnapshot = ContentDiscoveryFilter &
  Pick<LiveContentFilter, 'isSkillFolderFileAsync'>;

export interface LiveContentFilter extends ContentFilter {
  createDiscoverySnapshot(): ContentDiscoverySnapshot;
  isSkillFolderFileAsync(relativePath: string): Promise<boolean>;
  isPhysicalReadExcluded(relativePath: string, directory: boolean): boolean;
}

export interface ContentFilter {
  isExcluded(relativePath: string, opts?: ContentFilterFileReadOpts): boolean;
  isDirExcluded(relativePath: string, opts?: ContentFilterReadOpts): boolean;
  isPathIgnored(relativePath: string, opts?: ContentFilterPathReadOpts): boolean;
  isSkillFolderFile(relativePath: string): boolean;
  isUnderSkillRoot(relativePath: string): boolean;
  isExcludedByIgnoreFiles(relativePath: string, opts?: IgnoreFileReadOpts): boolean;
  getWatcherIgnoreGlobs(): string[];
  incrementMdDir(dir: string): void;
  decrementMdDir(dir: string): void;
  rebuildDirCount(): void;
  rebuildIgnorePatterns(): Promise<RebuildResult>;

  refreshInPlaceSkillDirs(): void;
  inPlaceSkillDirsFingerprint(): string;
  peekFreshInPlaceSkillDirsFingerprint(): string;
}

function createSkillRescanReporter(): { failed(err: unknown): void; succeeded(): void } {
  let faulted = false;
  return {
    failed(err) {
      incrementInPlaceSkillRescanFailures();
      if (faulted) return;
      faulted = true;
      log.warn(
        { err },
        'in-place skill re-scan failed; the previous allow-list stays until a re-scan succeeds, and further failures are only counted',
      );
    },
    succeeded() {
      if (!faulted) return;
      faulted = false;
      log.info({}, 'in-place skill re-scan works again');
    },
  };
}

function isPhysicalReadExcluded(filter: ContentFilter, path: string, directory: boolean): boolean {
  if (isPathWithheldFromReads(path)) return true;
  if (filter.isExcludedByIgnoreFiles(directory ? `${path}/` : path, { includeBuiltinPaths: true }))
    return true;
  if (directory) return filter.isDirExcluded(path);
  const artifact = isShareableOpenKnowledgeArtifact(path);
  if (!artifact && filter.isPathIgnored(path)) return true;
  if (!artifact && isSupportedDocFile(path) && filter.isExcluded(path)) return true;
  for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) {
    if (artifact && parent.split('/').includes(OPENKNOWLEDGE_DIR)) continue;
    if (filter.isDirExcluded(parent)) return true;
  }
  return false;
}

export class IgnoreFileReadError extends Error {
  readonly code?: string;
  readonly path?: string;

  constructor(message?: string, cause?: unknown) {
    super(
      message ?? (cause instanceof Error ? cause.message : 'An ignore file could not be read'),
      { cause },
    );
    this.name = 'IgnoreFileReadError';
    if (cause instanceof Error) {
      if ('code' in cause && typeof cause.code === 'string') this.code = cause.code;
      if ('path' in cause && typeof cause.path === 'string') this.path = cause.path;
    }
  }
}

export const IGNORE_POLICY_UNAVAILABLE_ERRNOS = [
  'EACCES',
  'EPERM',
  'EMFILE',
  'ENFILE',
  'EIO',
  'ELOOP',
  'ENOSPC',
  'EDQUOT',
  'EROFS',
] as const;

export class IgnorePolicyUnavailableError extends IgnoreFileReadError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options?.cause);
    this.name = 'IgnorePolicyUnavailableError';
  }
}

export class AmbiguousIgnoreDirectoryError extends IgnorePolicyUnavailableError {
  constructor() {
    super('Ignore policy directory spelling is ambiguous');
    this.name = 'AmbiguousIgnoreDirectoryError';
  }
}

export class NonRegularIgnoreFileError extends IgnorePolicyUnavailableError {
  constructor() {
    super('An ignore file is not a regular file');
    this.name = 'NonRegularIgnoreFileError';
  }
}

function readLiveIgnoreFile(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return null;
    throw new IgnoreFileReadError(undefined, error);
  }
  try {
    try {
      if (!fstatSync(fd).isFile()) throw new NonRegularIgnoreFileError();
      return readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof IgnoreFileReadError) throw error;
    throw new IgnoreFileReadError(undefined, error);
  }
}

interface LiveIgnoreReader {
  read(path: string): boolean;
  folderInputs(folder: string): readonly FolderInput[];
  forkSnapshot(): LiveIgnoreReader;
}

type FolderInput = string | boolean | symbol | null;

const DIRECTORY_MISSING = Symbol('directory missing');
const DIRECTORY_GONE_ERRNOS = ['ENOENT', 'ENOTDIR', 'EBADF'] as const;
const DIRECTORY_UNREADABLE = Symbol('directory unreadable');
const GIT_EXCLUDES = Symbol('git excludes');

function createLiveIgnoreReader(opts: ContentFilterOptions) {
  if (opts.includeAssets !== false)
    throw new TypeError('Live ignore files require a document-only filter');
  const root = opts.projectDir;
  const contentRelative = relative(root, opts.contentDir);
  if (isRelativePathOutsideRoot(contentRelative, 'native'))
    throw new TypeError('Live ignore files require content within the project root');
  const gitInputs =
    opts.includeGitExcludes === false || opts.includeIgnoreRules === false
      ? []
      : gitExcludeFilePaths(root);
  const skippedCodes = new Set<string>();
  const skipsUnreadable = (error: unknown): boolean => {
    if (opts.skipUnreadableIgnoreFiles !== true) return false;
    const code = boundedErrnoCode(error) ?? (error instanceof Error ? error.name : 'unknown');
    if (!skippedCodes.has(code)) {
      skippedCodes.add(code);
      log.warn(
        { code, outcome: 'rules-skipped' },
        'An ignore file could not be read; its rules are skipped',
      );
    }
    return true;
  };
  const readRuleFile = (path: string): string | null => {
    try {
      return readLiveIgnoreFile(path);
    } catch (error) {
      if (error instanceof IgnoreFileReadError && skipsUnreadable(error)) return null;
      throw error;
    }
  };
  const createReader = (snapshot: boolean): LiveIgnoreReader => {
    interface Directory {
      readonly canonical: string;
      readonly spelling: string;
    }
    const files = new Map<string, { value: string | null } | { error: unknown }>();
    const directories = new Map<string, { value: Directory } | { error: unknown }>();
    const readFile = (path: string): string | null => {
      if (!snapshot) return readRuleFile(path);
      const cached = files.get(path);
      if (cached !== undefined) {
        if ('error' in cached) throw cached.error;
        return cached.value;
      }
      try {
        const value = readRuleFile(path);
        files.set(path, { value });
        return value;
      } catch (error) {
        files.set(path, { error });
        throw error;
      }
    };
    const recoverEquivalentDirectory = (
      path: string,
      requested: string,
      missing: unknown,
    ): Directory => {
      const parent = dirname(path);
      const entries = readdirSync(parent);
      const normalized = requested.normalize('NFC');
      const [stored, ...others] = entries.filter((name) => name.normalize('NFC') === normalized);
      if (stored === undefined) throw missing;
      if (others.length > 0) throw new AmbiguousIgnoreDirectoryError();
      return { canonical: realpathSync.native(join(parent, stored)), spelling: stored };
    };
    const resolveDirectory = (path: string): Directory => {
      const requested = basename(path);
      if (!opts.normalizeIgnorePaths || path === root)
        return { canonical: realpathSync.native(path), spelling: requested };
      let canonical: string;
      try {
        canonical = realpathSync.native(path);
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
        return recoverEquivalentDirectory(path, requested, error);
      }
      const stored = basename(canonical);
      if (
        stored === requested ||
        dirname(canonical) !== dirname(path) ||
        lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true
      )
        return { canonical, spelling: requested };
      return { canonical, spelling: stored };
    };
    const canonicalPath = (path: string): Directory => {
      if (!snapshot) return resolveDirectory(path);
      const cached = directories.get(path);
      if (cached !== undefined) {
        if ('error' in cached) throw cached.error;
        return cached.value;
      }
      try {
        const value = resolveDirectory(path);
        directories.set(path, { value });
        return value;
      } catch (error) {
        directories.set(path, { error });
        throw error;
      }
    };
    type PathMatcher = Pick<IgnoreMatcher, 'ignores' | 'ignoresCanonical'>;
    const matcherFor = (patterns: readonly string[]): PathMatcher => {
      const build = () => {
        const next = createIgnoreMatcher(opts.normalizeIgnorePaths);
        next.add(patterns);
        return next;
      };
      let matcher = build();
      let queries = 0;
      const current = () => {
        if (queries === 256) {
          matcher = build();
          queries = 0;
        }
        queries++;
        return matcher;
      };
      return {
        ignores: (path) => current().ignores(path),
        ignoresCanonical: (path) => current().ignoresCanonical(path),
      };
    };
    interface Layer {
      readonly parent: Layer | null;
      readonly directory: string;
      readonly canonical: string;
      readonly git: string | null;
      readonly patterns: readonly string[];
      readonly ig: PathMatcher;
      readonly requestedPatterns: readonly string[];
      readonly requestedIg: PathMatcher;
    }
    const rootPatterns = ['.git'];
    const rootIg = matcherFor(rootPatterns);
    const empty: Layer = {
      parent: null,
      directory: '',
      canonical: root,
      git: null,
      patterns: rootPatterns,
      ig: rootIg,
      requestedPatterns: rootPatterns,
      requestedIg: rootIg,
    };
    const layers = new Map<string, Layer>();
    let lastGitBytes: readonly (string | null)[] = [];
    let gitPatterns: readonly string[] = [];
    let gitGeneration = 0;
    const gitMatchers = new WeakMap<PathMatcher, { generation: number; matcher: PathMatcher }>();
    interface Resolution {
      readonly layer: Layer;
      readonly requested: string;
      readonly inputs: readonly FolderInput[];
    }
    const resolutions = new Map<string, Resolution>();
    const ignoredAt = (
      layer: Layer,
      requested: string,
      ig: PathMatcher,
      requestedIg: PathMatcher,
      requestedPath: string,
    ) => {
      const storedPath = `${layer.directory}${requestedPath.slice(requested.length)}`;
      if (requestedIg !== ig)
        return requestedIg.ignoresCanonical(requestedPath) || ig.ignoresCanonical(storedPath);
      if (ig.ignores(requestedPath)) return true;
      return storedPath !== requestedPath && ig.ignoresCanonical(storedPath);
    };
    const resolve = (folder: string): Resolution => {
      const known = resolutions.get(folder);
      if (known !== undefined) return known;
      let layer = empty;
      let requested = '';
      const inputs: FolderInput[] = [];
      const segments = folder === '' ? [] : folder.split('/');
      const directories = [
        '',
        ...segments.map((_, index) => segments.slice(0, index + 1).join('/')),
      ];
      for (const directory of directories) {
        if (
          directory !== '' &&
          (ignoredAt(layer, requested, layer.ig, layer.requestedIg, directory) ||
            ignoredAt(layer, requested, layer.ig, layer.requestedIg, `${directory}/`))
        )
          break;
        let resolved: Directory;
        try {
          resolved = canonicalPath(
            directory === ''
              ? root
              : join(layer.canonical, directory.slice(directory.lastIndexOf('/') + 1)),
          );
        } catch (error) {
          if (DIRECTORY_GONE_ERRNOS.some((code) => code === boundedErrnoCode(error))) {
            inputs.push(DIRECTORY_MISSING);
            break;
          }
          if (
            (error instanceof IgnoreFileReadError ||
              IGNORE_POLICY_UNAVAILABLE_ERRNOS.some((code) => code === boundedErrnoCode(error))) &&
            skipsUnreadable(error)
          ) {
            inputs.push(DIRECTORY_UNREADABLE);
            break;
          }
          throw error;
        }
        const { canonical } = resolved;
        inputs.push(canonical, resolved.spelling);
        const policyDirectory =
          directory === ''
            ? ''
            : layer.directory === ''
              ? resolved.spelling
              : `${layer.directory}/${resolved.spelling}`;
        const within = relative(root, canonical);
        if (isRelativePathOutsideRoot(within, 'native')) break;
        const git = readFile(join(canonical, '.gitignore'));
        inputs.push(git);
        const cached = layers.get(directory);
        layers.delete(directory);
        if (
          cached !== undefined &&
          cached.parent === layer &&
          cached.directory === policyDirectory &&
          cached.canonical === canonical &&
          cached.git === git
        ) {
          layer = cached;
        } else {
          const added = git === null ? [] : parseIgnorePatterns(git);
          const extend = (base: readonly string[], ig: PathMatcher, anchor: string) => {
            if (added.length === 0) return { patterns: base, ig };
            const patterns = [
              ...base,
              ...added.map((pattern) => (anchor === '' ? pattern : prefixPattern(pattern, anchor))),
            ];
            return { patterns, ig: matcherFor(patterns) };
          };
          const stored = extend(layer.patterns, layer.ig, policyDirectory);
          const requestedFrame =
            directory === policyDirectory
              ? stored
              : extend(layer.requestedPatterns, layer.requestedIg, directory);
          layer = {
            parent: layer,
            directory: policyDirectory,
            canonical,
            git,
            patterns: stored.patterns,
            ig: stored.ig,
            requestedPatterns: requestedFrame.patterns,
            requestedIg: requestedFrame.ig,
          };
        }
        requested = directory;
        layers.set(directory, layer);
        if (layers.size > 128) {
          const oldest = layers.keys().next();
          if (!oldest.done) layers.delete(oldest.value);
        }
      }
      const gitBytes = gitInputs.map(readFile);
      inputs.push(GIT_EXCLUDES, ...gitBytes);
      if (
        gitBytes.length !== lastGitBytes.length ||
        gitBytes.some((bytes, index) => bytes !== lastGitBytes[index])
      ) {
        lastGitBytes = gitBytes;
        gitPatterns = gitBytes.flatMap((bytes) =>
          bytes === null ? [] : parseIgnorePatterns(bytes),
        );
        gitGeneration++;
      }
      const resolution = { layer, requested, inputs };
      if (snapshot) resolutions.set(folder, resolution);
      return resolution;
    };
    const withGitExcludes = (ig: PathMatcher, patterns: readonly string[]) => {
      if (gitPatterns.length === 0) return ig;
      const cached = gitMatchers.get(ig);
      if (cached?.generation === gitGeneration) return cached.matcher;
      const matcher = matcherFor([...patterns, ...gitPatterns]);
      gitMatchers.set(ig, { generation: gitGeneration, matcher });
      return matcher;
    };
    const read = (path: string) => {
      const slash = path.lastIndexOf('/');
      const { layer, requested } = resolve(slash < 0 ? '' : path.slice(0, slash));
      const matcher = withGitExcludes(layer.ig, layer.patterns);
      return ignoredAt(
        layer,
        requested,
        matcher,
        layer.requestedIg === layer.ig
          ? matcher
          : withGitExcludes(layer.requestedIg, layer.requestedPatterns),
        path,
      );
    };
    const policyUnavailable = (error: unknown): never => {
      if (error instanceof IgnorePolicyUnavailableError) throw error;
      if (
        error instanceof Error &&
        'code' in error &&
        typeof error.code === 'string' &&
        IGNORE_POLICY_UNAVAILABLE_ERRNOS.some((code) => code === error.code)
      )
        throw new IgnorePolicyUnavailableError('Ignore policy could not be read', {
          cause:
            error instanceof IgnoreFileReadError && error.cause instanceof Error
              ? error.cause
              : error,
        });
      throw error;
    };
    return {
      read(path) {
        try {
          return read(path);
        } catch (error) {
          return policyUnavailable(error);
        }
      },
      folderInputs(folder) {
        try {
          return resolve(folder).inputs;
        } catch (error) {
          return policyUnavailable(error);
        }
      },
      forkSnapshot: () => createReader(true),
    };
  };
  return createReader(false);
}

export function createContentFilter(
  opts: ContentFilterOptions & { liveIgnoreFiles: true },
): LiveContentFilter;
export function createContentFilter(opts: ContentFilterOptions): ContentFilter;
export function createContentFilter(opts: ContentFilterOptions): ContentFilter {
  if (!opts.liveIgnoreFiles) return createContentFilterWithReader(opts, null);
  const nativeOptions = {
    ...opts,
    projectDir: realpathSync.native(opts.projectDir),
    contentDir: realpathSync.native(opts.contentDir),
  };
  return createContentFilterWithReader(nativeOptions, createLiveIgnoreReader(nativeOptions));
}

interface FolderVerdicts {
  readonly folder: string;
  readonly token: readonly FolderInput[];
  readonly excluded: Map<string, boolean>;
}

interface RegularFileVerdicts {
  readonly folders: Map<string, FolderVerdicts>;
  size: number;
}

const MAX_REMEMBERED_VERDICTS = 1 << 18;

function sameInputs(a: readonly FolderInput[], b: readonly FolderInput[]): boolean {
  return a.length === b.length && a.every((input, index) => input === b[index]);
}

function createContentFilterWithReader(
  opts: ContentFilterOptions,
  liveIgnore: LiveIgnoreReader | null,
  snapshot?: { readonly verdicts: RegularFileVerdicts | undefined },
): LiveContentFilter {
  const { projectDir: brainDir, contentDir, onAfterRebuild, singleDocRelPath } = opts;
  const includeAssets = opts.includeAssets ?? true;
  const textOnlyDocuments = opts.textOnlyDocuments === true;
  let inPlaceSkillDirs: ReadonlySet<string> = opts.inPlaceSkillDirs ?? new Set();
  const skillRescan = createSkillRescanReporter();
  const skillRootPaths: ReadonlySet<string> = opts.skillRootPaths ?? new Set();
  const descendantBrains = createDescendantBrainGate(
    contentDir,
    singleDocRelPath,
    opts.isContentScopeExcluded,
  );

  const contentRelPrefix = toPosix(relative(brainDir, contentDir));
  const contentOutsideBrain = isOutsideIgnoreScope(contentRelPrefix);

  let ig: IgnoreMatcher;
  let rootIgnorePatterns: string[];
  let watcherIgnoreGlobs: string[];
  let lastPatternCount = 0;
  let lastNestedFileCount = 0;
  let lastBytes = 0;

  function buildPatternState(): {
    patternCount: number;
    nestedFileCount: number;
    bytes: number;
  } {
    const newIg = createIgnoreMatcher(opts.normalizeIgnorePaths);

    newIg.add(['.git']);

    const newRootPatterns: string[] = [];
    if (liveIgnore !== null || opts.includeIgnoreRules === false) {
      ig = newIg;
      rootIgnorePatterns = [];
      watcherIgnoreGlobs = [];
      return { patternCount: 0, nestedFileCount: 0, bytes: 0 };
    }
    let bytes = 0;
    let nestedFileCount = 0;

    const rootPath = join(brainDir, IGNORE_FILE);
    if (existsSync(rootPath)) {
      try {
        const content = readFileSync(rootPath, 'utf-8');
        bytes += content.length;
        const patterns = parseIgnorePatterns(content);
        newRootPatterns.push(...patterns);
        newIg.add(patterns);
      } catch (err) {
        log.warn({ path: rootPath, err }, `Failed to read ${IGNORE_FILE} at ${rootPath}`);
      }
    }

    if (contentRelPrefix && !contentOutsideBrain) {
      const contentPath = join(contentDir, IGNORE_FILE);
      if (existsSync(contentPath)) {
        try {
          const content = readFileSync(contentPath, 'utf-8');
          bytes += content.length;
          nestedFileCount++;
          const patterns = parseIgnorePatterns(content);
          newIg.add(patterns.map((p) => prefixPattern(p, contentRelPrefix)));
        } catch (err) {
          log.warn({ path: contentPath, err }, `Failed to read ${IGNORE_FILE} at ${contentPath}`);
        }
      }
    }

    const bytesAcc = { value: bytes };
    nestedFileCount += loadNestedIgnoreFiles(contentDir, brainDir, newIg, bytesAcc);
    bytes = bytesAcc.value;

    const gitExcludePatterns =
      opts.includeGitExcludes === false ? [] : loadGitExcludeSources(brainDir, bytesAcc);
    bytes = bytesAcc.value;
    if (gitExcludePatterns.length > 0) {
      newRootPatterns.push(...gitExcludePatterns);
      newIg.add(gitExcludePatterns);
    }

    const newWatcherGlobs = buildWatcherIgnoreGlobs(newRootPatterns);

    ig = newIg;
    rootIgnorePatterns = newRootPatterns;
    watcherIgnoreGlobs = newWatcherGlobs;
    lastPatternCount = newRootPatterns.length;
    lastNestedFileCount = nestedFileCount;
    lastBytes = bytes;

    return {
      patternCount: lastPatternCount,
      nestedFileCount: lastNestedFileCount,
      bytes: lastBytes,
    };
  }

  buildPatternState();

  const dirCount = new Map<string, number>();

  function isIgnored(relativePath: string): boolean {
    if (contentOutsideBrain) return false;
    const brainRelPath = contentRelPrefix ? `${contentRelPrefix}/${relativePath}` : relativePath;
    if (isRelativePathOutsideRoot(brainRelPath, 'posix')) return true;
    if (hasDotsOnlyLeadingSegment(brainRelPath) || opts.includeIgnoreRules === false) return false;
    return liveIgnore === null ? ig.ignores(brainRelPath) : liveIgnore.read(brainRelPath);
  }

  const refreshDirCount = (): void => {
    if (singleDocRelPath !== undefined || liveIgnore !== null) return;
    populateDirCount(contentDir, '', isIgnored, dirCount);
  };

  refreshDirCount();

  function isReservedDocName(relativePath: string): boolean {
    const docName = stripDocExtension(relativePath);
    return isReservedForUserTree(docName);
  }

  function isPathIgnored(relativePath: string, opts?: ContentFilterPathReadOpts): boolean {
    const floor = decideAlwaysWithheld(
      relativePath,
      (p) => isInPlaceSkillFile(p, inPlaceSkillDirs) && !isIgnored(p),
      opts?.readHead ?? secretFileHeadAt(contentDir, relativePath),
    );
    if (floor.decided) return floor.withheld;
    if (opts?.bypassFilters) return false;
    return isRejectedByConfigurableRules(relativePath);
  }

  function isRejectedByConfigurableRules(relativePath: string): boolean {
    for (const segment of relativePath.split('/')) {
      if (isBuiltinSkipDirName(segment)) return true;
    }

    if (contentOutsideBrain) return false;
    return isIgnored(relativePath);
  }

  const companionManifests = new Map<string, boolean>();
  const companionHasManifest = (document: string): boolean => {
    const known = companionManifests.get(document);
    if (known !== undefined) return known;
    const found = !isIgnored(document) && hasExactSkillManifest(contentDir, document);
    if (snapshot) companionManifests.set(document, found);
    return found;
  };
  const companionHasManifestAsync = async (document: string): Promise<boolean> => {
    const known = companionManifests.get(document);
    if (known !== undefined) return known;
    const found = !isIgnored(document) && (await probeSkillManifest(contentDir, document));
    if (snapshot) companionManifests.set(document, found);
    return found;
  };
  const skillManifestCandidates = (relativePath: string): string[] =>
    skillCompanionDocumentPaths(relativePath).filter(
      (document) => !skillDescendantIsSkipped(relativePath, document.slice(0, -'/SKILL.md'.length)),
    );
  const mayBeSkillFolderFile = (relativePath: string): boolean =>
    snapshot !== undefined || !isPathIgnored(relativePath);
  const admitsSkillFolderFile = (relativePath: string): boolean =>
    (snapshot === undefined || !isPathIgnored(relativePath)) &&
    !isSecretPath(relativePath, secretFileHeadAt(contentDir, relativePath)) &&
    !isReservedForUserTree(stripDocExtension(relativePath)) &&
    !isIgnored(relativePath) &&
    !descendantBrains.isInside(relativePath, false);

  const verdicts: RegularFileVerdicts | undefined =
    snapshot === undefined && liveIgnore !== null && opts.isContentScopeExcluded === undefined
      ? { folders: new Map(), size: 0 }
      : undefined;
  const checkedFolders = new Map<string, FolderVerdicts | null>();
  let skillDirsInput: string | undefined;
  const folderInputs = (reader: LiveIgnoreReader, folder: string): readonly FolderInput[] => {
    skillDirsInput ??= [...inPlaceSkillDirs].sort().join('\n');
    const brainFolder = contentRelPrefix
      ? folder === ''
        ? contentRelPrefix
        : `${contentRelPrefix}/${folder}`
      : folder;
    return [
      skillDirsInput,
      descendantBrains.isInside(folder, false),
      ...(contentOutsideBrain ? [] : reader.folderInputs(brainFolder)),
    ];
  };
  const folderVerdicts = (relativePath: string): FolderVerdicts | null => {
    const store = snapshot?.verdicts;
    if (store === undefined || liveIgnore === null) return null;
    const slash = relativePath.lastIndexOf('/');
    const folder = slash < 0 ? '' : relativePath.slice(0, slash);
    const checked = checkedFolders.get(folder);
    if (checked !== undefined) return checked;
    let inputs: readonly FolderInput[];
    try {
      inputs = folderInputs(liveIgnore, folder);
    } catch {
      checkedFolders.set(folder, null);
      return null;
    }
    const known = store.folders.get(folder);
    const current =
      known !== undefined && sameInputs(known.token, inputs)
        ? known
        : { folder, token: inputs, excluded: new Map<string, boolean>() };
    if (current !== known) {
      if (known !== undefined) store.size -= known.excluded.size;
      store.folders.set(folder, current);
    }
    checkedFolders.set(folder, current);
    return current;
  };
  const rememberVerdict = (entry: FolderVerdicts, relativePath: string, verdict: boolean) => {
    const store = snapshot?.verdicts;
    if (store === undefined) return;
    if (store.size >= MAX_REMEMBERED_VERDICTS) {
      store.folders.clear();
      store.size = 0;
    }
    if (store.folders.get(entry.folder) !== entry) return;
    entry.excluded.set(relativePath, verdict);
    store.size++;
  };

  function decideExcluded(
    relativePath: string,
    opts: ContentFilterFileReadOpts | undefined,
    readHead: ReadFileHead,
  ): boolean {
    if (isReservedDocName(relativePath)) return true;

    if (isSecretPath(relativePath, readHead)) return true;

    if (descendantBrains.isInside(relativePath, opts?.regularFile === true)) return true;

    if (
      !opts?.bypassFilters &&
      isUnderAnySkillRoot(relativePath, skillRootPaths) &&
      !isInPlaceSkillFile(relativePath, inPlaceSkillDirs)
    ) {
      return true;
    }

    if (
      !opts?.bypassFilters &&
      (isSkillContentFile(relativePath) ||
        (isInPlaceSkillFile(relativePath, inPlaceSkillDirs) && !isIgnored(relativePath)))
    ) {
      if (singleDocRelPath !== undefined) return relativePath !== singleDocRelPath;
      if (isSupportedDocFile(relativePath)) return false;
      if (textOnlyDocuments && isTextDocumentName(relativePath)) return false;
      if (!includeAssets) return true;
      const ext = extname(relativePath).slice(1).toLowerCase();
      return !LINKABLE_ASSET_EXTENSIONS.has(ext);
    }

    if (pathHasAlwaysSkipSegment(relativePath, opts?.showOk)) return true;

    if (isAlwaysSkipFile(relativePath)) return true;

    if (singleDocRelPath !== undefined) return relativePath !== singleDocRelPath;

    if (opts?.bypassFilters) return false;

    if (isRejectedByConfigurableRules(relativePath)) return true;

    if (isSupportedDocFile(relativePath)) return false;

    if (textOnlyDocuments && isTextDocumentName(relativePath)) return false;

    if (!includeAssets) return true;

    if (isDefaultAttachmentFolderAsset(relativePath, (dir) => (dirCount.get(dir) ?? 0) > 0))
      return false;

    const ext = extname(relativePath).slice(1).toLowerCase();
    if (LINKABLE_ASSET_EXTENSIONS.has(ext)) {
      const dir = dirname(relativePath);
      const normalizedDir = dir === '.' ? '' : dir;
      if ((dirCount.get(normalizedDir) ?? 0) > 0) return false;
    }

    return true;
  }

  let rebuildInFlight: Promise<RebuildResult> | null = null;
  let rebuildTrailing: Promise<RebuildResult> | null = null;

  const filter: LiveContentFilter = {
    isPhysicalReadExcluded(relativePath: string, directory: boolean): boolean {
      const view =
        liveIgnore === null
          ? filter
          : createContentFilterWithReader(
              { ...opts, inPlaceSkillDirs },
              liveIgnore.forkSnapshot(),
              { verdicts },
            );
      return isPhysicalReadExcluded(view, relativePath, directory);
    },
    createDiscoverySnapshot() {
      const view =
        liveIgnore === null
          ? filter
          : createContentFilterWithReader(
              { ...opts, inPlaceSkillDirs },
              liveIgnore.forkSnapshot(),
              { verdicts },
            );
      return {
        isExcluded: view.isExcluded,
        isDirExcluded: view.isDirExcluded,
        isPathIgnored: view.isPathIgnored,
        isSkillFolderFile: view.isSkillFolderFile,
        isSkillFolderFileAsync: view.isSkillFolderFileAsync,
        isExcludedByIgnoreFiles: view.isExcludedByIgnoreFiles,
      };
    },
    isExcluded(relativePath: string, opts?: ContentFilterFileReadOpts): boolean {
      const head = secretFileHeadAt(contentDir, relativePath);
      const folder =
        opts?.regularFile === true && opts.bypassFilters !== true && opts.showOk !== true
          ? folderVerdicts(relativePath)
          : null;
      if (folder === null) return decideExcluded(relativePath, opts, head);
      const known = folder.excluded.get(relativePath);
      if (known !== undefined) return known;
      let headRead = false;
      const verdict = decideExcluded(relativePath, opts, () => {
        headRead = true;
        return head();
      });
      if (!headRead) rememberVerdict(folder, relativePath, verdict);
      return verdict;
    },

    isDirExcluded(relativePath: string, opts?: ContentFilterReadOpts): boolean {
      if (pathHasSecretBearingDirSegment(relativePath)) return true;
      if (descendantBrains.isInside(relativePath, false)) return true;
      if (
        !opts?.bypassFilters &&
        (isSkillContentAncestorDir(relativePath) ||
          isInPlaceSkillAncestorDir(relativePath, inPlaceSkillDirs))
      )
        return false;
      if (pathHasAlwaysSkipSegment(relativePath, opts?.showOk)) return true;
      if (singleDocRelPath !== undefined) {
        return !isSingleDocAncestorDir(relativePath, singleDocRelPath);
      }
      if (opts?.bypassFilters) return false;
      for (const segment of relativePath.split('/')) {
        if (isBuiltinSkipDirName(segment)) return true;
      }
      if (contentOutsideBrain) return false;
      return isIgnored(relativePath) || isIgnored(`${relativePath}/`);
    },

    isPathIgnored,

    isUnderSkillRoot(relativePath: string): boolean {
      return isUnderAnySkillRoot(relativePath, skillRootPaths);
    },

    isSkillFolderFile(relativePath: string): boolean {
      return (
        mayBeSkillFolderFile(relativePath) &&
        skillManifestCandidates(relativePath).some(companionHasManifest) &&
        admitsSkillFolderFile(relativePath)
      );
    },

    async isSkillFolderFileAsync(relativePath: string): Promise<boolean> {
      if (!mayBeSkillFolderFile(relativePath)) return false;
      for (const document of skillManifestCandidates(relativePath))
        if (await companionHasManifestAsync(document)) return admitsSkillFolderFile(relativePath);
      return false;
    },

    isExcludedByIgnoreFiles(relativePath: string, opts?: IgnoreFileReadOpts): boolean {
      if (!opts?.includeBuiltinPaths && relativePath.split('/').some(isBuiltinSkipDirName))
        return false;
      if (contentOutsideBrain) return false;
      return isIgnored(relativePath);
    },

    getWatcherIgnoreGlobs(): string[] {
      return watcherIgnoreGlobs;
    },

    incrementMdDir(dir: string): void {
      const normalizedDir = dir === '.' ? '' : dir;
      dirCount.set(normalizedDir, (dirCount.get(normalizedDir) ?? 0) + 1);
    },

    decrementMdDir(dir: string): void {
      const normalizedDir = dir === '.' ? '' : dir;
      const current = dirCount.get(normalizedDir) ?? 0;
      if (current <= 1) {
        dirCount.delete(normalizedDir);
      } else {
        dirCount.set(normalizedDir, current - 1);
      }
    },

    rebuildDirCount(): void {
      const prev = new Map(dirCount);
      dirCount.clear();
      try {
        refreshDirCount();
      } catch (err) {
        for (const [k, v] of prev) dirCount.set(k, v);
        log.warn(
          { err: err instanceof Error ? err : new Error(String(err)) },
          'content-filter rebuildDirCount walk failed — retaining previous counts',
        );
      }
    },

    refreshInPlaceSkillDirs(): void {
      if (!opts.rescanInPlaceSkillDirs) return;
      try {
        inPlaceSkillDirs = opts.rescanInPlaceSkillDirs(inPlaceSkillDirs);
        skillRescan.succeeded();
      } catch (err) {
        skillRescan.failed(err);
      }
    },

    inPlaceSkillDirsFingerprint(): string {
      return [...inPlaceSkillDirs].sort().join('\n');
    },

    peekFreshInPlaceSkillDirsFingerprint(): string {
      if (!opts.rescanInPlaceSkillDirs) return [...inPlaceSkillDirs].sort().join('\n');
      try {
        return [...opts.rescanInPlaceSkillDirs(inPlaceSkillDirs)].sort().join('\n');
      } catch {
        return [...inPlaceSkillDirs].sort().join('\n');
      }
    },

    async rebuildIgnorePatterns(): Promise<RebuildResult> {
      const startRun = (runOnce: () => Promise<RebuildResult>): Promise<RebuildResult> => {
        rebuildInFlight = runOnce().finally(() => {
          rebuildInFlight = null;
        });
        return rebuildInFlight;
      };
      const runRebuild = async (): Promise<RebuildResult> => {
        descendantBrains.reset();
        if (opts.rescanInPlaceSkillDirs) {
          try {
            inPlaceSkillDirs = opts.rescanInPlaceSkillDirs(inPlaceSkillDirs);
            skillRescan.succeeded();
          } catch (err) {
            skillRescan.failed(err);
          }
        }

        const prevIg = ig;
        const prevRootPatterns = rootIgnorePatterns;
        const prevWatcherGlobs = watcherIgnoreGlobs;
        const prevPatternCount = lastPatternCount;
        const prevNestedFileCount = lastNestedFileCount;
        const prevBytes = lastBytes;

        const startedAt = Date.now();

        return withSpan('config.ignore.rebuild', { attributes: {} }, async (span) => {
          try {
            const counts = buildPatternState();
            dirCount.clear();
            if (singleDocRelPath === undefined && liveIgnore === null) {
              await populateDirCountYielding(contentDir, isIgnored, dirCount);
            }

            const durationMs = Date.now() - startedAt;
            span.setAttributes({
              'ok.ignore.pattern_count': counts.patternCount,
              'ok.ignore.nested_file_count': counts.nestedFileCount,
              'ok.ignore.bytes': counts.bytes,
            });
            log.info(
              {
                patternCount: counts.patternCount,
                nestedFileCount: counts.nestedFileCount,
                bytes: counts.bytes,
                durationMs,
              },
              'content-filter rebuild succeeded',
            );

            if (onAfterRebuild) {
              try {
                onAfterRebuild();
              } catch (err) {
                log.warn(
                  { err: err instanceof Error ? err : new Error(String(err)) },
                  'content-filter onAfterRebuild callback threw — derived views may be stale',
                );
              }
            }

            return {
              ok: true as const,
              patternCount: counts.patternCount,
              nestedFileCount: counts.nestedFileCount,
              bytes: counts.bytes,
              durationMs,
            };
          } catch (err) {
            ig = prevIg;
            rootIgnorePatterns = prevRootPatterns;
            watcherIgnoreGlobs = prevWatcherGlobs;
            lastPatternCount = prevPatternCount;
            lastNestedFileCount = prevNestedFileCount;
            lastBytes = prevBytes;
            dirCount.clear();
            try {
              refreshDirCount();
            } catch (rollbackErr) {
              log.warn(
                {
                  err: rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr)),
                },
                'content-filter rollback dirCount re-walk failed — sibling-asset counts may be stale until next rebuild',
              );
            }

            const message = err instanceof Error ? err.message : String(err);
            log.warn(
              { err: err instanceof Error ? err : new Error(message) },
              'content-filter rebuild failed — rolled back to previous state',
            );
            return { ok: false as const, error: { message } };
          }
        });
      };
      if (rebuildInFlight !== null) {
        if (rebuildTrailing === null) {
          rebuildTrailing = rebuildInFlight
            .catch(() => null)
            .then(() => {
              rebuildTrailing = null;
              return startRun(runRebuild);
            });
        }
        return rebuildTrailing;
      }
      return startRun(runRebuild);
    },
  };
  return filter;
}

const YIELD_EVERY_DIRS = 50;
async function populateDirCountYielding(
  dir: string,
  isIgnored: (path: string) => boolean,
  dirCount: Map<string, number>,
): Promise<void> {
  const stack: Array<{ dir: string; relPath: string }> = [{ dir, relPath: '' }];
  let sinceYield = 0;
  while (stack.length > 0) {
    const { dir: cur, relPath } = stack.pop() as { dir: string; relPath: string };
    sinceYield += 1;
    if (sinceYield >= YIELD_EVERY_DIRS) {
      sinceYield = 0;
      await new Promise((resolve) => setImmediate(resolve));
    }
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch (err) {
      log.warn({ dir: cur, err }, `Failed to read directory for dir-count: ${cur}`);
      continue;
    }
    for (const entry of entries) {
      const childRel = relPath ? `${relPath}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (isBuiltinSkipDirName(entry.name)) continue;
        if (isIgnored(childRel) || isIgnored(`${childRel}/`)) continue;
        stack.push({ dir: join(cur, entry.name), relPath: childRel });
      } else if (entry.isFile() && isSupportedDocFile(entry.name) && !isIgnored(childRel)) {
        dirCount.set(relPath, (dirCount.get(relPath) ?? 0) + 1);
      }
    }
  }
}

function populateDirCount(
  dir: string,
  relPath: string,
  isIgnored: (path: string) => boolean,
  dirCount: Map<string, number>,
): void {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    log.warn({ dir, err }, `Failed to read directory for dir-count: ${dir}`);
    return;
  }
  for (const entry of entries) {
    const childRel = relPath ? `${relPath}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (isBuiltinSkipDirName(entry.name)) continue;
      if (isIgnored(childRel) || isIgnored(`${childRel}/`)) continue;
      populateDirCount(join(dir, entry.name), childRel, isIgnored, dirCount);
    } else if (entry.isFile() && isSupportedDocFile(entry.name) && !isIgnored(childRel)) {
      dirCount.set(relPath, (dirCount.get(relPath) ?? 0) + 1);
    }
  }
}

function parseIgnorePatterns(content: string): string[] {
  return content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

/**
 * Re-anchors one nested ignore-file pattern into project-root-relative form while preserving
 * gitignore depth semantics: a naive prefix join injects an embedded slash, collapsing an
 * any-depth rule to one level and breaking the predicate symmetry precedent #content-filter-decides-scope guards.
 */
function prefixPattern(pattern: string, relPrefix: string): string {
  const negated = pattern.startsWith('!');
  const body = negated ? pattern.slice(1) : pattern;
  const core = body.startsWith('/') ? body.slice(1) : body;
  const withoutTrailingSlash = core.endsWith('/') ? core.slice(0, -1) : core;
  const anchored = body.startsWith('/') || withoutTrailingSlash.includes('/');
  const reanchored = anchored ? `${relPrefix}/${core}` : `${relPrefix}/**/${core}`;
  return negated ? `!${reanchored}` : reanchored;
}

function loadNestedIgnoreFiles(
  dir: string,
  brainDir: string,
  ig: IgnoreMatcher,
  bytesAcc: { value: number },
): number {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    log.warn({ dir, err }, `Failed to read directory ${dir}`);
    return 0;
  }

  let count = 0;

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    if (isBuiltinSkipDirName(entry.name)) continue;

    const dirPath = join(dir, entry.name);
    const relToBrain = toPosix(relative(brainDir, dirPath));

    if (isOutsideIgnoreScope(relToBrain)) continue;

    if (ig.ignores(relToBrain) || ig.ignores(`${relToBrain}/`)) continue;

    const filePath = join(dirPath, IGNORE_FILE);
    if (existsSync(filePath)) {
      try {
        const content = readFileSync(filePath, 'utf-8');
        bytesAcc.value += content.length;
        const patterns = parseIgnorePatterns(content);
        ig.add(patterns.map((p) => prefixPattern(p, relToBrain)));
        count++;
      } catch (err) {
        log.warn({ path: filePath, err }, `Failed to read nested ${IGNORE_FILE} at ${filePath}`);
      }
    }

    count += loadNestedIgnoreFiles(dirPath, brainDir, ig, bytesAcc);
  }

  return count;
}

async function initContentDirStateAsync(
  dir: string,
  relPath: string,
  brainDir: string,
  ig: IgnoreMatcher,
  contentRelPrefix: string,
  contentOutsideBrain: boolean,
  dirCount: Map<string, number>,
): Promise<void> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    log.warn({ dir, err }, `Failed to read directory ${dir}`);
    return;
  }

  for (const entry of entries) {
    const childRel = relPath ? `${relPath}/${entry.name}` : entry.name;

    if (entry.isDirectory()) {
      if (isBuiltinSkipDirName(entry.name)) continue;

      const dirPath = join(dir, entry.name);

      if (!contentOutsideBrain) {
        const relToBrain = toPosix(relative(brainDir, dirPath));
        if (isOutsideIgnoreScope(relToBrain)) continue;
        if (ig.ignores(relToBrain) || ig.ignores(`${relToBrain}/`)) continue;

        const filePath = join(dirPath, IGNORE_FILE);
        if (existsSync(filePath)) {
          try {
            const patterns = parseIgnorePatterns(await readFileAsync(filePath, 'utf-8'));
            ig.add(patterns.map((p) => prefixPattern(p, relToBrain)));
          } catch (err) {
            log.warn(
              { path: filePath, err },
              `Failed to read nested ${IGNORE_FILE} at ${filePath}`,
            );
          }
        }
      }

      await initContentDirStateAsync(
        dirPath,
        childRel,
        brainDir,
        ig,
        contentRelPrefix,
        contentOutsideBrain,
        dirCount,
      );
    } else if (entry.isFile() && isSupportedDocFile(entry.name)) {
      if (!contentOutsideBrain) {
        const brainRelPath = contentRelPrefix ? `${contentRelPrefix}/${childRel}` : childRel;
        if (ig.ignores(brainRelPath)) continue;
      }
      dirCount.set(relPath, (dirCount.get(relPath) ?? 0) + 1);
    }
  }
}

export async function createContentFilterAsync(opts: ContentFilterOptions): Promise<ContentFilter> {
  if (opts.liveIgnoreFiles || opts.includeIgnoreRules === false) return createContentFilter(opts);
  const { projectDir: brainDir, contentDir, onAfterRebuild, singleDocRelPath } = opts;
  const includeAssets = opts.includeAssets ?? true;
  const textOnlyDocuments = opts.textOnlyDocuments === true;
  let inPlaceSkillDirs: ReadonlySet<string> = opts.inPlaceSkillDirs ?? new Set();
  const skillRescan = createSkillRescanReporter();
  const skillRootPaths: ReadonlySet<string> = opts.skillRootPaths ?? new Set();
  const descendantBrains = createDescendantBrainGate(
    contentDir,
    singleDocRelPath,
    opts.isContentScopeExcluded,
  );

  const contentRelPrefix = toPosix(relative(brainDir, contentDir));
  const contentOutsideBrain = isOutsideIgnoreScope(contentRelPrefix);

  let ig = createIgnoreMatcher(opts.normalizeIgnorePaths);
  let watcherIgnoreGlobs: string[] = [];
  let lastPatternCount = 0;

  const dirCount = new Map<string, number>();

  const refreshDirCount = (): void => {
    if (singleDocRelPath !== undefined) return;
    populateDirCount(contentDir, '', isIgnored, dirCount);
  };

  function isIgnored(relativePath: string): boolean {
    if (contentOutsideBrain) return false;
    const brainRelPath = contentRelPrefix ? `${contentRelPrefix}/${relativePath}` : relativePath;
    if (isRelativePathOutsideRoot(brainRelPath, 'posix')) return true;
    if (hasDotsOnlyLeadingSegment(brainRelPath)) return false;
    return ig.ignores(brainRelPath);
  }

  function isReservedDocName(relativePath: string): boolean {
    const docName = stripDocExtension(relativePath);
    return isReservedForUserTree(docName);
  }
  function isPathIgnored(relativePath: string, opts?: ContentFilterPathReadOpts): boolean {
    const floor = decideAlwaysWithheld(
      relativePath,
      (p) => isInPlaceSkillFile(p, inPlaceSkillDirs) && !isIgnored(p),
      opts?.readHead ?? secretFileHeadAt(contentDir, relativePath),
    );
    if (floor.decided) return floor.withheld;
    if (opts?.bypassFilters) return false;
    return isRejectedByConfigurableRules(relativePath);
  }

  function isRejectedByConfigurableRules(relativePath: string): boolean {
    for (const segment of relativePath.split('/')) {
      if (isBuiltinSkipDirName(segment)) return true;
    }
    if (contentOutsideBrain) return false;
    return isIgnored(relativePath);
  }

  async function buildAndSwapPatternState(): Promise<void> {
    const newIg = createIgnoreMatcher(opts.normalizeIgnorePaths);
    newIg.add(['.git']);
    const newRootPatterns: string[] = [];

    const rootPath = join(brainDir, IGNORE_FILE);
    if (existsSync(rootPath)) {
      try {
        const patterns = parseIgnorePatterns(await readFileAsync(rootPath, 'utf-8'));
        newRootPatterns.push(...patterns);
        newIg.add(patterns);
      } catch (err) {
        log.warn({ path: rootPath, err }, `Failed to read ${IGNORE_FILE} at ${rootPath}`);
      }
    }

    if (contentRelPrefix && !contentOutsideBrain) {
      const contentPath = join(contentDir, IGNORE_FILE);
      if (existsSync(contentPath)) {
        try {
          const patterns = parseIgnorePatterns(await readFileAsync(contentPath, 'utf-8'));
          newIg.add(patterns.map((p) => prefixPattern(p, contentRelPrefix)));
        } catch (err) {
          log.warn({ path: contentPath, err }, `Failed to read ${IGNORE_FILE} at ${contentPath}`);
        }
      }
    }

    const bytesAcc = { value: 0 };
    const gitExcludePatterns =
      opts.includeGitExcludes === false ? [] : await loadGitExcludeSourcesAsync(brainDir, bytesAcc);
    if (gitExcludePatterns.length > 0) {
      newRootPatterns.push(...gitExcludePatterns);
      newIg.add(gitExcludePatterns);
    }

    const newDirCount = new Map<string, number>();
    if (singleDocRelPath === undefined) {
      await initContentDirStateAsync(
        contentDir,
        '',
        brainDir,
        newIg,
        contentRelPrefix,
        contentOutsideBrain,
        newDirCount,
      );
    }

    ig = newIg;
    watcherIgnoreGlobs = buildWatcherIgnoreGlobs(newRootPatterns);
    lastPatternCount = newRootPatterns.length;
    dirCount.clear();
    for (const [k, v] of newDirCount) dirCount.set(k, v);
  }

  await buildAndSwapPatternState();

  let rebuildInFlight: Promise<RebuildResult> | null = null;
  let rebuildTrailing: Promise<RebuildResult> | null = null;

  return {
    isExcluded(relativePath: string, opts?: ContentFilterFileReadOpts): boolean {
      if (isReservedDocName(relativePath)) return true;
      if (isSecretPath(relativePath, secretFileHeadAt(contentDir, relativePath))) return true;
      if (descendantBrains.isInside(relativePath, opts?.regularFile === true)) return true;

      if (
        !opts?.bypassFilters &&
        isUnderAnySkillRoot(relativePath, skillRootPaths) &&
        !isInPlaceSkillFile(relativePath, inPlaceSkillDirs)
      ) {
        return true;
      }

      if (
        !opts?.bypassFilters &&
        (isSkillContentFile(relativePath) ||
          (isInPlaceSkillFile(relativePath, inPlaceSkillDirs) && !isIgnored(relativePath)))
      ) {
        if (singleDocRelPath !== undefined) return relativePath !== singleDocRelPath;
        if (isSupportedDocFile(relativePath)) return false;
        if (textOnlyDocuments && isTextDocumentName(relativePath)) return false;
        if (!includeAssets) return true;
        const skillExt = extname(relativePath).slice(1).toLowerCase();
        return !LINKABLE_ASSET_EXTENSIONS.has(skillExt);
      }
      if (pathHasAlwaysSkipSegment(relativePath, opts?.showOk)) return true;
      if (isAlwaysSkipFile(relativePath)) return true;
      if (singleDocRelPath !== undefined) return relativePath !== singleDocRelPath;
      if (opts?.bypassFilters) return false;
      if (isRejectedByConfigurableRules(relativePath)) return true;
      if (isSupportedDocFile(relativePath)) return false;

      if (textOnlyDocuments && isTextDocumentName(relativePath)) return false;

      if (!includeAssets) return true;
      if (isDefaultAttachmentFolderAsset(relativePath, (dir) => (dirCount.get(dir) ?? 0) > 0))
        return false;
      const ext = extname(relativePath).slice(1).toLowerCase();
      if (LINKABLE_ASSET_EXTENSIONS.has(ext)) {
        const dir = dirname(relativePath);
        const normalizedDir = dir === '.' ? '' : dir;
        if ((dirCount.get(normalizedDir) ?? 0) > 0) return false;
      }
      return true;
    },

    isDirExcluded(relativePath: string, opts?: ContentFilterReadOpts): boolean {
      if (pathHasSecretBearingDirSegment(relativePath)) return true;
      if (descendantBrains.isInside(relativePath, false)) return true;
      if (
        !opts?.bypassFilters &&
        (isSkillContentAncestorDir(relativePath) ||
          isInPlaceSkillAncestorDir(relativePath, inPlaceSkillDirs))
      )
        return false;
      if (pathHasAlwaysSkipSegment(relativePath, opts?.showOk)) return true;
      if (singleDocRelPath !== undefined) {
        return !isSingleDocAncestorDir(relativePath, singleDocRelPath);
      }
      if (opts?.bypassFilters) return false;
      for (const segment of relativePath.split('/')) {
        if (isBuiltinSkipDirName(segment)) return true;
      }
      if (contentOutsideBrain) return false;
      return isIgnored(relativePath) || isIgnored(`${relativePath}/`);
    },

    isPathIgnored,

    isUnderSkillRoot(relativePath: string): boolean {
      return isUnderAnySkillRoot(relativePath, skillRootPaths);
    },

    isSkillFolderFile(relativePath: string): boolean {
      if (isPathIgnored(relativePath)) return false;
      return (
        skillCompanionDocumentPaths(relativePath).some(
          (document) =>
            !isIgnored(document) &&
            !skillDescendantIsSkipped(relativePath, document.slice(0, -'/SKILL.md'.length)) &&
            hasExactSkillManifest(contentDir, document),
        ) &&
        !isSecretPath(relativePath, secretFileHeadAt(contentDir, relativePath)) &&
        !isReservedForUserTree(stripDocExtension(relativePath)) &&
        !isIgnored(relativePath) &&
        !descendantBrains.isInside(relativePath, false)
      );
    },

    isExcludedByIgnoreFiles(relativePath: string, opts?: IgnoreFileReadOpts): boolean {
      if (!opts?.includeBuiltinPaths && relativePath.split('/').some(isBuiltinSkipDirName))
        return false;
      if (contentOutsideBrain) return false;
      return isIgnored(relativePath);
    },

    getWatcherIgnoreGlobs(): string[] {
      return watcherIgnoreGlobs;
    },

    incrementMdDir(dir: string): void {
      const normalizedDir = dir === '.' ? '' : dir;
      dirCount.set(normalizedDir, (dirCount.get(normalizedDir) ?? 0) + 1);
    },

    decrementMdDir(dir: string): void {
      const normalizedDir = dir === '.' ? '' : dir;
      const current = dirCount.get(normalizedDir) ?? 0;
      if (current <= 1) {
        dirCount.delete(normalizedDir);
      } else {
        dirCount.set(normalizedDir, current - 1);
      }
    },

    rebuildDirCount(): void {
      const prev = new Map(dirCount);
      dirCount.clear();
      try {
        refreshDirCount();
      } catch (err) {
        for (const [k, v] of prev) dirCount.set(k, v);
        log.warn(
          { err: err instanceof Error ? err : new Error(String(err)) },
          'content-filter rebuildDirCount walk failed — retaining previous counts',
        );
      }
    },

    refreshInPlaceSkillDirs(): void {
      if (!opts.rescanInPlaceSkillDirs) return;
      try {
        inPlaceSkillDirs = opts.rescanInPlaceSkillDirs(inPlaceSkillDirs);
        skillRescan.succeeded();
      } catch (err) {
        skillRescan.failed(err);
      }
    },

    inPlaceSkillDirsFingerprint(): string {
      return [...inPlaceSkillDirs].sort().join('\n');
    },

    peekFreshInPlaceSkillDirsFingerprint(): string {
      if (!opts.rescanInPlaceSkillDirs) return [...inPlaceSkillDirs].sort().join('\n');
      try {
        return [...opts.rescanInPlaceSkillDirs(inPlaceSkillDirs)].sort().join('\n');
      } catch {
        return [...inPlaceSkillDirs].sort().join('\n');
      }
    },

    async rebuildIgnorePatterns(): Promise<RebuildResult> {
      const startRun = (runOnce: () => Promise<RebuildResult>): Promise<RebuildResult> => {
        rebuildInFlight = runOnce().finally(() => {
          rebuildInFlight = null;
        });
        return rebuildInFlight;
      };
      const runRebuild = async (): Promise<RebuildResult> => {
        descendantBrains.reset();
        if (opts.rescanInPlaceSkillDirs) {
          try {
            inPlaceSkillDirs = opts.rescanInPlaceSkillDirs(inPlaceSkillDirs);
            skillRescan.succeeded();
          } catch (err) {
            skillRescan.failed(err);
          }
        }
        const prevIg = ig;
        const prevWatcherGlobs = watcherIgnoreGlobs;
        const prevDirCount = new Map(dirCount);
        const startedAt = Date.now();

        return withSpan('config.ignore.rebuild', { attributes: {} }, async (span) => {
          try {
            await buildAndSwapPatternState();
            const durationMs = Date.now() - startedAt;
            span.setAttributes({
              'ok.ignore.pattern_count': lastPatternCount,
              'ok.ignore.nested_file_count': 0,
              'ok.ignore.bytes': 0,
            });
            log.info({ durationMs }, 'content-filter async rebuild succeeded');

            if (onAfterRebuild) {
              try {
                onAfterRebuild();
              } catch (err) {
                log.warn(
                  { err: err instanceof Error ? err : new Error(String(err)) },
                  'content-filter onAfterRebuild callback threw — derived views may be stale',
                );
              }
            }

            return {
              ok: true as const,
              patternCount: lastPatternCount,
              nestedFileCount: 0,
              bytes: 0,
              durationMs,
            };
          } catch (err) {
            ig = prevIg;
            watcherIgnoreGlobs = prevWatcherGlobs;
            dirCount.clear();
            for (const [k, v] of prevDirCount) dirCount.set(k, v);
            const message = err instanceof Error ? err.message : String(err);
            log.warn(
              { err: err instanceof Error ? err : new Error(message) },
              'content-filter async rebuild failed — rolled back',
            );
            return { ok: false as const, error: { message } };
          }
        });
      };
      if (rebuildInFlight !== null) {
        if (rebuildTrailing === null) {
          rebuildTrailing = rebuildInFlight
            .catch(() => null)
            .then(() => {
              rebuildTrailing = null;
              return startRun(runRebuild);
            });
        }
        return rebuildTrailing;
      }
      return startRun(runRebuild);
    },
  };
}
