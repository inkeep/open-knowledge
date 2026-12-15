import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import {
  assertBrainContentScope,
  assertBrainContentSubtree,
  NestedBrainScopeError,
} from './brain-content-scope.ts';
import { nameCollision } from './brain-pages/problems.ts';
import {
  resolveLexicalContentEntryPath,
  resolveUncheckedFolderEntryPath,
} from './content-entry-path.ts';
import { resolveExistingNativeAncestor } from './directory-root.ts';
import { isProjectRoot } from './fs/find-brain-root.ts';
import { assertNoSymlinkEscape, SymlinkEscapeError } from './fs-safety.ts';
import { normalizeFsPath } from './fs-traced.ts';
import { errnoCode } from './http/handler-utils.ts';
import { getLogger } from './logger.ts';
import { isWithinDir, toPosix } from './path-utils.ts';
import { type ContentScope, contentScopeContainsPath } from './server-authority.ts';
import { withSpanSync } from './telemetry.ts';

export class ContentScopeAdmissionError extends Error {
  constructor() {
    super('This server does not own this content path. Open the brain or file that owns it.');
    this.name = 'ContentScopeAdmissionError';
  }
}

export class ServerMutationShuttingDownError extends Error {
  readonly problemType = 'urn:openknowledge:error:concurrent-operation';

  constructor() {
    super('The server is shutting down.');
    this.name = 'ServerMutationShuttingDownError';
  }
}

export function canonicalContentPath(path: string): string {
  try {
    const { ancestor, missingSegments } = resolveExistingNativeAncestor(path);
    return resolve(ancestor, ...missingSegments);
  } catch (error) {
    if (errnoCode(error) === 'ELOOP') throw new SymlinkEscapeError('symlink cycle in path');
    throw error;
  }
}

export function snapshotServerContentScope(
  contentDir: string,
  singleDocRelPath?: string,
): ContentScope {
  return withSpanSync(
    'ok.boot.content-scope',
    { attributes: { 'content.scope.kind': singleDocRelPath === undefined ? 'tree' : 'file' } },
    (span) => {
      const scope = scanServerContentScope(contentDir, singleDocRelPath);
      span.setAttribute(
        'content.scope.exclusions',
        scope.kind === 'tree' ? scope.excluded.length : 0,
      );
      return scope;
    },
  );
}

function scanServerContentScope(contentDir: string, singleDocRelPath?: string): ContentScope {
  const root = canonicalContentPath(contentDir);
  if (singleDocRelPath !== undefined) {
    return { kind: 'file', path: canonicalContentPath(resolve(contentDir, singleDocRelPath)) };
  }
  const excluded: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop();
    if (directory === undefined) break;
    try {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const child = join(directory, entry.name);
        try {
          if (isProjectRoot(child)) {
            excluded.push(canonicalContentPath(child));
          } else {
            pending.push(child);
          }
        } catch (error) {
          const code = errnoCode(error);
          if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM')
            throw error;
          getLogger('server-content-policy').warn(
            { path: normalizeFsPath(child), code },
            'Unreadable nested-project marker remains in the parent authority scope',
          );
        }
      }
    } catch (error) {
      const code = errnoCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM') {
        throw error;
      }
      if (code === 'EACCES' || code === 'EPERM')
        getLogger('server-content-policy').warn(
          { path: normalizeFsPath(directory), code },
          'Unreadable directory remains in the parent authority scope',
        );
    }
  }
  return { kind: 'tree', path: root, excluded };
}

function assertCanonicalInScope(scope: ContentScope, canonical: string): void {
  if (scope.kind === 'file') {
    if (!contentScopeContainsPath(scope, canonical)) throw new ContentScopeAdmissionError();
    return;
  }
  const excluded = scope.excluded.find((root) =>
    contentScopeContainsPath({ kind: 'tree', path: root, excluded: [] }, canonical),
  );
  if (excluded !== undefined) throw new NestedBrainScopeError(excluded);
  if (!contentScopeContainsPath(scope, canonical)) throw new ContentScopeAdmissionError();
}

function assertCapturedServerContentPath(scope: ContentScope, path: string): string {
  const canonical = canonicalContentPath(path);
  assertCanonicalInScope(scope, canonical);
  return canonical;
}

export function assertServerContentPath(scope: ContentScope, path: string): void {
  const canonical = assertCapturedServerContentPath(scope, path);
  if (scope.kind === 'tree') assertBrainContentScope(canonical, scope.path);
}

export function assertServerContentSubtree(scope: ContentScope, path: string): void {
  assertServerContentPath(scope, path);
  if (scope.kind === 'file') throw new ContentScopeAdmissionError();
  const canonical = canonicalContentPath(path);
  const excluded = scope.excluded.find((root) =>
    contentScopeContainsPath({ kind: 'tree', path: canonical, excluded: [] }, root),
  );
  if (excluded !== undefined) throw new NestedBrainScopeError(excluded);
}

