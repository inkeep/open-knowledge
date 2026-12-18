import { createRequire } from 'node:module';
import { describe, expect, test } from 'vitest';
import {
  admittedFenceInfo,
  createSlideCompileGate,
  gateSlideSfc,
  SlideCompileRefusal,
  slideModuleProfile,
  TITLE_RENDERER_ID,
  TITLE_RENDERER_SETUP,
} from '../../../slidev-toolchain/runner/compile-gate.mjs';

const toolchain = createRequire(import.meta.resolve('../../../slidev-toolchain/payload.mjs'));
const cli = createRequire(toolchain.resolve('@slidev/cli/package.json'));
const compiler = cli('vue/compiler-sfc');
const mathTags = new Set(['math', 'mi', 'mn', 'mo', 'mrow', 'msup', 'semantics', 'annotation']);
const templateParseOptions = { isCustomElement: (tag) => mathTags.has(tag) };
const ENTRY = '/deck/deck.md';
const SLIDE_ID = `${ENTRY}__slidev_1.md`;

const slide = (body) => `<template><div>${body}</div></template>\n<script setup>\n</script>`;
const title = (body) =>
  `<template><div>${body}</div></template>\n<script setup lang="ts">\n${TITLE_RENDERER_SETUP}\n</script>`;
const gate = (code, profile = 'slide') =>
  gateSlideSfc(code, { compiler, filename: SLIDE_ID, templateParseOptions, profile });

describe('slide template rules', () => {
  test.each([
    ['an interpolation', '{{ 1 + 1 }}'],
    ['a bound attribute', '<span :title="x">a</span>'],
    ['an event listener', '<span @click="x">a</span>'],
    ['a static event handler', '<img src="/a.png" onerror="x">'],
    ['an is attribute', '<div is="vue:Widget">a</div>'],
    ['an unknown component', '<Widget/>'],
    ['an unknown lowercase tag', '<widget>a</widget>'],
    ['a dynamic component', '<component is="Link"/>'],
    ['a slot outlet', '<slot/>'],
    ['an inline frame', '<iframe src="https://example.com"></iframe>'],
    ['a nested template without a slot', '<template>a</template>'],
    ['a slot template with another expression', '<template v-slot:right="props">a</template>'],
    ['a click directive on an element', '<p v-click>a</p>'],
    ['an animated code component', '<ShikiMagicMove steps-lz="a"/>'],
    [
      'a code block wrapper with options',
      `<CodeBlockWrapper v-bind="{a:1}" title="" :ranges='[]'/>`,
    ],
    ['a code block wrapper with a title', `<CodeBlockWrapper title="x" :ranges='[]'/>`],
    ['a code block wrapper with expression ranges', `<CodeBlockWrapper title="" :ranges='[x]'/>`],
    ['a math wrapper with options', `<KaTexBlockWrapper :a="'$'.length" :ranges='[]'/>`],
    ['a diagram with configuration', '<Mermaid securityLevel="loose" code-lz="x"/>'],
    ['a diagram with an unencoded body', '<Mermaid code-lz="a b"/>'],
    ['a slide link to a script address', '<Link to="javascript:alert(1)">a</Link>'],
    ['a slide link title holding markup', '<Link to="2" title="&lt;img src=x&gt;">a</Link>'],
    ['a click component with an expression count', '<v-click at="+1">a</v-click>'],
    ['a click component past the click limit', '<v-clicks depth="257">a</v-clicks>'],
    ['a link split by a tab', '<a href="java&#9;script:void(0)">a</a>'],
    ['a link behind a control character', '<a href="&#1;javascript:void(0)">a</a>'],
    ['a link to a data address', '<a href="data:text/html,a">a</a>'],
    ['an image importing a slide module', '<img src="/@slidev/a__slidev_1.md?q=__slidev_2.md">'],
    ['an image importing an internal module', '<img src="/__slidev/a.png">'],
    ['an image with a query', '<img src="/a.png?import">'],
    ['an image of another type', '<img src="/a.svg">'],
    ['an image source set', '<img srcset="/a.png 1x">'],
    ['a video poster', '<video poster="/a.png"></video>'],
    ['a media source', '<source src="/a.png">'],
    ['a vector image reference', '<svg><image href="/a.png"/></svg>'],
    ['a vector filter image', '<svg><feImage href="/a.png"/></svg>'],
  ])('refuses %s', (_name, body) => {
    expect(gate(slide(body))).not.toEqual([]);
  });

  test.each([
    ['plain markup', '<h1>Title</h1><p><strong>a</strong> <em>b</em></p>'],
    ['inline code kept inert', '<p><code v-pre>{{ 1 + 1 }}</code></p>'],
    ['markup a pre directive keeps inert', '<span v-pre :a="b">{{ a }}</span>'],
    ['a two column slot', '<p>left</p><template v-slot:right="slotProps"><p>right</p></template>'],
    [
      'a code block wrapper',
      `<CodeBlockWrapper title="" :ranges='["1,3-4","all"]'><pre>a</pre></CodeBlockWrapper>`,
    ],
    ['a math wrapper', `<KaTexBlockWrapper :ranges='[]'><p>x</p></KaTexBlockWrapper>`],
    [
      'rendered math',
      '<span class="katex"><math><semantics><mrow><mi>x</mi></mrow></semantics></math></span>',
    ],
    ['a diagram', '<Mermaid code-lz="ZmxvdyBMUg+/="/>'],
    [
      'slide links',
      '<Link to="2">a</Link><Link to="./x" title="Next">b</Link><Link to="#a">c</Link>',
    ],
    [
      'click components',
      '<v-clicks depth="2" every="1"><ul><li>a</li></ul></v-clicks><v-after at="3">b</v-after>',
    ],
    [
      'web and mail links',
      '<a href="https://example.com" target="_blank">a</a><a href="mailto:a@b.c">b</a>',
    ],
    ['a projected image', '<img src="/folder/pixel%20one.png" alt="a">'],
    [
      'a task list',
      '<input class="task-list-item-checkbox" checked="" disabled="" type="checkbox">',
    ],
    ['an alert icon', '<svg viewBox="0 0 16 16"><path d="M0 0h1"/></svg>'],
    ['a comment', '<!-- note -->'],
  ])('admits %s', (_name, body) => {
    expect(gate(slide(body))).toEqual([]);
  });
});

