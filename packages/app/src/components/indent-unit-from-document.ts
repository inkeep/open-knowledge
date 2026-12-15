import { indentUnit } from '@codemirror/language';
import type { Extension, Text } from '@codemirror/state';
import { codeLanguageForExtension } from '@inkeep/openknowledge-core/constants/code-languages';
import { FM_FENCE_LINE_RE } from '@inkeep/openknowledge-core/extensions/frontmatter';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';

const MAX_SCANNED_LINES = 10_000;

const LANGUAGES_WITH_YAML_REGIONS: ReadonlySet<string> = new Set(['markdown', 'yaml']);

const EXTENSIONS_WITH_A_SCRIPT_FENCE: ReadonlySet<string> = new Set(['astro']);

const MAKEFILE_BASENAMES: ReadonlySet<string> = new Set(['makefile', 'gnumakefile']);

const MAKEFILE_EXTENSIONS: ReadonlySet<string> = new Set(['makefile', 'mk', 'mak']);

function indentsWithTabs(doc: Text): boolean {
  let tabLines = 0;
  let spaceLines = 0;
  for (const line of doc.iterLines(1, Math.min(doc.lines, MAX_SCANNED_LINES) + 1)) {
    const contentStart = line.search(/[^ \t]/);
    if (contentStart === -1) continue;
    const leading = line.slice(0, contentStart);
    if (leading.includes('\t')) tabLines++;
    else if (leading.length >= 2) spaceLines++;
  }
  return tabLines > spaceLines;
}

function opensWithFrontmatterFence(doc: Text): boolean {
  return FM_FENCE_LINE_RE.test(doc.line(1).text);
}

function isMakefile(fileName: string, extension: string): boolean {
  const basename = (fileName.split('/').pop() ?? fileName).toLowerCase();
  return MAKEFILE_BASENAMES.has(basename) || MAKEFILE_EXTENSIONS.has(extension);
}

const tabUnit: Extension = indentUnit.of('\t');

const tabUnitWhenTabsDominate: Extension = indentUnit.computeN(['doc'], (state) =>
  indentsWithTabs(state.doc) ? ['\t'] : [],
);

const tabUnitWhenTabsDominateWithoutFrontmatter: Extension = indentUnit.computeN(
  ['doc'],
  (state) => (!opensWithFrontmatterFence(state.doc) && indentsWithTabs(state.doc) ? ['\t'] : []),
);

export function indentUnitFromDocument(fileName: string): Extension {
  const extension = extensionOf(fileName);
  if (isMakefile(fileName, extension)) return tabUnit;
  const language = codeLanguageForExtension(extension);
  if (language !== null && LANGUAGES_WITH_YAML_REGIONS.has(language)) return [];
  return EXTENSIONS_WITH_A_SCRIPT_FENCE.has(extension)
    ? tabUnitWhenTabsDominate
    : tabUnitWhenTabsDominateWithoutFrontmatter;
}
