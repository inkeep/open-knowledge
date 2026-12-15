import { isTextDocumentName } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  documentImportRouteAndAdmit,
  fileRouteOfName,
  NAME_ONLY_SCOPE,
  type RouteScope,
  routeAndAdmit,
  routedBytes,
} from '@inkeep/openknowledge-core/route-admit';
import {
  holdsDocumentAt,
  inLiveSkillFolder,
  type LiveDocumentPaths,
} from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { admittedCreatePath, admittedNewPath } from './brain-document-name.ts';
import type { DocId } from './storage/doc-id.ts';
import type { DocRegistry } from './storage/providers.ts';

type CatalogPaths = Partial<Pick<DocRegistry, 'resolvePath' | 'pathForId'>>;

export type CatalogRouteScope = Required<Pick<RouteScope, 'isSkillFolderFile' | 'pageExists'>>;

function livePaths(registry: CatalogPaths): LiveDocumentPaths<DocId> {
  return {
    resolvePath: (relPath) => registry.resolvePath?.(relPath) ?? { ok: false },
    pathForId: (id) => registry.pathForId?.(id),
  };
}

export function documentAt(registry: CatalogPaths): (relPath: string) => boolean {
  const paths = livePaths(registry);
  return (relPath) => holdsDocumentAt(paths, relPath);
}

export function skillFolderFiles(registry: CatalogPaths): (relPath: string) => boolean {
  const paths = livePaths(registry);
  return (relPath) => inLiveSkillFolder(paths, relPath);
}

export function catalogRouteScope(registry: CatalogPaths): CatalogRouteScope {
  return { isSkillFolderFile: skillFolderFiles(registry), pageExists: documentAt(registry) };
}

export function createsStoredFile(
  path: string,
  content: string,
  scope: CatalogRouteScope,
): boolean {
  if (fileRouteOfName(path) === 'page') return false;
  if (!isTextDocumentName(path)) {
    const leaf = path.slice(path.lastIndexOf('/') + 1);
    return leaf.lastIndexOf('.') > 0;
  }
  const verdict = routeAndAdmit(routedBytes(path, new TextEncoder().encode(content)), {
    ...NAME_ONLY_SCOPE,
    ...scope,
  });
  return verdict.route !== 'page';
}

export type CreateFileRefusal =
  | 'not-a-document'
  | 'over-edit-limit'
  | 'page-collision'
  | 'kept-as-file';

export function createFileRefusal(
  path: string,
  content: string,
  scope: CatalogRouteScope,
): CreateFileRefusal | undefined {
  if (!createsStoredFile(path, content, scope)) return undefined;
  if (!isTextDocumentName(path)) return 'not-a-document';
  const verdict = documentImportRouteAndAdmit(
    routedBytes(path, new TextEncoder().encode(content)),
    { ...NAME_ONLY_SCOPE, ...scope },
  );
  if (verdict.route === 'file' && verdict.storedFileReason === 'page_collision')
    return 'page-collision';
  return verdict.route === 'file' && verdict.storedFileReason === 'over_edit_limit'
    ? 'over-edit-limit'
    : 'kept-as-file';
}

export function routedCreatePath(
  raw: string,
  readOnlySkills: ReadonlySet<string> | undefined,
): DocumentPath {
  return isTextDocumentName(raw) && fileRouteOfName(raw) !== 'page'
    ? admittedNewPath(raw, readOnlySkills)
    : admittedCreatePath(raw, readOnlySkills);
}
