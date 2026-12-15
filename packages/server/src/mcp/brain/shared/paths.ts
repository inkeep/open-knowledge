import { posix } from 'node:path';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { BRAIN_ROOT } from '../../../bash/brain-shell.ts';

export function brainRelative(
  cwd: string | undefined,
  target: string | undefined,
): string | undefined {
  const absolute = posix.resolve(BRAIN_ROOT, cwd ?? '.', target ?? '.');
  if (absolute === BRAIN_ROOT) return '';
  if (!absolute.startsWith(`${BRAIN_ROOT}/`)) return undefined;
  return absolute.slice(BRAIN_ROOT.length + 1);
}

export function quoteForShell(path: string): string {
  return `'${path.replaceAll("'", `'\\''`)}'`;
}

export function heredocWrite(path: string, content: string): string {
  let delimiter = 'OK_WRITE';
  while (content.includes(delimiter))
    delimiter = `${delimiter}_${Math.random().toString(36).slice(2, 8)}`;
  const quoted = quoteForShell(path);
  if (content === '') return `: > ${quoted}`;
  const body = content.endsWith('\n') ? content : `${content}\n`;
  const write = `cat > ${quoted} <<'${delimiter}'\n${body}${delimiter}`;
  return content.endsWith('\n') ? write : `${write}\nprintf '%s' "$(cat ${quoted})" > ${quoted}`;
}

export function brainPath(path: string): string {
  return path.startsWith('/') ? path : posix.join(BRAIN_ROOT, path);
}

export const LISTED_PATHS_LIMIT = 10;

export function listPaths(paths: readonly string[], format = brainPath): string {
  const listed = paths
    .slice(0, LISTED_PATHS_LIMIT)
    .map((path) => escapeNameForDisplay(format(path)))
    .join(', ');
  const more = paths.length - LISTED_PATHS_LIMIT;
  return more > 0 ? `${listed} and ${more} more` : listed;
}
