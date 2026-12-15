import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { FileRoute, ScopeRefusal } from '@inkeep/openknowledge-core/route-admit';
import {
  createFolderRouteScope,
  type FolderDiscoveryRouteScope,
  type FolderEntryKind,
  type FolderRouteScope,
  folderFileAt,
  isOpenKnowledgeSidecarPath,
  isPathWithheldFromReads,
  resolveBrainPolicyRoot,
  type Utf8VerdictCache,
} from '@inkeep/openknowledge-server';
import {
  PATH_ADMITTED,
  PATH_EXCLUDED,
  type PathAdmission,
  type RelPath,
  type SyncMode,
} from './asset-model.ts';
import { isErrno, isMissingEntry } from './errno.ts';
import { createFolderFailureReporter, type FolderFailureReporter } from './folder-diagnostics.ts';
import { createLaneRouter, type LaneRouter, type RoutedPath } from './lane.ts';
import { type DaemonLogger, getDaemonLogger } from './logger.ts';

export interface FolderScope {
  readonly isDirExcluded: (relDir: string) => boolean;
  readonly isIgnoredByRules: (relPath: string, kind: FolderEntryKind) => boolean;
  readonly admits: (routed: RoutedPath) => boolean;
}

type RouterScope = Pick<FolderRouteScope, 'refusal' | 'isSkillFolderFile'>;

interface FolderDiscoveryScope extends FolderScope, RouterScope {}

export interface RefreshableFolderScope extends FolderScope, FolderRouteScope {
  readonly createDiscoverySnapshot: () => FolderDiscoveryScope;
  readonly watcherExcluded: (relPath: string) => boolean;
  readonly documentAdmission: (relPath: string) => PathAdmission;
  readonly assetAdmission: (relPath: RelPath) => PathAdmission;
  readonly dirAdmission: (relDir: string) => PathAdmission;
}

export function mayReadFile(scope: RefreshableFolderScope, relPath: string): boolean {
  const document = scope.documentAdmission(relPath);
  if (document.kind === 'unavailable') throw document.error;
  if (document.kind === 'admitted') return true;
  const asset = scope.assetAdmission(relPath as RelPath);
  if (asset.kind === 'unavailable') throw asset.error;
  return asset.kind === 'admitted';
}

export function holdsRegularFile(
  folder: string,
  relPath: string,
  reportFailure: FolderFailureReporter,
): boolean {
  try {
    return lstatSync(join(folder, relPath), { throwIfNoEntry: false })?.isFile() === true;
  } catch (error) {
    if (!isMissingEntry(error) && !isErrno(error, 'ENAMETOOLONG')) reportFailure('entry', error);
    return false;
  }
}

export function mayAdmitFile(scope: FolderScope, relPath: string): boolean {
  return (
    scope.admits({ lane: 'document', relPath: relPath as RelPath }) ||
    scope.admits({ lane: 'asset', relPath: relPath as RelPath })
  );
}

export function scopedRouter(router: LaneRouter, scope: FolderScope): LaneRouter {
  return {
    route: (relPath) => {
      const routed = router.route(relPath);
      if (routed.lane === 'out-of-scope' || scope.admits(routed)) return routed;
      return { lane: 'out-of-scope', relPath: routed.relPath, reason: 'ignored' };
    },
  };
}

interface FolderPolicyContext {
  readonly projectDir?: string;
  readonly withheld?: (relPath: string) => boolean;
  readonly listedSkillFiles?: () => Iterable<string>;
}

function withholding(
  route: FolderDiscoveryRouteScope,
  withheld: (relPath: string) => boolean,
): FolderDiscoveryRouteScope {
  return {
    ...route,
    isSkillFolderFile: (relPath) => !withheld(relPath) && route.isSkillFolderFile(relPath),
    refusal: (relPath, fileRoute) =>
      withheld(relPath) ? 'ignored' : route.refusal(relPath, fileRoute),
  };
}

function ancestorDirs(relPath: string): string[] {
  const segments = relPath.split('/');
  return segments.slice(1).map((_, index) => segments.slice(0, index + 1).join('/'));
}

