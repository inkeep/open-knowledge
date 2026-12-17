import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import {
  type FileRoute,
  isWholeFileUtf8,
  type RoutedFile,
  type RouteScope,
  type ScopeRefusal,
} from '@inkeep/openknowledge-core/route-admit';
import type { ReadFileHead } from '@inkeep/openknowledge-core/secret-paths';
import { boundedErrnoCode } from '@inkeep/openknowledge-core/server';
import {
  type ContentDiscoveryFilter,
  type ContentFilter,
  createContentFilter,
  isOpenKnowledgeSidecarPath,
  isPathAlwaysWithheld,
  pathHasBuiltinSkipSegment,
  secretFileHeadAt,
} from './content-filter.ts';
import { scanInPlaceSkillDirs, skillRootPathsFor } from './in-place-skills.ts';
import { getLogger } from './logger.ts';

const log = getLogger('folder-route-scope');

const EXPECTED_READ_MISSES: ReadonlySet<string> = new Set(['ENOENT', 'ELOOP']);

const TRANSIENT_READ_FAILURES: ReadonlySet<string> = new Set([
  'EBUSY',
  'EPERM',
  'EAGAIN',
  'EMFILE',
  'ENFILE',
]);

const REPORTED_READ_FAILURE_LIMIT = 4_096;

interface ReportedReadFailure {
  readonly code: string;
  readonly reads: Set<RouteRead>;
}

const reportedReadFailures = new Map<string, ReportedReadFailure>();

type RouteRead = 'size' | 'utf8';

function noteRouteReadFailure(
  read: RouteRead,
  absPath: string,
  relPath: string,
  error: unknown,
): void {
  const code = boundedErrnoCode(error);
  if (code !== undefined && EXPECTED_READ_MISSES.has(code)) {
    noteRouteReadSucceeded(read, absPath);
    return;
  }
  const reported = code ?? 'unknown';
  const known = reportedReadFailures.get(absPath);
  if (known?.code === reported) {
    known.reads.add(read);
    return;
  }
  reportedReadFailures.delete(absPath);
  reportedReadFailures.set(absPath, { code: reported, reads: new Set([read]) });
  if (reportedReadFailures.size > REPORTED_READ_FAILURE_LIMIT) {
    const oldest = reportedReadFailures.keys().next();
    if (oldest.done !== true) reportedReadFailures.delete(oldest.value);
  }
  const message =
    'a file could not be read while deciding how it syncs; until it can be read it is routed as a file';
  if (code !== undefined && TRANSIENT_READ_FAILURES.has(code)) log.info({ relPath, code }, message);
  else log.warn({ relPath, code }, message);
}

function noteRouteReadSucceeded(read: RouteRead, absPath: string): void {
  const known = reportedReadFailures.get(absPath);
  if (known === undefined) return;
  known.reads.delete(read);
  if (known.reads.size === 0) reportedReadFailures.delete(absPath);
}

export type FolderEntryKind = 'file' | 'dir';

export interface FolderDiscoveryRouteScope extends RouteScope {
  readonly isSkillFolderFile: (relPath: string) => boolean;
  readonly isDirExcluded: (relDir: string) => boolean;
  readonly isIgnoredByRules: (relPath: string, kind: FolderEntryKind) => boolean;
}

export interface FolderRouteScope extends FolderDiscoveryRouteScope {
  readonly refreshInPlaceSkillDirs: () => void;
  readonly createDiscoveryRouteScope: () => FolderDiscoveryRouteScope;
}

export interface FolderRouteScopeOptions {
  readonly keepsLocal?: (relPath: string) => boolean;
  readonly secretFileHead?: (relPath: string) => ReadFileHead;
  readonly liveIgnoreFiles?: boolean;
  readonly projectDir: string;
  readonly listedSkillFiles?: () => Iterable<string>;
}

type FileAdmissionFilter = Pick<
  ContentFilter,
  'isPathIgnored' | 'isDirExcluded' | 'isSkillFolderFile'
>;

function ancestorDirs(relPath: string): string[] {
  const segments = relPath.split('/');
  return segments.slice(1).map((_, index) => segments.slice(0, index + 1).join('/'));
}

export function fileRefusal(
  filter: FileAdmissionFilter,
  folder: string,
  relPath: string,
  keepsLocal: (relPath: string) => boolean = () => false,
  readHead: ReadFileHead = secretFileHeadAt(folder, relPath),
): ScopeRefusal | undefined {
  if (isOpenKnowledgeSidecarPath(relPath)) return 'reserved-path';
  if (filter.isSkillFolderFile(relPath)) return keepsLocal(relPath) ? 'ignored' : undefined;
  return keepsLocal(relPath) ||
    pathHasBuiltinSkipSegment(relPath) ||
    isPathAlwaysWithheld(relPath, readHead) ||
    filter.isPathIgnored(relPath, { readHead }) ||
    ancestorDirs(relPath).some((dir) => filter.isDirExcluded(dir))
    ? 'ignored'
    : undefined;
}

