import { decodeWholeFileUtf8, isZipContainerAssetClass } from './asset-type.ts';
import { DOCUMENT_OPEN_BYTE_LIMIT } from './constants/document-open.ts';
import { foldNameAsResolved, isGitDirName } from './constants/openknowledge-dir.ts';
import { isTextDocumentName, textFileYieldsToPageSibling } from './constants/upload.ts';
import { type FileRoute, fileRouteOfName } from './file-route.ts';
import type { StoredFileReason } from './schemas/api/document-read.ts';
import {
  isSecretPath,
  isSecretStoredFileOrAlias,
  type ReadFileHead,
  SECRET_FILE_HEAD_BYTES,
} from './secret-paths.ts';
import { isTransientName } from './util/transient-name.ts';

export { type FileRoute, fileRouteOfName } from './file-route.ts';

export const OUT_OF_SCOPE_REASONS = ['ignored', 'secret', 'reserved-path', 'name', 'size'] as const;

export type OutOfScopeReason = (typeof OUT_OF_SCOPE_REASONS)[number];

export type ScopeRefusal = Extract<OutOfScopeReason, 'ignored' | 'reserved-path'>;

export type RouteVerdict =
  | { readonly route: FileRoute }
  | { readonly route: 'out-of-scope'; readonly reason: OutOfScopeReason };

export interface RoutedFile {
  readonly relPath: string;
  readonly readSize?: () => number | null | undefined;
  readonly readsAsUtf8?: () => boolean | undefined;
  readonly readHead?: ReadFileHead;
}

export interface RouteScope {
  readonly refusal: (relPath: string, route: FileRoute) => ScopeRefusal | undefined;
  readonly isSkillFolderFile?: (relPath: string) => boolean;
  readonly claimedRoute?: (relPath: string) => FileRoute | undefined;
  readonly pageExists?: (pagePath: string) => boolean;
  readonly maxFileBytes?: number;
  readonly deferOversizedSkillPages?: true;
}

export const NAME_ONLY_SCOPE: RouteScope = { refusal: () => undefined };

export function isAdmissibleDocumentName(raw: string): boolean {
  return (
    raw !== '' &&
    !raw.split('/').includes('..') &&
    !raw.startsWith('/') &&
    !raw.includes('\0') &&
    !raw.includes('\\')
  );
}

export function isDocumentName(relPath: string): boolean {
  return fileRouteOfName(relPath) === 'page' || isTextDocumentName(relPath);
}

const SKILL_MANIFEST = 'skill.md';

function basenameOf(relPath: string): string {
  return relPath.slice(relPath.lastIndexOf('/') + 1);
}

