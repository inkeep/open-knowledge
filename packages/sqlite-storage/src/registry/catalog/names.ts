import { isReservedCatalogPath, isTextDocumentName } from '@inkeep/openknowledge-core';
import type { DocFileSuffix } from '@inkeep/openknowledge-server/storage-runtime';

export function isReservedPath(path: string): boolean {
  return isReservedCatalogPath(path);
}

export function splitPath(path: string): { readonly parentPath: string; readonly leaf: string } {
  const slash = path.lastIndexOf('/');
  return slash < 0
    ? { parentPath: '', leaf: path }
    : { parentPath: path.slice(0, slash), leaf: path.slice(slash + 1) };
}

export function folderOf(path: string): string {
  return splitPath(path).parentPath;
}

export function storedDocFileName(fileName: string, locallyProjected: boolean): string {
  return locallyProjected && docFileSuffix(fileName) === '' && !isTextDocumentName(fileName)
    ? `${fileName}.md`
    : fileName;
}

export function docFileSuffix(fileName: string): DocFileSuffix {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.mdx')) return '.mdx';
  return lower.endsWith('.md') ? '.md' : '';
}

export function withoutDocSuffix(path: string): string {
  return path.slice(0, path.length - docFileSuffix(path).length);
}

export function docSuffixSql(alias: string): string {
  return `CASE WHEN lower(${alias}.name) GLOB '*.mdx' THEN '.mdx' WHEN lower(${alias}.name) GLOB '*.md' THEN '.md' ELSE '' END`;
}

export function docLeafSql(alias: string): string {
  return `substr(${alias}.name, 1, length(${alias}.name) - length(${docSuffixSql(alias)}))`;
}

export function textDocSql(alias: string): string {
  return `NOT (lower(${alias}.name) GLOB '*.md' OR lower(${alias}.name) GLOB '*.mdx')`;
}
