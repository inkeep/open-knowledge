export const SUPPORTED_DOC_EXTENSIONS = ['.mdx', '.md'] as const;

export type DocExtension = (typeof SUPPORTED_DOC_EXTENSIONS)[number];

export const DEFAULT_DOC_EXTENSION: DocExtension = '.md';

export function isDocExtension(extension: string): extension is DocExtension {
  return (SUPPORTED_DOC_EXTENSIONS as readonly string[]).includes(extension);
}

export function wikiLinkStem(path: string): string {
  const lower = path.toLowerCase();
  for (const extension of SUPPORTED_DOC_EXTENSIONS) {
    if (lower.endsWith(extension)) return path.slice(0, -extension.length);
  }
  return path;
}

export function fileNameTitle(fileName: string): string {
  return wikiLinkStem(fileName);
}
