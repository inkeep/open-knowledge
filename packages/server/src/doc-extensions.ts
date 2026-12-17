import { extname } from 'node:path';
import {
  SUPPORTED_DOC_EXTENSIONS,
  wikiLinkStem,
} from '@inkeep/openknowledge-core/constants/doc-extensions';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';

export { SUPPORTED_DOC_EXTENSIONS, wikiLinkStem };

export function isSupportedDocFile(path: string): boolean {
  const ext = extname(path).toLowerCase();
  return (SUPPORTED_DOC_EXTENSIONS as readonly string[]).includes(ext);
}

export function linkNamesDocumentFile(href: string, sourceDocumentPath: string): boolean {
  const filePath = resolveAssetBrainPath(href, sourceDocumentPath, { literal: false });
  return filePath !== null && isSupportedDocFile(filePath);
}

export function isSupportedAssetFile(path: string, assetExtensions: ReadonlySet<string>): boolean {
  const ext = extname(path).slice(1).toLowerCase();
  return ext.length > 0 && assetExtensions.has(ext);
}
