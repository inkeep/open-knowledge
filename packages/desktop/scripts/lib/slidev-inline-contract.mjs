import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const PACKED_SECTIONS = ['dependencies', 'optionalDependencies'];

export function assertParserNotShipped(desktopManifest) {
  if (PACKED_SECTIONS.some((section) => desktopManifest[section]?.['@slidev/parser'] !== undefined))
    throw new Error(
      '@slidev/parser must be a desktop devDependency: a shipped dependency packs its @slidev/types closure into app.asar',
    );
}

const BARE_SLIDEV_IMPORT =
  /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|(?<![\w$])(?:__)?require(?:\$\d+)?\s*\(\s*)['"]@slidev\/[^'"\s]*['"]?/;

export function findBareSlidevImports(mainOutDir) {
  return readdirSync(mainOutDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.[cm]?js$/.test(entry.name))
    .map((entry) => relative(mainOutDir, join(entry.parentPath, entry.name)))
    .sort()
    .flatMap((file) => {
      const found = BARE_SLIDEV_IMPORT.exec(readFileSync(join(mainOutDir, file), 'utf8'));
      return found === null ? [] : [{ file, match: found[0] }];
    });
}

export function assertSlidevInlined(desktopDir) {
  assertParserNotShipped(JSON.parse(readFileSync(resolve(desktopDir, 'package.json'), 'utf8')));
  const bare = findBareSlidevImports(resolve(desktopDir, 'out/main'));
  if (bare.length > 0)
    throw new Error(
      `built main chunks import @slidev/ at runtime instead of inlining it: ${bare
        .map(({ file, match }) => `${file} (${match})`)
        .join(', ')}`,
    );
}
