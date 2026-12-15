import { basename, sep } from 'node:path';
import { OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core/constants/openknowledge-dir';

const PATH_SEPARATORS = sep === '\\' ? /[\\/]/ : /\//;

export function normalizeFsPath(p: string): string {
  const segments = p.split(PATH_SEPARATORS).filter(Boolean);
  if (segments.length <= 2) return p;
  return `...${sep}${segments.slice(-2).join(sep)}`;
}

export function classifyFsPath(p: string): string {
  if (p.includes(`${sep}.git${sep}ok${sep}`) || p.includes('shadow-repo')) {
    return 'shadow-repo';
  }
  if (p.includes(`${sep}.git${sep}`)) return 'git';
  if (basename(p).endsWith('.lock') || basename(p) === 'lock') return 'lock';
  if (basename(p) === 'principal.json') return 'principal';
  if (
    p.includes(`${sep}${OPENKNOWLEDGE_DIR}${sep}`) &&
    (basename(p) === 'conflicts.json' || p.includes(`${sep}conflicts${sep}`))
  ) {
    return 'conflict';
  }
  if (p.includes(`${sep}${OPENKNOWLEDGE_DIR}${sep}`)) return 'ok-internal';
  if (p.endsWith('.md') || p.endsWith('.mdx')) return 'content-md';
  return 'other';
}
