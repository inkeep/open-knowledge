import { isAbsolute, relative, sep } from 'node:path';

export function normalizeDeclaredPath(raw: string): string | null {
  const unprefixed = raw.replace(/^(\.\/)+/, '');
  let end = unprefixed.length;
  while (end > 0 && unprefixed[end - 1] === '/') end--;
  const trimmed = unprefixed.slice(0, end);
  if (trimmed === '' || trimmed.startsWith('/')) return null;
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..'))
    return null;
  return trimmed;
}

export function posixRelative(from: string, to: string): string {
  const rel = relative(from, to);
  return sep === '/' ? rel : rel.split(sep).join('/');
}

export function isStrictlyWithin(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
