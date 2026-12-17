import {
  assertNeverLinkTarget,
  asTargetNamespace,
  type BrokenLinkReason,
  classifyMarkdownHref,
  classifyWikiLinkTarget,
  type ForwardLinkAssetSchema,
  type LocalTargetDiagnosticEvidence,
  type LocalTargetSourceForm,
  resolveAssetBrainPath,
  toWikiLinkSlug,
  type UnresolvedAssetReason,
} from '@inkeep/openknowledge-core';
import { compareSpellings } from '@inkeep/openknowledge-core/utils/target-identity';
import type { z } from 'zod';
import { linkNamesDocumentFile, wikiLinkStem } from './doc-extensions.ts';
import {
  extractLocalTargetOccurrences,
  type LocalTargetOccurrence,
  type OccurrenceSourceForm,
} from './local-target-occurrences.ts';

type LocalTargetKind = 'document' | 'file' | 'unknown';

type LocalTargetStatus = 'exact' | 'fallback' | 'missing' | 'unresolvable';

type LocalTargetResolutionMethod =
  | 'source-relative'
  | 'root-relative'
  | 'tolerant'
  | 'basename'
  | 'none';

export interface LocalTargetInventory {
  resolveDocument(documentPath: string): string | undefined;
  resolveFile(contentRootRelativePath: string): string | undefined;
  resolveFileByBasename:
    | ((basename: string, sourceDocumentPath: string) => string | undefined)
    | null;
  resolveWikiFile?(contentRootRelativePath: string): string | undefined;
  isExcludedFile?(contentRootRelativePath: string): boolean;
  resolveTolerantDocument?(documentPath: string, sourceDocumentPath: string): string | null;
  resolveFolder?(folderPath: string): string | undefined;
}

export function createTolerantDocumentResolver(
  documentNames: Iterable<string>,
): (documentPath: string) => string | null {
  const documents = asTargetNamespace('document', documentNames);
  const sorted = [...documents].sort(compareSpellings);
  const bySlug = new Map<string, string>();
  for (const path of sorted) {
    const slug = toWikiLinkSlug(wikiLinkStem(path));
    if (slug && !bySlug.has(slug)) bySlug.set(slug, path);
  }
  const byBasename = new Map<string, string>();
  for (const path of sorted) {
    const stem = wikiLinkStem(path);
    const slug = toWikiLinkSlug(stem.slice(stem.lastIndexOf('/') + 1));
    if (slug && !byBasename.has(slug)) byBasename.set(slug, path);
  }
  return (documentPath) => {
    const stem = wikiLinkStem(documentPath);
    const slug = toWikiLinkSlug(stem);
    const slugMatch = slug ? bySlug.get(slug) : undefined;
    if (slugMatch) return slugMatch;
    const canonicalIndex = documents.resolve(`${stem}/index`);
    if (canonicalIndex !== undefined) return canonicalIndex;
    const leaf = stem.slice(stem.lastIndexOf('/') + 1);
    const legacyFolderNote = documents.resolve(`${stem}/${leaf}`);
    if (legacyFolderNote !== undefined) return legacyFolderNote;
    if (!stem.includes('/') && slug) return byBasename.get(slug) ?? null;
    return null;
  };
}

export interface LocalTargetAssessment {
  occurrence: LocalTargetOccurrence;
  targetKind: LocalTargetKind;
  resolvedTarget: string | null;
  status: LocalTargetStatus;
  reason: BrokenLinkReason | null;
  resolutionMethod: LocalTargetResolutionMethod;
  fallbackTarget: string | null;
}

type SharedAssessment = Omit<LocalTargetAssessment, 'occurrence'>;

function methodForHref(href: string): 'source-relative' | 'root-relative' {
  return href.trim().startsWith('/') ? 'root-relative' : 'source-relative';
}

const UNRESOLVABLE: SharedAssessment = {
  targetKind: 'unknown',
  resolvedTarget: null,
  status: 'unresolvable',
  reason: 'unresolvable',
  resolutionMethod: 'none',
  fallbackTarget: null,
};

function assessDocument(
  documentPath: string,
  href: string,
  sourceDocumentPath: string,
  inventory: LocalTargetInventory,
  existingDocument: string | undefined,
): SharedAssessment {
  if (existingDocument !== undefined) {
    return {
      targetKind: 'document',
      resolvedTarget: existingDocument,
      status: 'exact',
      reason: null,
      resolutionMethod: methodForHref(href),
      fallbackTarget: null,
    };
  }
  const existingFolder = inventory.resolveFolder?.(documentPath);
  if (existingFolder !== undefined) {
    return {
      targetKind: 'document',
      resolvedTarget: existingFolder,
      status: 'exact',
      reason: null,
      resolutionMethod: methodForHref(href),
      fallbackTarget: null,
    };
  }
  const fallback = inventory.resolveTolerantDocument?.(documentPath, sourceDocumentPath) ?? null;
  if (fallback) {
    return {
      targetKind: 'document',
      resolvedTarget: documentPath,
      status: 'fallback',
      reason: 'no_such_document',
      resolutionMethod: 'tolerant',
      fallbackTarget: fallback,
    };
  }
  return {
    targetKind: 'document',
    resolvedTarget: documentPath,
    status: 'missing',
    reason: 'no_such_document',
    resolutionMethod: methodForHref(href),
    fallbackTarget: null,
  };
}

