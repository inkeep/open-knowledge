import { storedAssetMediaKind } from '@inkeep/openknowledge-core/asset-type';
import {
  brainSkillContentPath,
  isManagedArtifactRoom,
  parseManagedArtifactName,
} from '@inkeep/openknowledge-core/constants/cc1';
import {
  DOCUMENT_OPEN_BYTE_LIMIT,
  isDocumentOverOpenByteLimit,
} from '@inkeep/openknowledge-core/constants/document-open';
import type { InlineAssetMediaKind } from '@inkeep/openknowledge-core/constants/upload';
import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import { resolveWikiLinkTargetPath } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import {
  hashFromDocOrArtifactName,
  hashFromStudioPath,
  type SkillPreviewFlavor,
} from '@/lib/doc-hash';
import { parseBrainSkillContentPath } from '@/lib/managed-artifact-doc-name';
import { SKILL_MD_PATH } from '@/lib/skill-sort';
import { documentEditorKind } from './document-editor-kind';
import { computeAncestors, defaultInitialDir, hasConfigPathSegment } from './file-tree-utils';

export type SkillFileView = 'preview' | 'source';

export type DocumentView = 'studio' | 'plain';

export type ResolvedNavigationTarget =
  | {
      kind: 'doc';
      target: string;
      documentPath: string;
      view?: 'studio';
    }
  | {
      kind: 'folder-index';
      target: string;
      folderPath: string;
      documentPath: string;
      noteKind: 'canonical-index' | 'legacy-folder-note';
    }
  | {
      kind: 'folder';
      target: string;
      folderPath: string;
    }
  | {
      kind: 'asset';
      target: string;
      assetPath: string;
      mediaKind: InlineAssetMediaKind | null;
    }
  | {
      kind: 'skill-file';
      target: string;
      scope: SkillScope;
      name: string;
      path: string;
      host?: string;
      initialView?: SkillFileView;
    }
  | {
      kind: 'skills';
      target: string;
    }
  | {
      kind: 'skill-preview';
      target: string;
      flavor: SkillPreviewFlavor;
      source: string;
      name: string;
      subtitle: string;
      level?: SkillScope;
      path?: string;
    }
  | {
      kind: 'large-file';
      target: string;
      documentPath: string;
      size: number;
      limit: number;
    }
  | {
      kind: 'missing';
      target: string;
    };

export type ResolvedContentTarget = Exclude<
  ResolvedNavigationTarget,
  { kind: 'skills' | 'skill-preview' }
>;

interface DocumentSizeMeta {
  size?: number;
}

export function normalizeTargetPath(target: string): {
  normalizedTarget: string;
  expectsFolder: boolean;
} {
  const trimmed = target.trim();
  return {
    normalizedTarget: trimmed
      .replace(/^\.\/+/, '')
      .replace(/^\/+/, '')
      .replace(/\/+$/g, ''),
    expectsFolder: /\/+$/.test(trimmed),
  };
}

function folderOfPath(documentPath: string): string {
  return documentPath.slice(0, documentPath.lastIndexOf('/'));
}

export type SkillFileNavigationTarget = Extract<ResolvedNavigationTarget, { kind: 'skill-file' }>;

export type DocNavigationTarget = Extract<ResolvedNavigationTarget, { kind: 'doc' }>;

export function docNavigationTarget(documentPath: string, view: DocumentView): DocNavigationTarget {
  return view === 'studio' && parseBrainSkillContentPath(documentPath) !== null
    ? { kind: 'doc', target: documentPath, documentPath, view: 'studio' }
    : { kind: 'doc', target: documentPath, documentPath };
}

export function documentViewOfTarget(target: ResolvedNavigationTarget | null): DocumentView {
  return target?.kind === 'doc' && target.view === 'studio' ? 'studio' : 'plain';
}

export function hashFromDocNavigationTarget(target: DocNavigationTarget): string {
  return target.view === 'studio'
    ? hashFromStudioPath(target.documentPath)
    : hashFromDocOrArtifactName(target.documentPath);
}

export function skillFileNavigationTarget(
  file: Omit<SkillFileNavigationTarget, 'kind' | 'target'>,
): SkillFileNavigationTarget {
  return {
    kind: 'skill-file',
    target: `${file.scope}/${file.name}${file.host ? `:${file.host}` : ''}/${file.path}`,
    scope: file.scope,
    name: file.name,
    path: file.path,
    ...(file.host ? { host: file.host } : {}),
    ...(file.initialView === undefined ? {} : { initialView: file.initialView }),
  };
}

export function machineSkillOpen(
  target: ResolvedNavigationTarget,
): SkillFileNavigationTarget | null {
  if (target.kind !== 'doc') return null;
  const parsed = parseManagedArtifactName(target.documentPath);
  if (parsed?.kind !== 'skill' || parsed.scope !== 'global') return null;
  return skillFileNavigationTarget({
    scope: 'global',
    name: parsed.name,
    path: parsed.rel ?? SKILL_MD_PATH,
    ...(parsed.host ? { host: parsed.host } : {}),
  });
}

export function deriveKnownFolderPaths(documentPaths: Iterable<string>): Set<string> {
  const folderPaths = new Set<string>();
  for (const documentPath of documentPaths) {
    for (const ancestor of computeAncestors(documentPath)) {
      folderPaths.add(ancestor);
    }
  }
  return folderPaths;
}

function isDocumentOpeningFilePath(path: string): boolean {
  return documentEditorKind(path) !== 'markdown';
}

export function configContentNavigationTarget(
  path: string,
  options: { pages: ReadonlySet<string> },
): ResolvedContentTarget | null {
  if (!hasConfigPathSegment(path)) return null;
  if (resolveName(options.pages, path) !== undefined) return null;
  return assetNavigationTarget(path, undefined);
}

