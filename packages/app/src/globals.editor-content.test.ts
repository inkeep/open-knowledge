import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { compile } from 'tailwindcss';
import { describe, expect, test } from 'vitest';
import {
  blankComments,
  type CssBlock,
  collectBlocks,
  readGlobalsCssRaw,
  splitSelectorList,
} from './globals-css.test-helper';

const EDITOR_CONTENT_IMPORT = '@inkeep/openknowledge-core/editor-content.css';
const EDITOR_CONTENT_CSS = readFileSync(
  createRequire(import.meta.url).resolve(EDITOR_CONTENT_IMPORT),
  'utf-8',
);
const GLOBALS_CSS = readGlobalsCssRaw();
const SRC_DIR = import.meta.dirname;

const ALLOWED_OVERRIDES: ReadonlyMap<string, string> = new Map([
  [
    '@media (width < 40rem) and (pointer: coarse) | .tiptap-editor .ProseMirror > .tableWrapper { --table-width }',
    'on a touch phone a table breaks out to the width of the viewport',
  ],
  [
    '@media (width < 40rem) and (pointer: coarse) | .tiptap-editor .ProseMirror > .tableWrapper > table > tbody > tr > :is(th, td) > * { max-width }',
    'on a touch phone a table cell stays narrower than the screen',
  ],
  [
    '@media (width < 40rem) and (pointer: coarse) | .tiptap-editor .ProseMirror > .tableWrapper > table > tbody > tr > :is(th, td) > * { overflow-wrap }',
    'on a touch phone a table scrolls sideways before it breaks a word',
  ],
  [
    '@media print | .tiptap-editor .ProseMirror > .tableWrapper { width }',
    'a printed table takes the width of the page',
  ],
  [
    '@container editor-document (width < 40rem) | .tiptap-editor .ProseMirror > .tableWrapper { --table-width }',
    'in a narrow editor pane a table leaves room for its controls',
  ],
  [
    '@supports (content: "" / "") and (mask-size: 100%) | @media screen and (forced-colors: none) | .ProseMirror [data-resolution-state="external"]::after { content }',
    'the app draws the external link arrow as an icon, which the shared stylesheet cannot hold',
  ],
  [
    '@supports (content: "" / "") and (mask-size: 100%) | @media screen and (forced-colors: none) | .ProseMirror [data-resolution-state="external"]::after { font-size }',
    'the external link icon scales with the link text, not with the smaller text arrow',
  ],
]);

const SIDES = ['top', 'right', 'bottom', 'left'];
const SIDE_PARTS = (prefix: string, suffix = '') =>
  SIDES.map((side) => `${prefix}-${side}${suffix}`);
const EDGE_SIDES: Readonly<Record<string, readonly string[]>> = {
  'inline-start': ['left', 'right'],
  'inline-end': ['left', 'right'],
  'block-start': ['top'],
  'block-end': ['bottom'],
};
const BORDER_PARTS = ['width', 'style', 'color'];

