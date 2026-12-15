import hljs from 'highlight.js/lib/core';
import gherkin from 'highlight.js/lib/languages/gherkin';
import { common, createLowlight } from 'lowlight';
import { describe, expect, test } from 'vitest';
import {
  CODE_BLOCK_GRAMMAR_LOADERS,
  createCodeBlockGrammars,
  EMBEDDED_GRAMMARS,
  HIGHLIGHT_JS_ALIASES,
} from './code-block-grammars';
import { CODE_BLOCK_LANGUAGES } from './code-block-languages';

const EAGER_GRAMMARS = { ...common, gherkin };
const GRAMMAR_NAMES = Object.keys(EAGER_GRAMMARS).filter((name) => name !== 'plaintext');
const eager = createLowlight(EAGER_GRAMMARS);

function definitionOf(name: string) {
  const grammar = EAGER_GRAMMARS[name as keyof typeof EAGER_GRAMMARS];
  return grammar(hljs);
}

function embeddedIn(name: string): string[] {
  const found = new Set<string>();
  const seen = new Set<object>();
  const walk = (mode: unknown) => {
    if (typeof mode !== 'object' || mode === null || mode instanceof RegExp || seen.has(mode))
      return;
    seen.add(mode);
    if ('subLanguage' in mode) {
      for (const embedded of [mode.subLanguage].flat()) {
        if (typeof embedded === 'string' && Object.hasOwn(EAGER_GRAMMARS, embedded))
          found.add(embedded);
      }
    }
    Object.values(mode).forEach(walk);
  };
  walk(definitionOf(name));
  found.delete(name);
  return [...found].sort();
}

describe('code block grammar loaders', () => {
  test('every picker canonical (except plaintext) has a grammar loader', () => {
    const missing = CODE_BLOCK_LANGUAGES.filter((l) => l.value !== 'plaintext').filter(
      (l) => !Object.hasOwn(CODE_BLOCK_GRAMMAR_LOADERS, l.value),
    );
    expect(missing).toEqual([]);
  });

  test('the loader set matches the published page highlighter: lowlight common plus gherkin', () => {
    expect(Object.keys(CODE_BLOCK_GRAMMAR_LOADERS).sort()).toEqual([...GRAMMAR_NAMES].sort());
  });

  test('each loader resolves to a highlight.js grammar function', async () => {
    for (const [name, load] of Object.entries(CODE_BLOCK_GRAMMAR_LOADERS)) {
      const grammar = await load();
      expect(typeof grammar.default, name).toBe('function');
    }
  });

  test.each(GRAMMAR_NAMES)('%s resolves from each of its highlight.js aliases', (name) => {
    const grammars = createCodeBlockGrammars();
    const aliases = definitionOf(name).aliases ?? [];
    expect(HIGHLIGHT_JS_ALIASES[name] ?? []).toEqual(aliases);
    for (const alias of [name, ...aliases, name.toUpperCase()]) {
      expect(grammars.resolve(alias), alias).toBe(name);
    }
  });

  test('a fence tag gets a grammar exactly when the published page highlights it', () => {
    const grammars = createCodeBlockGrammars();
    const plainText = ['plaintext', ...(definitionOf('plaintext').aliases ?? [])];
    const tags = new Set([
      ...CODE_BLOCK_LANGUAGES.flatMap((l) => [l.value, ...(l.aliases ?? [])]),
      ...GRAMMAR_NAMES.flatMap((name) => [name, ...(definitionOf(name).aliases ?? [])]),
    ]);
    for (const tag of [...tags].flatMap((tag) => [tag, tag.toUpperCase()])) {
      const published = eager.registered(tag) && !plainText.includes(tag.toLowerCase());
      expect(grammars.resolve(tag) !== null, tag).toBe(published);
    }
  });

  test.each(GRAMMAR_NAMES)('loading %s also registers the grammars it embeds', async (name) => {
    const grammars = createCodeBlockGrammars();
    const embedded = embeddedIn(name);
    expect([...(EMBEDDED_GRAMMARS[name] ?? [])].sort()).toEqual(embedded);
    expect(await grammars.load(name)).toBe(true);
    for (const grammar of [name, ...embedded]) {
      expect(grammars.lowlight.registered(grammar), grammar).toBe(true);
    }
  });

  test.each([
    ['tsx', 'const view = <Panel title="a">{count}</Panel>;'],
    ['jsx', 'const view = <Panel title="a">{count}</Panel>;'],
    ['html', '<style>a { color: red }</style><script>const a = 1;</script>'],
    ['md', '# Title\n\n<div class="note">text</div>'],
    ['php-template', '<style>a { color: red }</style><?php echo 1; ?>'],
    ['console', '$ echo "hello" | grep h'],
    ['hpp', 'template <typename T> class Box { T value; };'],
  ])(
    'a %s block highlights the same as with every grammar registered up front',
    async (alias, source) => {
      const grammars = createCodeBlockGrammars();
      expect(await grammars.load(alias)).toBe(true);
      const name = grammars.resolve(alias);
      expect(name).not.toBeNull();
      expect(grammars.lowlight.highlight(name as string, source).children).toEqual(
        eager.highlight(alias, source).children,
      );
    },
  );

  test.each(['constructor', '__proto__', 'toString', 'hasOwnProperty', 'brainfuck'])(
    'a block tagged %s has no grammar and requests nothing',
    (language) => {
      const grammars = createCodeBlockGrammars();
      expect(grammars.resolve(language)).toBeNull();
      expect(grammars.load(language)).toBeNull();
    },
  );

  test('a grammar whose download failed is downloaded again on the next request', async () => {
    let attempts = 0;
    const grammars = createCodeBlockGrammars({
      ...CODE_BLOCK_GRAMMAR_LOADERS,
      wasm: () => {
        attempts += 1;
        return attempts === 1
          ? Promise.reject(new TypeError('Failed to fetch dynamically imported module'))
          : import('highlight.js/lib/languages/wasm');
      },
    });

    expect(await grammars.load('wasm')).toBe(false);
    expect(grammars.lowlight.registered('wasm')).toBe(false);
    expect(await grammars.load('wasm')).toBe(true);
    expect(grammars.lowlight.registered('wasm')).toBe(true);
    await grammars.load('wasm');
    expect(attempts).toBe(2);
  });

  test('a grammar stays unregistered until a grammar it embeds downloads, which is requested again', async () => {
    let typescript: Promise<unknown> = Promise.resolve();
    let attempts = 0;
    const grammars = createCodeBlockGrammars({
      ...CODE_BLOCK_GRAMMAR_LOADERS,
      typescript: () => {
        const download = import('highlight.js/lib/languages/typescript');
        typescript = download;
        return download;
      },
      xml: async () => {
        attempts += 1;
        if (attempts > 1) return import('highlight.js/lib/languages/xml');
        await typescript;
        throw new TypeError('Failed to fetch dynamically imported module');
      },
    });
    const source = 'const view = <Panel title="a">{count}</Panel>;';

    expect(await grammars.load('tsx')).toBe(false);
    expect(grammars.lowlight.registered('typescript')).toBe(false);
    expect(await grammars.load('tsx')).toBe(true);
    expect(attempts).toBe(2);
    expect(grammars.lowlight.highlight('typescript', source).children).toEqual(
      eager.highlight('tsx', source).children,
    );
  });
});