function isUsableRelPath(relPath: string): boolean {
  return (
    relPath !== '' &&
    !relPath.includes('\0') &&
    relPath.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

export { isAbsoluteLinkTarget } from './link-target.ts';

export function hasGitSegment(relPath: string): boolean {
  return relPath.split('/').some((segment) => isGitDirName(foldNameAsResolved(segment)));
}

export function isGitOrSecretInboundPath(relPath: string, storedClass: string | null): boolean {
  return (
    hasGitSegment(relPath) ||
    isSecretStoredFileOrAlias(
      relPath,
      storedClass !== null && isZipContainerAssetClass(storedClass),
    )
  );
}

export function isWholeFileUtf8(bytes: Uint8Array): boolean {
  return decodeWholeFileUtf8(bytes) !== undefined;
}

export type DocumentBytesShortfall = 'too-large' | 'not-utf8';

export function documentBytesShortfall(bytes: Uint8Array): DocumentBytesShortfall | undefined {
  if (bytes.byteLength > DOCUMENT_OPEN_BYTE_LIMIT) return 'too-large';
  return isWholeFileUtf8(bytes) ? undefined : 'not-utf8';
}

export function routedBytes(relPath: string, bytes: Uint8Array): RoutedFile {
  return {
    relPath,
    readSize: () => bytes.byteLength,
    readsAsUtf8: () => isWholeFileUtf8(bytes),
    readHead: () => bytes.subarray(0, SECRET_FILE_HEAD_BYTES),
  };
}

type DocumentRouteDecision =
  | { readonly route: 'page' }
  | { readonly route: 'file'; readonly storedFileReason?: StoredFileReason };

function pageBytesDecision(file: RoutedFile): DocumentRouteDecision {
  const size = file.readSize?.();
  if (size === null) return { route: 'page' };
  if (file.readSize !== undefined && size === undefined)
    return { route: 'file', storedFileReason: 'retained_as_asset' };
  if (typeof size === 'number' && size > DOCUMENT_OPEN_BYTE_LIMIT)
    return { route: 'file', storedFileReason: 'over_edit_limit' };
  if (file.readsAsUtf8?.() === false) return { route: 'file', storedFileReason: 'not_utf8' };
  return { route: 'page' };
}

function claimedDecision(route: FileRoute): DocumentRouteDecision {
  return route === 'file' ? { route, storedFileReason: 'retained_as_asset' } : { route };
}

function markdownRoute(file: RoutedFile, scope: RouteScope): DocumentRouteDecision {
  const inSkillFolder = scope.isSkillFolderFile?.(file.relPath) === true;
  if (
    scope.deferOversizedSkillPages === true &&
    inSkillFolder &&
    (file.readSize?.() ?? 0) > DOCUMENT_OPEN_BYTE_LIMIT
  ) {
    const claimed = scope.claimedRoute?.(file.relPath);
    return claimed === undefined ? { route: 'page' } : claimedDecision(claimed);
  }
  const isManifest = basenameOf(file.relPath).toLowerCase() === SKILL_MANIFEST;
  const companionUtf8 =
    inSkillFolder && !isManifest && file.readsAsUtf8 !== undefined ? file.readsAsUtf8() : true;
  if (companionUtf8 === false) return { route: 'file', storedFileReason: 'protected_location' };
  const claimed = scope.claimedRoute?.(file.relPath);
  if (claimed !== undefined) return claimedDecision(claimed);
  if (inSkillFolder)
    return companionUtf8 === true
      ? { route: 'page' }
      : { route: 'file', storedFileReason: 'protected_location' };
  return pageBytesDecision(file);
}

function textRoute(file: RoutedFile, scope: RouteScope): DocumentRouteDecision {
  if (!isAdmissibleDocumentName(file.relPath))
    return { route: 'file', storedFileReason: 'retained_as_asset' };
  const { pageExists } = scope;
  if (pageExists !== undefined && textFileYieldsToPageSibling(file.relPath, pageExists))
    return { route: 'file', storedFileReason: 'page_collision' };
  const claimed = scope.claimedRoute?.(file.relPath);
  if (claimed !== undefined) return claimedDecision(claimed);
  return pageBytesDecision(file);
}

function documentRoute(file: RoutedFile, scope: RouteScope): DocumentRouteDecision {
  if (fileRouteOfName(file.relPath) === 'page') return markdownRoute(file, scope);
  return isTextDocumentName(file.relPath) ? textRoute(file, scope) : { route: 'file' };
}

type OutOfScopeVerdict = Extract<RouteVerdict, { readonly route: 'out-of-scope' }>;

function outOfScope(reason: OutOfScopeReason): OutOfScopeVerdict {
  return { route: 'out-of-scope', reason };
}

function routeAndAdmitDecision(
  file: RoutedFile,
  scope: RouteScope,
): OutOfScopeVerdict | DocumentRouteDecision {
  const { relPath } = file;
  if (!isUsableRelPath(relPath)) return outOfScope('name');
  if (hasGitSegment(relPath)) return outOfScope('reserved-path');
  if (isSecretPath(relPath, file.readHead)) return outOfScope('secret');
  if (isTransientName(relPath)) return outOfScope('ignored');
  const decision = documentRoute(file, scope);
  const refused = scope.refusal(relPath, decision.route);
  if (refused !== undefined) return outOfScope(refused);
  if (decision.route === 'file' && scope.maxFileBytes !== undefined) {
    const size = file.readSize?.();
    if (typeof size === 'number' && size > scope.maxFileBytes) return outOfScope('size');
  }
  return decision;
}

export function routeAndAdmit(file: RoutedFile, scope: RouteScope): RouteVerdict {
  const decision = routeAndAdmitDecision(file, scope);
  return decision.route === 'out-of-scope' ? decision : { route: decision.route };
}

export type DocumentImportRouteVerdict =
  | { readonly route: 'page' }
  | { readonly route: 'file'; readonly storedFileReason: StoredFileReason }
  | { readonly route: 'out-of-scope'; readonly reason: OutOfScopeReason };

export function documentImportRouteAndAdmit(
  file: RoutedFile,
  scope: RouteScope,
): DocumentImportRouteVerdict {
  const decision = routeAndAdmitDecision(file, scope);
  if (decision.route === 'out-of-scope') return decision;
  if (decision.route === 'page') return decision;
  return {
    route: 'file',
    storedFileReason: decision.storedFileReason ?? 'retained_as_asset',
  };
}
