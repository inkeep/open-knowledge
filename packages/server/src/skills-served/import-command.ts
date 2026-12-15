import { heredocWrite, quoteForShell } from '../mcp/brain/shared/paths.ts';
import type { MarketplaceSkill } from '../skills-marketplace/acquire.ts';

// UPSTREAM(just-bash@3.6.0+e31292f80a3b): the shell parser refuses a script longer than 1,000,000 characters, and an import runs as one script.
export const IMPORT_SCRIPT_MAX_CHARS = 1_000_000;
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function importCommand(
  dest: string,
  skill: MarketplaceSkill,
  existingPaths: readonly string[],
  companionPaths: ReadonlySet<string> = new Set(),
  existingAssetPaths: ReadonlySet<string> = new Set(),
): string {
  const files = new Set(skill.files.map((file) => `${dest}/${file.path}`));
  const dirs = new Set<string>([dest]);
  for (const file of skill.files) {
    const parts = file.path.split('/');
    for (let depth = 1; depth < parts.length; depth++)
      dirs.add(`${dest}/${parts.slice(0, depth).join('/')}`);
  }
  const existing = new Set(existingPaths.filter((path) => path.startsWith(`${dest}/`)));
  const stale = [...existing].filter((path) => !files.has(path) && !dirs.has(path));
  const replaceDirectories = [...files]
    .filter((path) => existing.has(path))
    .map((path) => {
      const quoted = quoteForShell(path);
      return `if [ -d ${quoted} ]; then rm -rf ${quoted}; fi`;
    });
  const replaceFiles = [...dirs]
    .filter((path) => existing.has(path))
    .map((path) => {
      const quoted = quoteForShell(path);
      return `if [ -f ${quoted} ]; then rm -f ${quoted}; fi`;
    });
  const typeChanges = [...files].filter(
    (path) =>
      existing.has(path) &&
      companionPaths.has(path.slice(dest.length + 1)) !== existingAssetPaths.has(path),
  );
  return [
    'set -e',
    ...(typeChanges.length > 0 ? [`rm -rf ${typeChanges.map(quoteForShell).join(' ')}`] : []),
    ...(stale.length > 0 ? [`rm -rf ${stale.map(quoteForShell).join(' ')}`] : []),
    ...replaceDirectories,
    ...replaceFiles,
    `mkdir -p ${[...dirs].map(quoteForShell).join(' ')}`,
    ...skill.files
      .filter((file) => !companionPaths.has(file.path))
      .map((file) => heredocWrite(`${dest}/${file.path}`, STRICT_UTF8.decode(file.bytes))),
  ].join('\n');
}
