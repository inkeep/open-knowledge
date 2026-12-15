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
import { currentDocumentIndex, getPageListCache } from '@/editor/page-list-cache';
import {
  hashFromListedDocOrNewPage,
  hashFromStudioDocName,
  type SkillPreviewFlavor,
} from '@/lib/doc-hash';
import { normalizeDocNameInput } from '@/lib/doc-paths';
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

function extensionlessTargetPath(target: string): string {
  return normalizeDocNameInput(target).replace(/\/+$/g, '');
}

function folderOfDocName(docName: string): string {
  return docName.slice(0, docName.lastIndexOf('/'));
}

const MARKDOWN_TARGET_EXTENSION = /\.(md|mdx)$/i;

function managedArtifactNavigationTarget(target: string, pages: ReadonlySet<string>): string {
  const { normalizedTarget, expectsFolder } = normalizeTargetPath(target);
  if (expectsFolder || !MARKDOWN_TARGET_EXTENSION.test(normalizedTarget)) return target;
  if (resolveName(pages, normalizedTarget) !== undefined) return target;
  return normalizedTarget.replace(MARKDOWN_TARGET_EXTENSION, '');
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

export function hashFromDocNavigationTarget(target: DocNavigationTarget): string | null {
  return target.view === 'studio'
    ? hashFromStudioDocName(target.docName)
    : hashFromListedDocOrNewPage(
        currentDocumentIndex(),
        getPageListCache()?.pages ?? new Set(),
        target.docName,
      );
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

export type MachineSkillOpen =
  | { kind: 'file'; target: SkillFileNavigationTarget }
  | { kind: 'reference'; name: string; host?: string; stem: string; missingPath: string };

function markdownPathWithDefaultExtension(rel: string): string {
  const leaf = rel.slice(rel.lastIndexOf('/') + 1);
  return leaf.lastIndexOf('.') > 0 ? rel : `${rel}.md`;
}

export function machineSkillOpen(target: ResolvedNavigationTarget): MachineSkillOpen | null {
  if (target.kind !== 'doc') return null;
  const parsed = parseManagedArtifactName(target.docName);
  if (parsed?.kind !== 'skill' || parsed.scope !== 'global') return null;
  const file = {
    scope: 'global' as const,
    name: parsed.name,
    ...(parsed.host ? { host: parsed.host } : {}),
  };
  if (parsed.rel === null) {
    return { kind: 'file', target: skillFileNavigationTarget({ ...file, path: SKILL_MD_PATH }) };
  }
  if (MARKDOWN_TARGET_EXTENSION.test(parsed.rel)) {
    return { kind: 'file', target: skillFileNavigationTarget({ ...file, path: parsed.rel }) };
  }
  return {
    kind: 'reference',
    name: parsed.name,
    ...(parsed.host ? { host: parsed.host } : {}),
    stem: parsed.rel,
    missingPath: markdownPathWithDefaultExtension(parsed.rel),
  };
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

function configReadOnlyAssetPath(docName: string, docExt?: string): string {
  if (docExt !== undefined) return `${docName}${docExt}`;
  return markdownPathWithDefaultExtension(docName);
}

function isDocumentOpeningFilePath(path: string): boolean {
  return documentEditorKind(path) !== 'markdown';
}

export function configContentNavigationTarget(
  docName: string,
  options: { pages: ReadonlySet<string>; docExt?: string },
): ResolvedContentTarget | null {
  if (!hasConfigPathSegment(docName)) return null;
  if (resolveName(options.pages, docName) !== undefined) return null;
  return assetNavigationTarget(configReadOnlyAssetPath(docName, options.docExt), undefined);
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
  const artifactTarget = managedArtifactNavigationTarget(target, options.pages);
  if (isManagedArtifactDocName(artifactTarget)) {
    const parsed = parseManagedArtifactName(artifactTarget);
    if (parsed?.kind === 'skill' && parsed.scope === 'project') {
      const docName = brainSkillContentDocName(parsed.name);
      return { kind: 'doc', target: docName, docName };
    }
    return { kind: 'doc', target: artifactTarget, docName: artifactTarget };
  }
  if (parseBrainSkillContentDocName(artifactTarget)) {
    return { kind: 'doc', target: artifactTarget, docName: artifactTarget };
  }
  const { normalizedTarget, expectsFolder } = normalizeTargetPath(target);
  if (!normalizedTarget) {
    return { kind: 'missing', target: normalizedTarget };
  }
  if (!expectsFolder && isDocumentOpeningFilePath(normalizedTarget)) {
    return { kind: 'doc', target: normalizedTarget, docName: normalizedTarget };
  }
  const extensionlessTarget = extensionlessTargetPath(target);

  const resolvedDocName = expectsFolder
    ? undefined
    : resolveWikiLinkTargetDocName(normalizedTarget, {
        pages: options.pages,
        pagesBySlug: options.pagesBySlug ?? new Map<string, string>(),
        pagesByBasename: options.pagesByBasename,
      });

  const folderTargets = expectsFolder
    ? [extensionlessTarget]
    : [normalizedTarget, extensionlessTarget];
  for (const folderTarget of folderTargets) {
    const canonicalIndexDocName = resolveName(options.pages, `${folderTarget}/index`);
    if (
      canonicalIndexDocName !== undefined &&
      (expectsFolder || resolvedDocName === canonicalIndexDocName)
    ) {
      return {
        kind: 'folder-index',
        target: folderTarget,
        folderPath: folderOfDocName(canonicalIndexDocName),
        docName: canonicalIndexDocName,
        noteKind: 'canonical-index',
      };
    }

    const leaf = folderTarget.split('/').pop();
    const legacyFolderNoteDocName = leaf
      ? resolveName(options.pages, `${folderTarget}/${leaf}`)
      : undefined;
    if (
      legacyFolderNoteDocName !== undefined &&
      (expectsFolder || resolvedDocName === legacyFolderNoteDocName)
    ) {
      return {
        kind: 'folder-index',
        target: folderTarget,
        folderPath: folderOfDocName(legacyFolderNoteDocName),
        docName: legacyFolderNoteDocName,
        noteKind: 'legacy-folder-note',
      };
    }
  }

  if (resolvedDocName !== undefined) {
    return { kind: 'doc', target: resolvedDocName, docName: resolvedDocName };
  }

  const knownFolderPaths = options.folderPaths ?? deriveKnownFolderPaths(options.pages);
  const folderPath = resolveName(knownFolderPaths, extensionlessTarget);
  if (folderPath !== undefined) {
    return {
      kind: 'folder',
      target: extensionlessTarget,
      folderPath,
    };
  }

  if (!expectsFolder) {
    const configTarget = configContentNavigationTarget(normalizedTarget, options);
    if (configTarget) return configTarget;
  }
  return {
    kind: 'missing',
    target: extensionlessTarget || normalizedTarget,
  };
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