function discoveryRouteScope(
  filter: ContentDiscoveryFilter,
  folder: string,
  keepsLocal: (relPath: string) => boolean,
  headAt: (relPath: string) => ReadFileHead,
): FolderDiscoveryRouteScope {
  return {
    isDirExcluded: (relDir) => filter.isDirExcluded(relDir),
    isIgnoredByRules: (relPath, kind) =>
      filter.isExcludedByIgnoreFiles(relPath) ||
      (kind === 'dir' && filter.isExcludedByIgnoreFiles(`${relPath}/`)),
    isSkillFolderFile: (relPath) =>
      !keepsLocal(relPath) &&
      !isOpenKnowledgeSidecarPath(relPath) &&
      filter.isSkillFolderFile(relPath),
    refusal: (relPath: string, route: FileRoute) => {
      if (route === 'file')
        return fileRefusal(filter, folder, relPath, keepsLocal, headAt(relPath));
      if (isOpenKnowledgeSidecarPath(relPath)) return 'reserved-path';
      return keepsLocal(relPath) || filter.isExcluded(relPath) ? 'ignored' : undefined;
    },
  };
}

export function createFolderRouteScope(
  folder: string,
  options: FolderRouteScopeOptions,
): FolderRouteScope {
  const keepsLocal = options.keepsLocal ?? (() => false);
  const headAt = options.secretFileHead ?? ((relPath: string) => secretFileHeadAt(folder, relPath));
  const skillRootPaths = skillRootPathsFor(folder);
  const withListed = (onDisk: ReadonlySet<string>): ReadonlySet<string> => {
    const listed = [...(options.listedSkillFiles?.() ?? [])].flatMap((relPath) => {
      if (posix.basename(relPath) !== 'SKILL.md') return [];
      const dir = posix.dirname(relPath);
      return skillRootPaths.has(posix.dirname(dir)) ? [dir] : [];
    });
    return listed.length === 0 ? onDisk : new Set([...onDisk, ...listed]);
  };
  const filterOptions = {
    projectDir: options.projectDir,
    contentDir: folder,
    includeAssets: false,
    textOnlyDocuments: true,
    normalizeIgnorePaths: true,
    inPlaceSkillDirs: withListed(scanInPlaceSkillDirs(folder)),
    rescanInPlaceSkillDirs: () => withListed(scanInPlaceSkillDirs(folder)),
    skillRootPaths,
  };
  let filter: ContentFilter;
  let discoveryFilter: () => ContentDiscoveryFilter;
  if (options.liveIgnoreFiles === true) {
    const live = createContentFilter({ ...filterOptions, liveIgnoreFiles: true });
    filter = live;
    discoveryFilter = () => live.createDiscoverySnapshot();
  } else {
    const fixed = createContentFilter(filterOptions);
    filter = fixed;
    discoveryFilter = () => fixed;
  }
  return {
    ...discoveryRouteScope(filter, folder, keepsLocal, headAt),
    refreshInPlaceSkillDirs: () => filter.refreshInPlaceSkillDirs(),
    createDiscoveryRouteScope: () =>
      discoveryRouteScope(discoveryFilter(), folder, keepsLocal, headAt),
  };
}

interface Utf8Verdict {
  readonly fingerprint: string;
  readonly utf8: boolean;
}

export type Utf8VerdictCache = Map<string, Utf8Verdict>;

const UTF8_VERDICT_CACHE_LIMIT = 65_536;

function rememberVerdict(cache: Utf8VerdictCache, cacheKey: string, verdict: Utf8Verdict): void {
  cache.delete(cacheKey);
  cache.set(cacheKey, verdict);
  if (cache.size <= UTF8_VERDICT_CACHE_LIMIT) return;
  const oldest = cache.keys().next();
  if (oldest.done !== true) cache.delete(oldest.value);
}

function regularFileSize(absPath: string, relPath: string): number | null | undefined {
  try {
    const stats = lstatSync(absPath, { throwIfNoEntry: false });
    noteRouteReadSucceeded('size', absPath);
    if (stats === undefined) return null;
    return stats.isFile() ? stats.size : undefined;
  } catch (error) {
    noteRouteReadFailure('size', absPath, relPath, error);
    return undefined;
  }
}

function regularFileReadsAsUtf8(
  absPath: string,
  cacheKey: string,
  cache: Utf8VerdictCache | undefined,
): boolean | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(
      absPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const stats = fstatSync(fd);
    if (!stats.isFile()) return undefined;
    const fingerprint = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
    const cached = cache?.get(cacheKey);
    const verdict =
      cached?.fingerprint === fingerprint
        ? cached
        : { fingerprint, utf8: isWholeFileUtf8(readFileSync(fd)) };
    if (cache !== undefined) rememberVerdict(cache, cacheKey, verdict);
    noteRouteReadSucceeded('utf8', absPath);
    return verdict.utf8;
  } catch (error) {
    noteRouteReadFailure('utf8', absPath, cacheKey, error);
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function folderFileAt(
  folder: string,
  relPath: string,
  utf8Cache?: Utf8VerdictCache,
): RoutedFile {
  const absPath = join(folder, relPath);
  return {
    relPath,
    readSize: () => regularFileSize(absPath, relPath),
    readsAsUtf8: () => regularFileReadsAsUtf8(absPath, relPath, utf8Cache),
    readHead: secretFileHeadAt(folder, relPath),
  };
}