const LONGHANDS: Readonly<Record<string, readonly string[]>> = {
  margin: SIDE_PARTS('margin'),
  'margin-block': ['margin-top', 'margin-bottom'],
  'margin-inline': ['margin-left', 'margin-right'],
  padding: SIDE_PARTS('padding'),
  'padding-block': ['padding-top', 'padding-bottom'],
  'padding-inline': ['padding-left', 'padding-right'],
  inset: SIDES,
  'inset-block': ['top', 'bottom'],
  'inset-inline': ['left', 'right'],
  border: ['border-width', 'border-style', 'border-color'],
  'border-width': SIDE_PARTS('border', '-width'),
  'border-style': SIDE_PARTS('border', '-style'),
  'border-color': SIDE_PARTS('border', '-color'),
  ...Object.fromEntries(
    SIDES.map((side) => [
      `border-${side}`,
      [`border-${side}-width`, `border-${side}-style`, `border-${side}-color`],
    ]),
  ),
  'border-radius': [
    'border-top-left-radius',
    'border-top-right-radius',
    'border-bottom-right-radius',
    'border-bottom-left-radius',
  ],
  background: [
    'background-color',
    'background-image',
    'background-position',
    'background-size',
    'background-repeat',
    'background-attachment',
    'background-origin',
    'background-clip',
  ],
  overflow: ['overflow-x', 'overflow-y'],
  gap: ['row-gap', 'column-gap'],
  'text-decoration': [
    'text-decoration-line',
    'text-decoration-style',
    'text-decoration-color',
    'text-decoration-thickness',
  ],
  'list-style': ['list-style-type', 'list-style-position', 'list-style-image'],
  font: [
    'font-style',
    'font-variant',
    'font-weight',
    'font-stretch',
    'font-size',
    'line-height',
    'font-family',
  ],
  outline: ['outline-width', 'outline-style', 'outline-color'],
  'place-content': ['align-content', 'justify-content'],
  'place-items': ['align-items', 'justify-items'],
  flex: ['grow', 'shrink', 'basis'].map((part) => `flex-${part}`),
  ...Object.fromEntries(
    Object.entries(EDGE_SIDES).flatMap(([edge, sides]) => [
      [`margin-${edge}`, sides.map((side) => `margin-${side}`)],
      [`padding-${edge}`, sides.map((side) => `padding-${side}`)],
      [`inset-${edge}`, sides],
    ]),
  ),
  'inline-size': ['width'],
  'min-inline-size': ['min-width'],
  'max-inline-size': ['max-width'],
  'block-size': ['height'],
  'min-block-size': ['min-height'],
  'max-block-size': ['max-height'],
  'border-inline': ['border-inline-start', 'border-inline-end'],
  'border-block': ['border-block-start', 'border-block-end'],
  ...Object.fromEntries(
    Object.entries(EDGE_SIDES).flatMap(([edge, sides]) => [
      [`border-${edge}`, BORDER_PARTS.map((part) => `border-${edge}-${part}`)],
      ...BORDER_PARTS.map((part) => [
        `border-${edge}-${part}`,
        sides.map((side) => `border-${side}-${part}`),
      ]),
    ]),
  ),
};

function longhandsOf(property: string): string[] {
  const parts = LONGHANDS[property];
  return parts === undefined ? [property] : parts.flatMap(longhandsOf);
}

function declarationNames(block: CssBlock): string[] {
  return block.declarations
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '' && !statement.startsWith('@'))
    .map((statement) => statement.slice(0, statement.indexOf(':')).trim());
}

const DARK_VARIANT = ':is(.dark *)';

function canonicalSelector(selector: string): string {
  const attributes: string[] = [];
  const withoutAttributes = selector.replace(/\[([^\]]*)\]/g, (_match, inner: string) => {
    const parts = /^\s*([\w-]+)\s*(?:([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))\s*)?$/.exec(
      inner,
    );
    const value = parts?.[3] ?? parts?.[4] ?? parts?.[5];
    attributes.push(
      parts === null
        ? `[${inner.trim()}]`
        : `[${parts[1]}${parts[2] ? `${parts[2]}"${value}"` : ''}]`,
    );
    return `@@${attributes.length - 1}@@`;
  });
  return withoutAttributes
    .replace(/\s*([>+~])\s*/g, ' $1 ')
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim()
    .replace(/@@(\d+)@@/g, (_match, index: string) => attributes[Number(index)] ?? '');
}

function selectorAndModes(selector: string): { selector: string; modes: string[] } {
  const canonical = canonicalSelector(selector);
  const dark = canonical.startsWith('.dark ') || canonical.includes(DARK_VARIANT);
  const base = canonical.replace(/^\.dark /, '').replaceAll(DARK_VARIANT, '');
  return { selector: base, modes: dark ? ['dark'] : [] };
}

function nestedSelectors(parents: readonly string[] | null, prelude: string): string[] {
  const own = splitSelectorList(prelude);
  if (parents === null) return own;
  return parents.flatMap((parent) =>
    own.map((child) =>
      child.includes('&') ? child.replaceAll('&', parent) : `${parent} ${child}`,
    ),
  );
}

function selectorLonghands(css: string): string[] {
  return collectBlocks(css)
    .filter(
      (block) =>
        !block.prelude.startsWith('@') ||
        block.ancestors.some((ancestor) => !ancestor.startsWith('@')),
    )
    .flatMap((block) => {
      let selectors: string[] | null = null;
      const context: string[] = [];
      for (const prelude of [...block.ancestors, block.prelude]) {
        if (prelude.startsWith('@')) context.push(prelude.replace(/\s+/g, ' '));
        else selectors = nestedSelectors(selectors, prelude);
      }
      return (selectors ?? []).flatMap((raw) => {
        const { selector, modes } = selectorAndModes(raw);
        const where = [...context, ...modes];
        const prefix = where.length === 0 ? '' : `${where.join(' | ')} | `;
        return declarationNames(block).flatMap((name) =>
          longhandsOf(name).map((longhand) => `${prefix}${selector} { ${longhand} }`),
        );
      });
    });
}

