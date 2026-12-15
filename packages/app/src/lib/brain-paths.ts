import { DEFAULT_DOC_EXTENSION } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { fileRouteOfName } from '@inkeep/openknowledge-core/route-admit';

export interface Brain {
  readonly contentDir: string;
  readonly pathSeparator: '/' | '\\';
}

export function joinBrainPath(contentDir: string, relative: string, sep: '/' | '\\'): string {
  const normalizedRelative = sep === '\\' ? relative.replaceAll('/', '\\') : relative;
  const trimmedDir = contentDir.endsWith(sep) ? contentDir.slice(0, -1) : contentDir;
  return `${trimmedDir}${sep}${normalizedRelative}`;
}

export function docNameToRelativePath(docName: string): string {
  return fileRouteOfName(docName) === 'page' ? docName : `${docName}${DEFAULT_DOC_EXTENSION}`;
}

export function docNameToComposerRelativePath(docName: string, docExt?: string): string {
  if (fileRouteOfName(docName) === 'page') return docName;
  return docExt ? `${docName}${docExt}` : docNameToRelativePath(docName);
}

export function relativeToBrain(brainDir: string, picked: string): string | null {
  const normalize = (p: string): string =>
    p.replace(/\\/g, '/').replace(/\/+$/, '') || (p.startsWith('/') ? '/' : '');
  const root = normalize(brainDir);
  const target = normalize(picked);
  if (root === target) return '.';
  const prefix = root.endsWith('/') ? root : `${root}/`;
  if (!target.startsWith(prefix)) return null;
  return target.slice(prefix.length);
}

export function isContentDirSafe(value: string): boolean {
  if (value === '' || value === '.') return true;
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false;
  const segments = value.replace(/\\/g, '/').split('/');
  let depth = 0;
  for (const seg of segments) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      depth -= 1;
      if (depth < 0) return false;
    } else {
      depth += 1;
    }
  }
  return true;
}
