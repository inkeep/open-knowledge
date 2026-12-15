import { storedAssetMediaKind } from '@inkeep/openknowledge-core/asset-type';
import {
  brainSkillContentDocName,
  isManagedArtifactDocName,
  parseManagedArtifactName,
} from '@inkeep/openknowledge-core/constants/cc1';
import {
  DOCUMENT_OPEN_BYTE_LIMIT,
  isDocumentOverOpenByteLimit,
} from '@inkeep/openknowledge-core/constants/document-open';
import type { InlineAssetMediaKind } from '@inkeep/openknowledge-core/constants/upload';
import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import { resolveWikiLinkTargetDocName } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import {
  hashFromDocOrArtifactName,
  hashFromStudioDocName,
  type SkillPreviewFlavor,
} from '@/lib/doc-hash';
import { parseBrainSkillContentDocName } from '@/lib/managed-artifact-doc-name';
import { SKILL_MD_PATH } from '@/lib/skill-sort';
import { documentEditorKind } from './document-editor-kind';
import { computeAncestors, defaultInitialDir, hasConfigPathSegment } from './file-tree-utils';

export type SkillFileView = 'preview' | 'source';

export type DocumentView = 'studio' | 'plain';

export type ResolvedNavigationTarget =
  | {
      kind: 'doc';
      target: string;
      docName: string;
      view?: 'studio';
    }
  | {
      kind: 'folder-index';
      target: string;
      folderPath: string;
      docName: string;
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
      docName: string;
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

function folderOfDocName(docName: string): string {
  return docName.slice(0, docName.lastIndexOf('/'));
}

export type SkillFileNavigationTarget = Extract<ResolvedNavigationTarget, { kind: 'skill-file' }>;

export type DocNavigationTarget = Extract<ResolvedNavigationTarget, { kind: 'doc' }>;

export function docNavigationTarget(docName: string, view: DocumentView): DocNavigationTarget {
  return view === 'studio' && parseBrainSkillContentDocName(docName) !== null
    ? { kind: 'doc', target: docName, docName, view: 'studio' }
    : { kind: 'doc', target: docName, docName };
}

export function documentViewOfTarget(target: ResolvedNavigationTarget | null): DocumentView {
  return target?.kind === 'doc' && target.view === 'studio' ? 'studio' : 'plain';
}

export function hashFromDocNavigationTarget(target: DocNavigationTarget): string {
  return target.view === 'studio'
    ? hashFromStudioDocName(target.docName)
    : hashFromDocOrArtifactName(target.docName);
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
  const parsed = parseManagedArtifactName(target.docName);
  if (parsed?.kind !== 'skill' || parsed.scope !== 'global') return null;
  return skillFileNavigationTarget({
    scope: 'global',
    name: parsed.name,
    path: parsed.rel ?? SKILL_MD_PATH,
    ...(parsed.host ? { host: parsed.host } : {}),
  });
}

export function deriveKnownFolderPaths(docNames: Iterable<string>): Set<string> {
  const folderPaths = new Set<string>();
  for (const docName of docNames) {
    for (const ancestor of computeAncestors(docName)) {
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
  if (isManagedArtifactDocName(target)) {
    const parsed = parseManagedArtifactName(target);
    if (parsed?.kind === 'skill' && parsed.scope === 'project') {
      const docName = brainSkillContentDocName(parsed.name);
      return { kind: 'doc', target: docName, docName };
    }
    return { kind: 'doc', target, docName: target };
  }
  if (parseBrainSkillContentDocName(target)) {
    return { kind: 'doc', target, docName: target };
  }
  const { normalizedTarget, expectsFolder } = normalizeTargetPath(target);
  if (!normalizedTarget) {
    return { kind: 'missing', target: normalizedTarget };
  }
  if (!expectsFolder && isDocumentOpeningFilePath(normalizedTarget)) {
    return { kind: 'doc', target: normalizedTarget, docName: normalizedTarget };
  }
  const resolvedDocName = expectsFolder
    ? undefined
    : resolveWikiLinkTargetDocName(normalizedTarget, {
        pages,
        pagesBySlug: options.pagesBySlug ?? new Map<string, string>(),
        pagesByBasename: options.pagesByBasename,
      });

  const canonicalIndexPath = resolveName(pages, `${normalizedTarget}/index`);
  if (
    canonicalIndexPath !== undefined &&
    (expectsFolder || resolvedDocName === canonicalIndexPath)
  ) {
    return {
      kind: 'folder-index',
      target: normalizedTarget,
      folderPath: folderOfDocName(canonicalIndexPath),
      docName: canonicalIndexPath,
      noteKind: 'canonical-index',
    };
  }

  const leaf = normalizedTarget.split('/').pop();
  const legacyFolderNotePath = leaf ? resolveName(pages, `${normalizedTarget}/${leaf}`) : undefined;
  if (
    legacyFolderNotePath !== undefined &&
    (expectsFolder || resolvedDocName === legacyFolderNotePath)
  ) {
    return {
      kind: 'folder-index',
      target: normalizedTarget,
      folderPath: folderOfDocName(legacyFolderNotePath),
      docName: legacyFolderNotePath,
      noteKind: 'legacy-folder-note',
    };
  }

  if (resolvedDocName !== undefined) {
    return { kind: 'doc', target: resolvedDocName, docName: resolvedDocName };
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
  docName: string,
  size: number | null | undefined,
  limit = DOCUMENT_OPEN_BYTE_LIMIT,
): ResolvedNavigationTarget | null {
  if (typeof size !== 'number' || !isDocumentOverOpenByteLimit(size, limit)) return null;
  return {
    kind: 'large-file',
    target: docName,
    docName,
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
    largeFileNavigationTarget(target.docName, pageMeta.get(target.docName)?.size, limit) ?? target
  );
}

export function docNameForNavigationTarget(target: ResolvedNavigationTarget): string | null {
  switch (target.kind) {
    case 'doc':
    case 'folder-index':
    case 'large-file':
      return target.docName;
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
          target.kind === 'asset' ? target.assetPath : docNameForNavigationTarget(target),
        );
  return hasConfigPathSegment(dir) ? '' : dir;
}
