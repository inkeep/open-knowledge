import type { DocExtension } from '@inkeep/openknowledge-core/constants/doc-extensions';

export {
  type DocExtension,
  isDocExtension,
} from '@inkeep/openknowledge-core/constants/doc-extensions';

export const SUPPORTED_EXTENSIONS = ['.md', '.mdx'] as const satisfies readonly DocExtension[];

export function detectExtension(path: string): DocExtension | null {
  const lower = path.toLowerCase();
  for (const ext of SUPPORTED_EXTENSIONS) {
    if (lower.endsWith(ext)) return ext;
  }
  return null;
}

export function stripExt(path: string): string {
  const ext = detectExtension(path);
  return ext ? path.slice(0, -ext.length) : path;
}