describe('slide component structure', () => {
  test.each([
    ['a script block', `${slide('a')}\n<script>\nexport default {}\n</script>`],
    ['a style block', `${slide('a')}\n<style>\na{}\n</style>`],
    ['a custom block', `${slide('a')}\n<i18n>\n{}\n</i18n>`],
    ['setup code', '<template><div>a</div></template>\n<script setup>\nconst a = 1\n</script>'],
    ['setup attributes', '<template><div>a</div></template>\n<script setup vapor>\n</script>'],
    ['a second root', '<template><div>a</div><p>b</p></template>\n<script setup>\n</script>'],
    [
      'a root with attributes',
      '<template><div class="a">a</div></template>\n<script setup>\n</script>',
    ],
    [
      'a setup line hidden in a comment',
      '<template><div><!--\n<script setup>\n--></div></template>\n<script setup>\n</script>',
    ],
    [
      'a setup line hidden in an attribute',
      '<template><div><p title="\n<script setup>">a</p></div></template>\n<script setup>\n</script>',
    ],
    ['a parse error', '<template><div><p></div></template>\n<script setup>\n</script>'],
  ])('refuses %s', (_name, code) => {
    expect(gate(code)).not.toEqual([]);
  });

  test('admits the title list Slidev generates', () => {
    expect(
      gate(
        title(
          '<template v-if="no === 1"><p>A</p></template><template v-else-if="no === 2"><p>B</p></template>',
        ),
        'title',
      ),
    ).toEqual([]);
  });

  test.each([
    ['a title expression', '<template v-if="no === 1">{{ 2 + 2 }}</template>'],
    ['a title branch with another condition', '<template v-if="no === 1 || x">a</template>'],
    ['a title outside a branch', '<p>a</p>'],
  ])('refuses %s in the title list', (_name, body) => {
    expect(gate(title(body), 'title')).not.toEqual([]);
  });

  test('refuses title setup on a slide and slide setup on the title list', () => {
    expect(gate(title('<p>a</p>'))).not.toEqual([]);
    expect(gate(slide('<template v-if="no === 1">a</template>'), 'title')).not.toEqual([]);
  });
});

describe('code fence grammar', () => {
  test.each(['', 'ts', 'py {none}', 'ts {all}', 'js {1,3-4}', 'mermaid', 'text'])(
    'admits %j',
    (info) => {
      expect(admittedFenceInfo(info)).toBe(true);
    },
  );
  test.each([
    'md magic-move',
    'plantuml',
    'ts {monaco}',
    'ts {monaco-run}',
    'mermaid {theme: "dark"}',
    'mermaid {1}',
    'ts {1} {lines:true}',
    'ts [file.ts]',
    'ts {1}{x:1}',
    'vue',
  ])('refuses %j', (info) => {
    expect(admittedFenceInfo(info)).toBe(false);
  });
});

describe('slide module identity', () => {
  const slides = [{ source: { filepath: ENTRY } }, { source: { filepath: ENTRY } }];
  test.each([
    [SLIDE_ID, 'slide'],
    [`${ENTRY}__slidev_2.md`, 'slide'],
    [TITLE_RENDERER_ID, 'title'],
    [`${ENTRY}__slidev_3.md`, undefined],
    [`${ENTRY}__slidev_0.md`, undefined],
    [`${ENTRY}__slidev_01.md`, undefined],
    ['/@slidev/a__slidev_1.md', undefined],
    [`${SLIDE_ID}?q=__slidev_2.md`, undefined],
    ['/other.md__slidev_1.md', undefined],
    ['/@slidev/titles.md', undefined],
  ])('classifies %s', (id, profile) => {
    expect(slideModuleProfile(id, slides)).toBe(profile);
  });

  const plugin = () => {
    const options = { data: { slides, entry: { filepath: ENTRY, raw: '' } } };
    const { plugin } = createSlideCompileGate(options, () => undefined);
    plugin.configResolved({
      plugins: [
        {
          name: 'vite:vue',
          api: { options: { compiler, template: { compilerOptions: templateParseOptions } } },
        },
      ],
    });
    return plugin;
  };

  test.each([
    '/@slidev/a__slidev_1.md',
    `${SLIDE_ID}?q=__slidev_2.md`,
    `${SLIDE_ID}?vue&type=style&index=0&lang.css`,
    `${ENTRY}__slidev_3.md`,
    ENTRY,
  ])('refuses to compile %s', (id) => {
    expect(() => plugin().transform(slide('a'), id)).toThrow(SlideCompileRefusal);
  });

  test('compiles a canonical slide and leaves other modules alone', () => {
    const gatePlugin = plugin();
    expect(gatePlugin.transform(slide('a'), SLIDE_ID)).toBeNull();
    expect(
      gatePlugin.transform(title('<template v-if="no === 1">a</template>'), TITLE_RENDERER_ID),
    ).toBeNull();
    expect(gatePlugin.transform('export {}', '/@slidev/configs')).toBeNull();
  });
});