function packageDir(name: string, from: string): string {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dirname(dir) === dir) throw new Error(`no package ${name} above ${from}`);
  }
}

function stylesheetPath(id: string, base: string): string {
  if (id.startsWith('.')) return resolve(base, id);
  const segments = id.split('/');
  const name = id.startsWith('@') ? segments.slice(0, 2).join('/') : (segments[0] ?? id);
  const subpath = id.slice(name.length).replace(/^\//, '');
  const dir = packageDir(name, base);
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8')) as {
    exports?: Record<string, string | { style?: string; default?: string }>;
    style?: string;
  };
  const entry = manifest.exports?.[subpath === '' ? '.' : `./${subpath}`];
  const target =
    typeof entry === 'string'
      ? entry
      : (entry?.style ?? entry?.default ?? (subpath || manifest.style || 'index.css'));
  return join(dir, target);
}

async function compiledAppRules(globalsCss: string): Promise<string> {
  const compiler = await compile(globalsCss.replace(`@import "${EDITOR_CONTENT_IMPORT}";`, ''), {
    base: SRC_DIR,
    loadStylesheet: async (id, base) => {
      const path = stylesheetPath(id, base);
      return { path, base: dirname(path), content: await readFile(path, 'utf-8') };
    },
    loadModule: async (id, base) => {
      const path = createRequire(join(base, 'index.js')).resolve(id);
      const loaded = (await import(path)) as { default?: unknown };
      return { path, base: dirname(path), module: loaded.default ?? loaded };
    },
  });
  return compiler.build([]);
}

function withoutContext(pair: string): string {
  const cut = pair.lastIndexOf(' | ');
  return cut === -1 ? pair : pair.slice(cut + ' | '.length);
}

async function overridesOf(globalsCss: string, sharedCss: string): Promise<string[]> {
  const shared = new Set(selectorLonghands(sharedCss));
  const app = selectorLonghands(await compiledAppRules(globalsCss));
  return [...new Set(app.filter((pair) => shared.has(withoutContext(pair))))].sort();
}

function tokensRead(css: string): string[] {
  const declared = new Set(collectBlocks(css).flatMap(declarationNames));
  const read = [...blankComments(css).matchAll(/var\(\s*(--[\w-]+)/g)].map((match) => match[1]);
  return [...new Set(read)].filter(
    (name): name is string => name !== undefined && !declared.has(name),
  );
}

describe('the shared editor content stylesheet', () => {
  test('stays plain CSS: no comments, no Tailwind syntax, no @import and no url()', () => {
    expect(EDITOR_CONTENT_CSS).not.toContain('/*');
    expect(EDITOR_CONTENT_CSS).not.toMatch(
      /@(?:apply|theme|custom-variant|variant|tailwind|import|source|utility|plugin|layer|reference|config)\b/,
    );
    expect(EDITOR_CONTENT_CSS).not.toContain('url(');
  });

  test('is imported by globals.css before its first rule, where the bundler inlines it', () => {
    const source = blankComments(GLOBALS_CSS);
    const importAt = source.indexOf(`@import "${EDITOR_CONTENT_IMPORT}";`);
    const firstRule = source.search(/^[^@\s][^{;]*\{/m);
    expect(importAt).toBeGreaterThan(-1);
    expect(firstRule).toBeGreaterThan(importAt);
  });

  test('reads only tokens that globals.css declares in :root or a @theme block, so light mode has a value', () => {
    const reads = tokensRead(EDITOR_CONTENT_CSS);
    const declared = new Set(
      collectBlocks(GLOBALS_CSS)
        .filter(
          (block) =>
            block.ancestors.length === 0 &&
            (block.prelude === ':root' || block.prelude.startsWith('@theme')),
        )
        .flatMap(declarationNames),
    );
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.filter((name) => !declared.has(name))).toEqual([]);
  });

  test('sets no longhand that the compiled globals.css rules set again for the same selector, apart from the named overrides', async () => {
    const overrides = await overridesOf(GLOBALS_CSS, EDITOR_CONTENT_CSS);
    expect(overrides).toEqual([...ALLOWED_OVERRIDES.keys()].sort());
  });
});
