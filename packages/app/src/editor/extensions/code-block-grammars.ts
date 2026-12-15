import type { LanguageFn } from 'highlight.js';
import { createLowlight } from 'lowlight';
import { createRetryingLoader } from '@/lib/retrying-loader';

type GrammarLoader = () => Promise<{ default: LanguageFn }>;

export const CODE_BLOCK_GRAMMAR_LOADERS: Record<string, GrammarLoader> = {
  arduino: () => import('highlight.js/lib/languages/arduino'),
  bash: () => import('highlight.js/lib/languages/bash'),
  c: () => import('highlight.js/lib/languages/c'),
  cpp: () => import('highlight.js/lib/languages/cpp'),
  csharp: () => import('highlight.js/lib/languages/csharp'),
  css: () => import('highlight.js/lib/languages/css'),
  diff: () => import('highlight.js/lib/languages/diff'),
  gherkin: () => import('highlight.js/lib/languages/gherkin'),
  go: () => import('highlight.js/lib/languages/go'),
  graphql: () => import('highlight.js/lib/languages/graphql'),
  ini: () => import('highlight.js/lib/languages/ini'),
  java: () => import('highlight.js/lib/languages/java'),
  javascript: () => import('highlight.js/lib/languages/javascript'),
  json: () => import('highlight.js/lib/languages/json'),
  kotlin: () => import('highlight.js/lib/languages/kotlin'),
  less: () => import('highlight.js/lib/languages/less'),
  lua: () => import('highlight.js/lib/languages/lua'),
  makefile: () => import('highlight.js/lib/languages/makefile'),
  markdown: () => import('highlight.js/lib/languages/markdown'),
  objectivec: () => import('highlight.js/lib/languages/objectivec'),
  perl: () => import('highlight.js/lib/languages/perl'),
  php: () => import('highlight.js/lib/languages/php'),
  'php-template': () => import('highlight.js/lib/languages/php-template'),
  python: () => import('highlight.js/lib/languages/python'),
  'python-repl': () => import('highlight.js/lib/languages/python-repl'),
  r: () => import('highlight.js/lib/languages/r'),
  ruby: () => import('highlight.js/lib/languages/ruby'),
  rust: () => import('highlight.js/lib/languages/rust'),
  scss: () => import('highlight.js/lib/languages/scss'),
  shell: () => import('highlight.js/lib/languages/shell'),
  sql: () => import('highlight.js/lib/languages/sql'),
  swift: () => import('highlight.js/lib/languages/swift'),
  typescript: () => import('highlight.js/lib/languages/typescript'),
  vbnet: () => import('highlight.js/lib/languages/vbnet'),
  wasm: () => import('highlight.js/lib/languages/wasm'),
  xml: () => import('highlight.js/lib/languages/xml'),
  yaml: () => import('highlight.js/lib/languages/yaml'),
};

export const HIGHLIGHT_JS_ALIASES: Record<string, readonly string[]> = {
  arduino: ['ino'],
  bash: ['sh', 'zsh'],
  c: ['h'],
  cpp: ['cc', 'c++', 'h++', 'hpp', 'hh', 'hxx', 'cxx'],
  csharp: ['cs', 'c#'],
  diff: ['patch'],
  gherkin: ['feature'],
  go: ['golang'],
  graphql: ['gql'],
  ini: ['toml'],
  java: ['jsp'],
  javascript: ['js', 'jsx', 'mjs', 'cjs'],
  json: ['jsonc'],
  kotlin: ['kt', 'kts'],
  lua: ['pluto'],
  makefile: ['mk', 'mak', 'make'],
  markdown: ['md', 'mkdown', 'mkd'],
  objectivec: ['mm', 'objc', 'obj-c', 'obj-c++', 'objective-c++'],
  perl: ['pl', 'pm'],
  python: ['py', 'gyp', 'ipython'],
  'python-repl': ['pycon'],
  ruby: ['rb', 'gemspec', 'podspec', 'thor', 'irb'],
  rust: ['rs'],
  shell: ['console', 'shellsession'],
  typescript: ['ts', 'tsx', 'mts', 'cts'],
  vbnet: ['vb'],
  xml: ['html', 'xhtml', 'rss', 'atom', 'xjb', 'xsd', 'xsl', 'plist', 'wsf', 'svg'],
  yaml: ['yml'],
};

export const EMBEDDED_GRAMMARS: Record<string, readonly string[]> = {
  javascript: ['xml', 'css', 'graphql'],
  markdown: ['xml'],
  'php-template': ['xml', 'php'],
  'python-repl': ['python'],
  shell: ['bash'],
  typescript: ['xml', 'css', 'graphql'],
  xml: ['css', 'javascript'],
  yaml: ['ruby'],
};

const GRAMMAR_BY_ALIAS: ReadonlyMap<string, string> = new Map(
  Object.entries(HIGHLIGHT_JS_ALIASES).flatMap(([name, aliases]) =>
    aliases.map((alias) => [alias, name] as const),
  ),
);

function withEmbeddedGrammars(name: string): ReadonlySet<string> {
  const names = new Set([name]);
  for (const current of names) {
    for (const embedded of EMBEDDED_GRAMMARS[current] ?? []) names.add(embedded);
  }
  return names;
}

export function createCodeBlockGrammars(
  loaders: Record<string, GrammarLoader> = CODE_BLOCK_GRAMMAR_LOADERS,
) {
  const lowlight = createLowlight();
  const downloads = new Map(
    Object.entries(loaders).map(([name, load]) => [name, createRetryingLoader(load)]),
  );
  const reportedFailures = new Set<string>();

  function resolve(language: string): string | null {
    const name = language.toLowerCase();
    if (downloads.has(name)) return name;
    const aliased = GRAMMAR_BY_ALIAS.get(name);
    return aliased !== undefined && downloads.has(aliased) ? aliased : null;
  }

  function load(language: string): Promise<boolean> | null {
    const name = resolve(language);
    if (name === null) return null;
    const members = withEmbeddedGrammars(name);
    const definitions = [...downloads]
      .filter(([grammar]) => members.has(grammar))
      .map(([grammar, download]) => download().then((mod) => [grammar, mod.default] as const));
    return Promise.all(definitions)
      .then((grammars) => {
        for (const [grammar, definition] of grammars) lowlight.register(grammar, definition);
        reportedFailures.delete(name);
        return true;
      })
      .catch((error: unknown) => {
        if (!reportedFailures.has(name)) {
          reportedFailures.add(name);
          console.warn(`[code-block] highlighting for "${name}" did not load`, error);
        }
        return false;
      });
  }

  return { lowlight, resolve, load };
}
