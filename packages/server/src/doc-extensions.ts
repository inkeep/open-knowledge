import { extname } from 'node:path';
import {
  hasEditableTextExtension,
  isTextDocumentBareName,
} from '@inkeep/openknowledge-core/constants/code-languages';
import {
  DEFAULT_DOC_EXTENSION,
  type DocExtension,
  SUPPORTED_DOC_EXTENSIONS,
} from '@inkeep/openknowledge-core/constants/doc-extensions';
import { isExcalidrawDocFile, isMermaidDocFile } from '@inkeep/openknowledge-core/constants/upload';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import type { CatalogSnapshotEntry, DocFileSuffix, DocRegistry } from './storage/providers.ts';

export { SUPPORTED_DOC_EXTENSIONS };

const DEFAULT_EXTENSION: DocExtension = DEFAULT_DOC_EXTENSION;

export function isSupportedDocFile(path: string): boolean {
  const ext = extname(path).toLowerCase();
  return (SUPPORTED_DOC_EXTENSIONS as readonly string[]).includes(ext);
}

export function linkNamesDocumentFile(href: string, sourceDocName: string): boolean {
  const filePath = resolveAssetBrainPath(href, sourceDocName, { literal: false });
  return filePath !== null && isSupportedDocFile(filePath);
}

export function isSupportedAssetFile(path: string, assetExtensions: ReadonlySet<string>): boolean {
  const ext = extname(path).slice(1).toLowerCase();
  return ext.length > 0 && assetExtensions.has(ext);
}

export function stripDocExtension(path: string): string {
  const lower = path.toLowerCase();
  for (const ext of SUPPORTED_DOC_EXTENSIONS) {
    if (lower.endsWith(ext)) return path.slice(0, -ext.length);
  }
  return path;
}

function canonicalize(ext: string): DocExtension | null {
  const lower = ext.toLowerCase();
  if (lower === '.mdx') return '.mdx';
  if (lower === '.md') return '.md';
  return null;
}

export function splitDocFilename(filename: string): {
  readonly name: string;
  readonly suffix: DocFileSuffix;
} {
  const name = stripDocExtension(filename);
  const suffix = canonicalize(filename.slice(name.length));
  return suffix === null || name === '' || name.endsWith('/')
    ? { name: filename, suffix: '' }
    : { name, suffix };
}

function rank(ext: DocExtension): number {
  return SUPPORTED_DOC_EXTENSIONS.indexOf(ext);
}

