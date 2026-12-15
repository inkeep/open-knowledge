import { isReservedCatalogPath, isTextDocumentName } from '@inkeep/openknowledge-core';
import { stripDocExtension } from '@inkeep/openknowledge-server/doc-extensions';
import type { DocFileSuffix, DocName } from '@inkeep/openknowledge-server/storage-runtime';

export function isReservedDocName(name: DocName): boolean {
  return isReservedCatalogPath(name);
}

export function splitPath(path: string): { readonly parentPath: string; readonly leaf: string } {
  const slash = path.lastIndexOf('/');
  return slash < 0
    ? { parentPath: '', leaf: path }
    : { parentPath: path.slice(0, slash), leaf: path.slice(slash + 1) };
}

export function folderOf(name: DocName): string {
  return splitPath(name).parentPath;
}

export function toDocName(path: string): DocName {
  const name = path.startsWith('./') ? path.slice(2) : path;
  return stripDocExtension(name);
}

export function suffixOfDocPath(path: string): DocFileSuffix {
  const normalized = path.startsWith('./') ? path.slice(2) : path;
  const suffix = normalized.slice(stripDocExtension(normalized).length).toLowerCase();
  return suffix === '.md' || suffix === '.mdx' ? suffix : '';
}

export function filenameOf(node: { readonly suffix: DocFileSuffix }, path: string): string {
  return `${path}${node.suffix}`;
}

export function storedSuffixFor(
  suffix: DocFileSuffix,
  name: string,
  locallyProjected: boolean,
): DocFileSuffix {
  return locallyProjected && suffix === '' && !isTextDocumentName(name) ? '.md' : suffix;
}

export function docFileSuffix(fileName: string): DocFileSuffix {
  if (fileName.endsWith('.mdx')) return '.mdx';
  return fileName.endsWith('.md') ? '.md' : '';
}

export function splitDocFileName(fileName: string): {
  readonly leaf: string;
  readonly suffix: DocFileSuffix;
} {
  const suffix = docFileSuffix(fileName);
  return { leaf: fileName.slice(0, fileName.length - suffix.length), suffix };
}

export function docSuffixSql(alias: string): string {
  return `CASE WHEN ${alias}.name GLOB '*.mdx' THEN '.mdx' WHEN ${alias}.name GLOB '*.md' THEN '.md' ELSE '' END`;
}

export function docLeafSql(alias: string): string {
  return `substr(${alias}.name, 1, length(${alias}.name) - length(${docSuffixSql(alias)}))`;
}

export function textDocSql(alias: string): string {
  return `NOT (${alias}.name GLOB '*.md' OR ${alias}.name GLOB '*.mdx')`;
}