export function createFolderScope(
  folder: string,
  keptLocal: (relPath: string) => boolean = () => false,
  logger: DaemonLogger = getDaemonLogger('folder-scope'),
  reportFailure: FolderFailureReporter = createFolderFailureReporter(logger),
  options: FolderPolicyContext = {},
): RefreshableFolderScope {
  const nativeFolder = realpathSync.native(folder);
  const routeScope = createFolderRouteScope(nativeFolder, {
    keepsLocal: keptLocal,
    liveIgnoreFiles: true,
    projectDir: options.projectDir ?? resolveBrainPolicyRoot(nativeFolder),
    ...(options.listedSkillFiles !== undefined && { listedSkillFiles: options.listedSkillFiles }),
  });
  const withheld = options.withheld ?? (() => false);
  const scope: FolderRouteScope = {
    ...withholding(routeScope, withheld),
    refreshInPlaceSkillDirs: () => routeScope.refreshInPlaceSkillDirs(),
    createDiscoveryRouteScope: () => withholding(routeScope.createDiscoveryRouteScope(), withheld),
  };
  const unavailable = (error: unknown): Extract<PathAdmission, { kind: 'unavailable' }> => {
    const cause = error instanceof Error ? error : new Error(String(error));
    reportFailure('policy', cause);
    return { kind: 'unavailable', error: cause };
  };
  const failOpen = <T>(decide: () => T, fallback: T): T => {
    try {
      return decide();
    } catch (error) {
      unavailable(error);
      return fallback;
    }
  };
  const documentAdmission = (relPath: string): PathAdmission => {
    try {
      return scope.refusal(relPath, 'page') === undefined ? PATH_ADMITTED : PATH_EXCLUDED;
    } catch (error) {
      return unavailable(error);
    }
  };
  const dirAdmission = (relDir: string): PathAdmission => {
    if (isOpenKnowledgeSidecarPath(relDir)) return PATH_EXCLUDED;
    try {
      return [...ancestorDirs(relDir), relDir].some((dir) => scope.isDirExcluded(dir))
        ? PATH_EXCLUDED
        : PATH_ADMITTED;
    } catch (error) {
      return unavailable(error);
    }
  };
  const admitsAssetSpelling = (
    relPath: string,
    candidate: FolderDiscoveryRouteScope = scope,
  ): boolean => candidate.refusal(relPath, 'file') === undefined;
  const assetAdmission = (relPath: RelPath): PathAdmission => {
    try {
      if (!admitsAssetSpelling(relPath)) return PATH_EXCLUDED;
      let storedPath = relative(nativeFolder, realpathSync.native(join(nativeFolder, relPath)));
      if (isAbsolute(storedPath)) return PATH_EXCLUDED;
      storedPath = storedPath.split(sep).join('/');
      if (storedPath === '..' || storedPath.startsWith('../')) return PATH_EXCLUDED;
      return storedPath === '' || storedPath === relPath || admitsAssetSpelling(storedPath)
        ? PATH_ADMITTED
        : PATH_EXCLUDED;
    } catch (err) {
      if (isMissingEntry(err) || isErrno(err, 'ENAMETOOLONG')) return PATH_ADMITTED;
      return unavailable(err);
    }
  };
  return {
    ...scope,
    createDiscoverySnapshot() {
      const candidate = scope.createDiscoveryRouteScope();
      return {
        isDirExcluded: (relDir) => failOpen(() => candidate.isDirExcluded(relDir), false),
        isIgnoredByRules: (relPath, kind) =>
          failOpen(() => candidate.isIgnoredByRules(relPath, kind), false),
        isSkillFolderFile: (relPath) => candidate.isSkillFolderFile(relPath),
        refusal: (relPath, route) => failOpen(() => candidate.refusal(relPath, route), undefined),
        admits({ lane, relPath }) {
          return failOpen(() => {
            switch (lane) {
              case 'document':
                return candidate.refusal(relPath, 'page') === undefined;
              case 'asset':
                return admitsAssetSpelling(relPath, candidate);
              case 'out-of-scope':
                return false;
            }
          }, true);
        },
      };
    },
    watcherExcluded: isPathWithheldFromReads,
    documentAdmission,
    assetAdmission,
    dirAdmission,
    isDirExcluded: (relDir) => failOpen(() => scope.isDirExcluded(relDir), false),
    isIgnoredByRules: (relPath, kind) =>
      failOpen(() => scope.isIgnoredByRules(relPath, kind), false),
    refusal: (relPath: string, route: FileRoute): ScopeRefusal | undefined =>
      failOpen(() => scope.refusal(relPath, route), undefined),
    admits: ({ lane, relPath }) => {
      switch (lane) {
        case 'document':
          return documentAdmission(relPath).kind !== 'excluded';
        case 'asset':
          return assetAdmission(relPath).kind !== 'excluded';
        case 'out-of-scope':
          return false;
      }
    },
  };
}

export interface FolderRouterOptions {
  readonly claimedRoute?: (relPath: string) => FileRoute | undefined;
  readonly pageExists?: (pagePath: string) => boolean;
  readonly mode?: SyncMode;
  readonly utf8Cache?: Utf8VerdictCache;
  readonly admitsRead?: (relPath: string) => boolean;
  readonly textDocuments?: boolean;
}

export function createFolderRouter(
  folder: string,
  scope: RouterScope,
  options: FolderRouterOptions = {},
): LaneRouter {
  const utf8Cache: Utf8VerdictCache = options.utf8Cache ?? new Map();
  return createLaneRouter({
    scope: {
      refusal: scope.refusal,
      isSkillFolderFile: scope.isSkillFolderFile,
      deferOversizedSkillPages: true,
      ...(options.claimedRoute !== undefined && { claimedRoute: options.claimedRoute }),
      ...(options.pageExists !== undefined && { pageExists: options.pageExists }),
    },
    fileAt: (relPath) => {
      const file = folderFileAt(folder, relPath, utf8Cache);
      const { admitsRead } = options;
      if (admitsRead === undefined || file.readsAsUtf8 === undefined) return file;
      const readsAsUtf8 = file.readsAsUtf8;
      return { ...file, readsAsUtf8: () => (admitsRead(relPath) ? readsAsUtf8() : undefined) };
    },
    ...(options.mode !== undefined && { mode: options.mode }),
    ...(options.textDocuments !== undefined && { textDocuments: options.textDocuments }),
  });
}
