import { SUPPORTED_DOC_EXTENSIONS } from './constants/doc-extensions.ts';

export type FileRoute = 'page' | 'file';

const DOC_EXTENSIONS: ReadonlySet<string> = new Set(SUPPORTED_DOC_EXTENSIONS);

export function fileRouteOfName(relPath: string): FileRoute {
  const base = relPath.slice(relPath.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 && DOC_EXTENSIONS.has(base.slice(dot).toLowerCase()) ? 'page' : 'file';
}