export function assertServerContentFolder(
  scope: ContentScope,
  contentDir: string,
  fullPath: string,
  walk: boolean,
): void {
  assertServerContentSubtree(scope, fullPath);
  if (walk && statSync(fullPath, { throwIfNoEntry: false })?.isDirectory())
    assertBrainContentSubtree(fullPath, contentDir);
}

export type ContentPathAdmission = (
  contentRelativePath: string,
  extent: 'entry' | 'subtree' | 'source' | 'subtree-source',
) => void;

function contentPathOf(roots: readonly string[], fullPath: string): string | undefined {
  const root = roots.find((candidate) => isWithinDir(fullPath, candidate));
  return root === undefined ? undefined : toPosix(relative(root, fullPath));
}

function fileInTheWay(path: string): string | undefined {
  let underFile = false;
  for (let cursor = path; ; cursor = dirname(cursor)) {
    try {
      if (lstatSync(cursor, { throwIfNoEntry: false }) !== undefined) {
        if (underFile) return cursor;
        if (cursor === path) return undefined;
        return statSync(cursor, { throwIfNoEntry: false })?.isDirectory() === false
          ? cursor
          : undefined;
      }
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'ELOOP') throw new SymlinkEscapeError('symlink cycle in path');
      if (code !== 'ENOTDIR') throw error;
      underFile = true;
    }
    if (dirname(cursor) === cursor) return undefined;
  }
}

function admittedFileInTheWay(
  scope: ContentScope,
  contentDir: string,
  contentRelativePath: string,
): string | undefined {
  const file = fileInTheWay(resolveLexicalContentEntryPath(contentDir, contentRelativePath));
  if (file === undefined) return undefined;
  assertNoSymlinkEscape(file, resolve(contentDir));
  assertServerContentPath(scope, file);
  return file;
}

export function admitsSourceUnderFile(
  scope: ContentScope,
  contentDir: string,
  contentRelativePath: string,
): boolean {
  return admittedFileInTheWay(scope, contentDir, contentRelativePath) !== undefined;
}

function admitSource(scope: ContentScope, contentDir: string, contentRelativePath: string): void {
  if (admitsSourceUnderFile(scope, contentDir, contentRelativePath)) return;
  const fullPath = resolveLexicalContentEntryPath(contentDir, contentRelativePath);
  if (lstatSync(fullPath, { throwIfNoEntry: false })?.isSymbolicLink() !== true) {
    resolveUncheckedFolderEntryPath(contentDir, contentRelativePath);
    assertServerContentPath(scope, fullPath);
    return;
  }
  const folder = dirname(fullPath);
  assertNoSymlinkEscape(folder, resolve(contentDir));
  assertCanonicalInScope(scope, join(realpathSync(folder), basename(fullPath)));
}

export function refuseEntryUnderFile(
  scope: ContentScope,
  contentDir: string,
  contentRelativePath: string,
): void {
  const file = admittedFileInTheWay(scope, contentDir, contentRelativePath);
  if (file !== undefined) throw nameCollision(toPosix(relative(resolve(contentDir), file)));
}

function resolveEntry(
  scope: ContentScope,
  contentDir: string,
  contentRelativePath: string,
): string {
  refuseEntryUnderFile(scope, contentDir, contentRelativePath);
  return resolveUncheckedFolderEntryPath(contentDir, contentRelativePath);
}

export function contentPathAdmission(
  scope: ContentScope,
  contentDir: string,
): ContentPathAdmission {
  const roots = [scope.path, resolve(contentDir)];
  return (contentRelativePath, extent) => {
    try {
      switch (extent) {
        case 'source':
          admitSource(scope, contentDir, contentRelativePath);
          return;
        case 'entry':
          assertServerContentPath(scope, resolveEntry(scope, contentDir, contentRelativePath));
          return;
        case 'subtree':
          assertServerContentFolder(
            scope,
            contentDir,
            resolveEntry(scope, contentDir, contentRelativePath),
            true,
          );
          return;
        case 'subtree-source':
          if (admitsSourceUnderFile(scope, contentDir, contentRelativePath)) return;
          assertServerContentFolder(
            scope,
            contentDir,
            resolveUncheckedFolderEntryPath(contentDir, contentRelativePath),
            true,
          );
          return;
        default:
          throw new Error(`Unhandled content path extent: ${String(extent satisfies never)}`);
      }
    } catch (error) {
      if (!(error instanceof NestedBrainScopeError)) throw error;
      throw new NestedBrainScopeError(error.projectRoot, contentPathOf(roots, error.projectRoot));
    }
  };
}