export function assetNavigationTarget(
  assetPath: string,
  assetClass: string | undefined,
): Extract<ResolvedContentTarget, { kind: 'asset' }> {
  return {
    kind: 'asset',
    target: assetPath,
    assetPath,
    mediaKind: storedAssetMediaKind({ assetClass, name: assetPath }),
  };
}

export function resolveNavigationTarget(
  requestedTarget: string,
  options: {
    pages: ReadonlySet<string>;
    folderPaths?: ReadonlySet<string>;
    pagesBySlug?: ReadonlyMap<string, string>;
    pagesByBasename?: ReadonlyMap<string, string>;
  },
): ResolvedContentTarget {
  const target = requestedTarget;
  const { pages } = options;
  if (isManagedArtifactRoom(target)) {
    const parsed = parseManagedArtifactName(target);
    if (parsed?.kind === 'skill' && parsed.scope === 'project') {
      const documentPath = brainSkillContentPath(parsed.name);
      return { kind: 'doc', target: documentPath, documentPath };
    }
    return { kind: 'doc', target, documentPath: target };
  }
  if (parseBrainSkillContentPath(target)) {
    return { kind: 'doc', target, documentPath: target };
  }
  const { normalizedTarget, expectsFolder } = normalizeTargetPath(target);
  if (!normalizedTarget) {
    return { kind: 'missing', target: normalizedTarget };
  }
  if (!expectsFolder && isDocumentOpeningFilePath(normalizedTarget)) {
    return { kind: 'doc', target: normalizedTarget, documentPath: normalizedTarget };
  }
  const resolvedPath = expectsFolder
    ? undefined
    : resolveWikiLinkTargetPath(normalizedTarget, {
        pages,
        pagesBySlug: options.pagesBySlug ?? new Map<string, string>(),
        pagesByBasename: options.pagesByBasename,
      });

  const canonicalIndexPath = resolveName(pages, `${normalizedTarget}/index`);
  if (canonicalIndexPath !== undefined && (expectsFolder || resolvedPath === canonicalIndexPath)) {
    return {
      kind: 'folder-index',
      target: normalizedTarget,
      folderPath: folderOfPath(canonicalIndexPath),
      documentPath: canonicalIndexPath,
      noteKind: 'canonical-index',
    };
  }

  const leaf = normalizedTarget.split('/').pop();
  const legacyFolderNotePath = leaf ? resolveName(pages, `${normalizedTarget}/${leaf}`) : undefined;
  if (
    legacyFolderNotePath !== undefined &&
    (expectsFolder || resolvedPath === legacyFolderNotePath)
  ) {
    return {
      kind: 'folder-index',
      target: normalizedTarget,
      folderPath: folderOfPath(legacyFolderNotePath),
      documentPath: legacyFolderNotePath,
      noteKind: 'legacy-folder-note',
    };
  }

  if (resolvedPath !== undefined) {
    return { kind: 'doc', target: resolvedPath, documentPath: resolvedPath };
  }

  const knownFolderPaths = options.folderPaths ?? deriveKnownFolderPaths(pages);
  const folderPath = resolveName(knownFolderPaths, normalizedTarget);
  if (folderPath !== undefined) {
    return {
      kind: 'folder',
      target: normalizedTarget,
      folderPath,
    };
  }

  if (!expectsFolder) {
    const configTarget = configContentNavigationTarget(normalizedTarget, { pages });
    if (configTarget) return configTarget;
  }
  return { kind: 'missing', target: normalizedTarget };
}

export function downgradeFolderIndexForHashNav(
  target: ResolvedNavigationTarget,
): ResolvedNavigationTarget {
  if (target.kind !== 'folder-index') return target;
  return {
    kind: 'folder',
    target: target.folderPath,
    folderPath: target.folderPath,
  };
}

export function addressNameForNavigationTarget(target: ResolvedNavigationTarget): string {
  return target.kind === 'folder' || target.kind === 'folder-index'
    ? target.folderPath
    : target.target;
}

export function largeFileNavigationTarget(
  documentPath: string,
  size: number | null | undefined,
  limit = DOCUMENT_OPEN_BYTE_LIMIT,
): ResolvedNavigationTarget | null {
  if (typeof size !== 'number' || !isDocumentOverOpenByteLimit(size, limit)) return null;
  return {
    kind: 'large-file',
    target: documentPath,
    documentPath,
    size,
    limit,
  };
}

export function withLargeFileOpenGuard(
  target: ResolvedNavigationTarget,
  pageMeta: ReadonlyMap<string, DocumentSizeMeta>,
  limit = DOCUMENT_OPEN_BYTE_LIMIT,
): ResolvedNavigationTarget {
  if (target.kind !== 'doc' && target.kind !== 'folder-index') return target;
  return (
    largeFileNavigationTarget(
      target.documentPath,
      pageMeta.get(target.documentPath)?.size,
      limit,
    ) ?? target
  );
}

export function documentPathForNavigationTarget(target: ResolvedNavigationTarget): string | null {
  switch (target.kind) {
    case 'doc':
    case 'folder-index':
    case 'large-file':
      return target.documentPath;
    case 'missing':
      return target.target;
    case 'asset':
    case 'skill-file':
    case 'skills':
    case 'skill-preview':
    case 'folder':
      return null;
  }
}

export function createDirForNavigationTarget(target: ResolvedNavigationTarget | null): string {
  if (target === null) return '';
  const dir =
    target.kind === 'folder' || target.kind === 'folder-index'
      ? target.folderPath
      : defaultInitialDir(
          target.kind === 'asset' ? target.assetPath : documentPathForNavigationTarget(target),
        );
  return hasConfigPathSegment(dir) ? '' : dir;
}