function assessFile(
  assetUrl: string,
  href: string,
  sourceDocumentPath: string,
  inventory: LocalTargetInventory,
  literal: boolean,
): SharedAssessment {
  const filePath = resolveAssetBrainPath(assetUrl, sourceDocumentPath, { literal });
  if (filePath === null) {
    return { ...UNRESOLVABLE, targetKind: 'file' };
  }
  const existingFile = inventory.resolveFile(filePath);
  if (existingFile !== undefined) {
    return {
      targetKind: 'file',
      resolvedTarget: existingFile,
      status: 'exact',
      reason: null,
      resolutionMethod: methodForHref(href),
      fallbackTarget: null,
    };
  }
  return {
    targetKind: 'file',
    resolvedTarget: filePath,
    status: 'missing',
    reason: inventory.isExcludedFile?.(filePath) === true ? 'excluded' : 'no_such_asset',
    resolutionMethod: methodForHref(href),
    fallbackTarget: null,
  };
}

function assessWikiFile(
  assetUrl: string,
  sourceDocumentPath: string,
  inventory: LocalTargetInventory,
): SharedAssessment | null {
  const filePath = resolveAssetBrainPath(assetUrl, '', { literal: true });
  if (filePath === null) {
    return { ...UNRESOLVABLE, targetKind: 'file' };
  }
  const existingFile = inventory.resolveFile(filePath) ?? inventory.resolveWikiFile?.(filePath);
  if (existingFile !== undefined) {
    return {
      targetKind: 'file',
      resolvedTarget: existingFile,
      status: 'exact',
      reason: null,
      resolutionMethod: 'root-relative',
      fallbackTarget: null,
    };
  }
  if (!filePath.includes('/')) {
    if (inventory.resolveFileByBasename === null) return null;
    const byBasename = inventory.resolveFileByBasename(filePath, sourceDocumentPath);
    if (byBasename !== undefined) {
      return {
        targetKind: 'file',
        resolvedTarget: byBasename,
        status: 'exact',
        reason: null,
        resolutionMethod: 'basename',
        fallbackTarget: null,
      };
    }
  }
  if (inventory.resolveTolerantDocument?.(assetUrl, sourceDocumentPath) != null) {
    return assessDocument(
      assetUrl,
      assetUrl,
      sourceDocumentPath,
      inventory,
      inventory.resolveDocument(assetUrl),
    );
  }
  return {
    targetKind: 'file',
    resolvedTarget: filePath,
    status: 'missing',
    reason: inventory.isExcludedFile?.(filePath) === true ? 'excluded' : 'no_such_asset',
    resolutionMethod: 'root-relative',
    fallbackTarget: null,
  };
}

export function wikiFilePath(href: string): string | null {
  return resolveAssetBrainPath(href, '', { literal: true });
}

export function wikiAssetName(occurrence: LocalTargetOccurrence): string | null {
  if (!isWikiForm(occurrence.sourceForm)) return null;
  const classified = classifyWikiLinkTarget(occurrence.href, null);
  return classified?.kind === 'asset' ? classified.url : null;
}

export function isWikiForm(sourceForm: OccurrenceSourceForm): boolean {
  switch (sourceForm) {
    case 'wiki-link':
    case 'wiki-embed':
      return true;
    case 'markdown-inline':
    case 'markdown-reference':
    case 'html-img':
      return false;
    default: {
      const unreachable: never = sourceForm;
      return unreachable;
    }
  }
}

function assessHref(
  href: string,
  role: LocalTargetOccurrence['role'],
  sourceForm: OccurrenceSourceForm,
  sourceDocumentPath: string,
  inventory: LocalTargetInventory,
): SharedAssessment | null {
  const classified = isWikiForm(sourceForm)
    ? classifyWikiLinkTarget(href, null)
    : classifyMarkdownHref(href, sourceDocumentPath);
  if (!classified) {
    return UNRESOLVABLE;
  }
  switch (classified.kind) {
    case 'doc': {
      if (role === 'image' && !isWikiForm(sourceForm)) {
        return assessFile(href, href, sourceDocumentPath, inventory, false);
      }
      const existingDocument = inventory.resolveDocument(classified.documentPath);
      if (existingDocument === undefined && !isWikiForm(sourceForm)) {
        const file = assessFile(href, href, sourceDocumentPath, inventory, false);
        if (file.reason === 'excluded') return file;
        if (file.status === 'exact' && !linkNamesDocumentFile(href, sourceDocumentPath))
          return file;
      }
      return assessDocument(
        classified.documentPath,
        href,
        sourceDocumentPath,
        inventory,
        existingDocument,
      );
    }
    case 'asset':
      return isWikiForm(sourceForm)
        ? assessWikiFile(classified.url, sourceDocumentPath, inventory)
        : assessFile(classified.url, href, sourceDocumentPath, inventory, classified.literal);
    case 'external':
    case 'anchor':
      return null;
    default:
      return assertNeverLinkTarget(classified);
  }
}