function buildDocExtensions() {
  const docExtensionByName = new Map<string, string>();
  const shadowedExtByName = new Map<string, string>();
  let catalogOwner: object | null = null;
  let catalogSuffixes: ReadonlyMap<string, DocFileSuffix> = new Map();

  function catalogExtension(docName: string): DocFileSuffix | undefined {
    return catalogSuffixes.get(docName);
  }

  function recordedExtension(docName: string): string | undefined {
    return catalogExtension(docName) ?? docExtensionByName.get(docName);
  }

  function registerDocExtension(
    docName: string,
    observedExt: string,
  ): { effective: string; changed: boolean; shadowed: string | null } {
    const canonical = canonicalize(observedExt);
    if (!canonical) {
      throw new Error(`registerDocExtension: unsupported extension "${observedExt}"`);
    }
    const existing = docExtensionByName.get(docName);
    if (!existing) {
      docExtensionByName.set(docName, observedExt);
      shadowedExtByName.delete(docName);
      return { effective: observedExt, changed: true, shadowed: null };
    }
    const existingCanonical = canonicalize(existing);
    if (!existingCanonical) {
      docExtensionByName.set(docName, observedExt);
      shadowedExtByName.set(docName, existing);
      return { effective: observedExt, changed: true, shadowed: existing };
    }
    if (existingCanonical === canonical) {
      return { effective: existing, changed: false, shadowed: null };
    }
    if (rank(canonical) < rank(existingCanonical)) {
      docExtensionByName.set(docName, observedExt);
      shadowedExtByName.set(docName, existing);
      return { effective: observedExt, changed: true, shadowed: existing };
    }
    shadowedExtByName.set(docName, observedExt);
    return { effective: existing, changed: false, shadowed: observedExt };
  }

  function getDocExtension(docName: string): string {
    return recordedExtension(docName) ?? DEFAULT_EXTENSION;
  }

  function isRegisteredMarkdownDocName(docName: string): boolean {
    const recorded = recordedExtension(docName);
    return recorded === '.md' || recorded === '.mdx';
  }

  function trackCatalogTextDocumentNames(registry: {
    catalogSnapshot?(): readonly Pick<CatalogSnapshotEntry, 'name' | 'suffix'>[];
    onChange?: DocRegistry['onChange'];
  }): () => void {
    if (catalogOwner !== null && catalogOwner !== registry)
      throw new Error('Document extension catalogs are project-scoped');
    catalogOwner = registry;
    const refresh = (): void => {
      const snapshot = registry.catalogSnapshot?.();
      if (snapshot === undefined) return;
      const suffixes = new Map<string, DocFileSuffix>();
      for (const entry of snapshot) suffixes.set(entry.name, entry.suffix);
      catalogSuffixes = suffixes;
    };
    refresh();
    const unsubscribe = registry.onChange?.(refresh);
    return () => {
      unsubscribe?.();
      if (catalogOwner !== registry) return;
      catalogOwner = null;
      catalogSuffixes = new Map();
    };
  }

  function isCatalogTextBareName(docName: string): boolean {
    return catalogExtension(docName) === '';
  }

  function namesEditableTextDocument(docName: string): boolean {
    if (isTextDocumentBareName(docName)) return isCatalogTextBareName(docName);
    return hasEditableTextExtension(docName) && !isRegisteredMarkdownDocName(docName);
  }

  function canonicalDocName(docName: string): string {
    let candidate = docName;
    while (isSupportedDocFile(candidate)) {
      if (recordedExtension(candidate) !== undefined || addressesShadowedSibling(candidate))
        return candidate;
      const stripped = stripDocExtension(candidate);
      if (stripped === candidate) return candidate;
      candidate = stripped;
    }
    return candidate;
  }

  function addressesShadowedSibling(docName: string): boolean {
    const stem = stripDocExtension(docName);
    if (stem === docName) return false;
    const requestedExtension = docName.slice(stem.length).toLowerCase();
    const catalogWinner = catalogExtension(stem);
    if (
      catalogWinner !== undefined &&
      (catalogWinner === '' || requestedExtension === catalogWinner.toLowerCase())
    )
      return false;
    const shadowed = shadowedExtByName.get(stem);
    if (shadowed === undefined) return false;
    return requestedExtension === shadowed.toLowerCase();
  }

  function docNameToRelativePath(docName: string): string {
    const registeredExtension = recordedExtension(docName);
    if (registeredExtension !== undefined) return `${docName}${registeredExtension}`;
    return isSupportedDocFile(docName) ||
      isMermaidDocFile(docName) ||
      isExcalidrawDocFile(docName) ||
      namesEditableTextDocument(docName)
      ? docName
      : `${docName}${getDocExtension(docName)}`;
  }

  function extensionlessDocTreePath(fullPath: string, docName: string): string | null {
    const ext = getDocExtension(docName);
    if (ext.length > 0 && fullPath.endsWith(ext)) {
      const stripped = fullPath.slice(0, -ext.length);
      if (stripped.length > 0 && stripped !== fullPath) return stripped;
    }
    return null;
  }

  function forgetDocExtension(docName: string): void {
    shadowedExtByName.delete(docName);
    docExtensionByName.delete(docName);
  }

  function registerStoredDocExtension(docName: string, storedPath: string | undefined): void {
    forgetDocExtension(docName);
    const suffix = storedPath?.slice(docName.length);
    if (suffix) registerDocExtension(docName, suffix);
  }

  function clearRegisteredExtensions(): void {
    shadowedExtByName.clear();
    docExtensionByName.clear();
  }

  const docExtensions = Object.freeze({
    registerDocExtension,
    getDocExtension,
    isRegisteredMarkdownDocName,
    trackCatalogTextDocumentNames,
    namesEditableTextDocument,
    canonicalDocName,
    docNameToRelativePath,
    extensionlessDocTreePath,
    forgetDocExtension,
    registerStoredDocExtension,
  });
  return { docExtensions, clearRegisteredExtensions };
}

export function createDocExtensions() {
  return buildDocExtensions().docExtensions;
}

export type DocExtensions = ReturnType<typeof createDocExtensions>;

export function createClearableDocExtensions(): {
  readonly docExtensions: DocExtensions;
  readonly clearRegisteredExtensions: () => void;
} {
  return buildDocExtensions();
}