export function assessLocalTargetOccurrences(
  occurrences: readonly LocalTargetOccurrence[],
  sourceDocumentPath: string,
  inventory: LocalTargetInventory,
): LocalTargetAssessment[] {
  const sharedByHrefAndRole = new Map<string, SharedAssessment | null>();
  const assessments: LocalTargetAssessment[] = [];
  for (const occurrence of occurrences) {
    const cacheKey = `${occurrence.role}\0${occurrence.sourceForm}\0${occurrence.href}`;
    let shared = sharedByHrefAndRole.get(cacheKey);
    if (shared === undefined) {
      shared = assessHref(
        occurrence.href,
        occurrence.role,
        occurrence.sourceForm,
        sourceDocumentPath,
        inventory,
      );
      sharedByHrefAndRole.set(cacheKey, shared);
    }
    if (shared === null) continue;
    assessments.push({ occurrence, ...shared });
  }
  return assessments;
}

export function assessLocalTargets(
  markdown: string,
  sourceDocumentPath: string,
  inventory: LocalTargetInventory,
): LocalTargetAssessment[] {
  return assessLocalTargetOccurrences(
    extractLocalTargetOccurrences(markdown),
    sourceDocumentPath,
    inventory,
  );
}

type ProjectionSubject = Pick<LocalTargetAssessment, 'occurrence' | 'targetKind'>;

function projectedSourceForm(assessment: ProjectionSubject): LocalTargetSourceForm | null {
  const form = assessment.occurrence.sourceForm;
  switch (form) {
    case 'markdown-inline':
    case 'markdown-reference':
    case 'html-img':
      return form;
    case 'wiki-link':
    case 'wiki-embed':
      return assessment.targetKind === 'file' ? form : null;
    default: {
      const unreachable: never = form;
      return unreachable;
    }
  }
}

export function isProjectableToLocalTargetSurfaces(assessment: ProjectionSubject): boolean {
  return projectedSourceForm(assessment) !== null;
}

export function buildLocalTargetEvidence(
  assessment: LocalTargetAssessment,
  reason: BrokenLinkReason,
): LocalTargetDiagnosticEvidence | null {
  const { occurrence } = assessment;
  const sourceForm = projectedSourceForm(assessment);
  if (sourceForm === null) return null;
  return {
    href: occurrence.href,
    targetKind: assessment.targetKind,
    role: occurrence.role,
    sourceForm,
    resolvedTarget: assessment.resolvedTarget,
    reason,
    resolutionMethod: assessment.resolutionMethod,
    fallbackTarget: assessment.fallbackTarget,
    ...(occurrence.reference
      ? {
          definition: {
            line: occurrence.reference.definition.line,
            label: occurrence.reference.definition.label,
          },
        }
      : {}),
  };
}

type ForwardLinkAssetRow = z.input<typeof ForwardLinkAssetSchema>;

function unresolvedAssetReason(reason: BrokenLinkReason | null): UnresolvedAssetReason | null {
  switch (reason) {
    case 'no_such_asset':
    case 'excluded':
    case 'unresolvable':
      return reason;
    case 'no_such_document':
    case null:
      return null;
  }
}

function forwardAssetRow(
  assessment: LocalTargetAssessment,
  idOf: (path: string) => string | undefined,
): ForwardLinkAssetRow | null {
  const target = assessment.resolvedTarget ?? assessment.occurrence.href;
  switch (assessment.status) {
    case 'exact': {
      const path = assessment.resolvedTarget;
      if (path === null) return null;
      const id = idOf(path);
      return id === undefined
        ? { kind: 'untracked', target, path, references: [] }
        : { kind: 'resolved', target, id, path, references: [] };
    }
    case 'missing':
    case 'unresolvable': {
      const reason = unresolvedAssetReason(assessment.reason);
      if (reason === null) return null;
      return assessment.status === 'missing'
        ? { kind: 'missing', target, reason, references: [] }
        : { kind: 'unresolvable', target, reason, references: [] };
    }
    case 'fallback':
      return null;
  }
}

export function toForwardLinkAssets(
  assessments: readonly LocalTargetAssessment[],
  idOf: (path: string) => string | undefined,
): ForwardLinkAssetRow[] {
  const rows = new Map<string, ForwardLinkAssetRow>();
  for (const assessment of assessments) {
    const { occurrence } = assessment;
    const isAsset =
      assessment.targetKind === 'file' ||
      (assessment.targetKind === 'unknown' && occurrence.role === 'image');
    if (!isAsset || projectedSourceForm(assessment) === null) continue;
    const row = forwardAssetRow(assessment, idOf);
    if (row === null) continue;
    const key = `${row.kind}\0${row.target}`;
    const grouped = rows.get(key) ?? row;
    rows.set(key, grouped);
    grouped.references.push({
      role: occurrence.role,
      line: occurrence.line,
      column: occurrence.column,
    });
  }
  return [...rows.values()];
}
