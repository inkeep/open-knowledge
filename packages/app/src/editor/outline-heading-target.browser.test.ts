import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { extractHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import { cleanup } from '@testing-library/react';
import { Editor, type JSONContent } from '@tiptap/core';
import type { EditorView } from '@tiptap/pm/view';
import { EditorContent } from '@tiptap/react';
import { createElement } from 'react';
import { afterEach, expect, test } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from './extensions/shared';
import { outlineRowHeadings, withSlugOccurrences } from './outline-heading-target';
import { getEditorView } from './utils/get-editor-view';

const manager = new MarkdownManager({ extensions: coreExtensions });
const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, h6';

let editor: Editor | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  cleanup();
  editor?.destroy();
  editor = null;
  host?.remove();
  host = null;
});

function mount(content: JSONContent): EditorView {
  host = document.createElement('div');
  document.body.append(host);
  editor = new Editor({ element: host, extensions: sharedExtensions, content });
  renderWithI18n(createElement(EditorContent, { editor }));
  const view = getEditorView(editor);
  if (!view) throw new Error('the editor view did not mount');
  return view;
}

function renderedHeadings(view: EditorView): HTMLElement[] {
  return Array.from(view.dom.querySelectorAll<HTMLElement>(HEADING_SELECTOR));
}

function rowTargets(view: EditorView, markdown: string): (number | null)[] {
  const headings = renderedHeadings(view);
  return outlineRowHeadings(view, withSlugOccurrences(extractHeadings(markdown))).map((element) =>
    element === undefined ? null : headings.indexOf(element),
  );
}

interface JoinCase {
  name: string;
  lines: string[];
  headings: string[];
  rowTargets: (number | null)[];
}

const CASES: JoinCase[] = [
  {
    name: 'the same heading text three times',
    lines: ['# Notes', '', '## Notes', '', '## Notes'],
    headings: ['Notes', 'Notes', 'Notes'],
    rowTargets: [0, 1, 2],
  },
  {
    name: 'a numbered heading whose slug matches an earlier repeated title',
    lines: ['# Notes', '', '## Notes', '', '## Notes 1'],
    headings: ['Notes', 'Notes', 'Notes 1'],
    rowTargets: [0, 1, 2],
  },
  {
    name: 'a heading inside a quote',
    lines: ['# Real', '', '> ## Quoted', '', '## After'],
    headings: ['Real', 'Quoted', 'After'],
    rowTargets: [0, 2],
  },
  {
    name: 'a quoted heading with the same title as a later one',
    lines: ['# Notes', '', '> ## Notes', '', '## Notes'],
    headings: ['Notes', 'Notes', 'Notes'],
    rowTargets: [0, 2],
  },
  {
    name: 'a quoted heading before a heading with a link',
    lines: ['# Real', '', '> ## Quoted', '', '## See [the docs](https://example.com/docs)'],
    headings: ['Real', 'Quoted', 'See the docs'],
    rowTargets: [0, 2],
  },
  {
    name: 'a heading with a link',
    lines: ['# Real', '', '## See [the docs](https://example.com/docs)', '', '## After'],
    headings: ['Real', 'See the docs', 'After'],
    rowTargets: [0, 1, 2],
  },
  {
    name: 'an indented heading with the same title as a later one',
    lines: ['# Real', '', '  ## Notes', '', '## Notes'],
    headings: ['Real', 'Notes', 'Notes'],
    rowTargets: [0, 2],
  },
  {
    name: 'an underlined heading with the same title as a later one',
    lines: ['Notes', '=====', '', '# Notes'],
    headings: ['Notes', 'Notes'],
    rowTargets: [1],
  },
  {
    name: 'a heading in a list item with the same title as a later one',
    lines: ['# Real', '', '- ## Notes', '', '## Notes'],
    headings: ['Real', 'Notes', 'Notes'],
    rowTargets: [0, 2],
  },
  {
    name: 'hashes with no heading text',
    lines: ['# Real', '', '### ', '', '###   ', '', '## After'],
    headings: ['Real', '', '', 'After'],
    rowTargets: [0, 3],
  },
  {
    name: 'heading text that slugs to nothing',
    lines: ['# Real', '', '## ---', '', '## ***', '', '## After'],
    headings: ['Real', '---', '***', 'After'],
    rowTargets: [0, 3],
  },
  {
    name: 'a hash line inside a math block',
    lines: ['# Real', '', '$$', '# Inside', '$$', '', '## After'],
    headings: ['Real', 'After'],
    rowTargets: [0, null, 1],
  },
  {
    name: 'a hash line inside a nested fence',
    lines: ['# Real', '', '````md', '```', '# Not a heading', '```', '````', '', '## After'],
    headings: ['Real', 'After'],
    rowTargets: [0, 1],
  },
  {
    name: 'an indented heading in a footnote with the same title as a later one',
    lines: ['Text[^1]', '', '[^1]: First line.', '', '    ## Notes', '', '## Notes'],
    headings: ['Notes', 'Notes'],
    rowTargets: [1],
  },
  {
    name: 'a heading in a comment block with the same title as a later one',
    lines: ['%%', '## Hidden', '%%', '', '## Hidden'],
    headings: ['Hidden', 'Hidden'],
    rowTargets: [0, 1],
  },
  {
    name: 'headings inside tabs',
    lines: [
      '<Tabs>',
      '<Tab title="One">',
      '',
      '## Inside one',
      '',
      '</Tab>',
      '<Tab title="Two">',
      '',
      '## Inside two',
      '',
      '</Tab>',
      '</Tabs>',
      '',
      '## After',
    ],
    headings: ['Inside one', 'Inside two', 'After'],
    rowTargets: [0, 1, 2],
  },
  {
    name: 'an indented heading inside a tab with the same title as a later one',
    lines: [
      '<Tabs>',
      '<Tab title="One">',
      '',
      '  ## Notes',
      '',
      '</Tab>',
      '</Tabs>',
      '',
      '## Notes',
    ],
    headings: ['Notes', 'Notes'],
    rowTargets: [1],
  },
];

test.each(CASES)('each outline row finds its own heading with $name', (testCase) => {
  const markdown = testCase.lines.join('\n');
  const view = mount(manager.parse(markdown));

  expect(renderedHeadings(view).map((element) => element.textContent?.trim())).toEqual(
    testCase.headings,
  );
  expect(rowTargets(view, markdown)).toEqual(testCase.rowTargets);
});

interface AtomCase {
  atom: string;
  source: string;
  content: JSONContent;
}

function parsedAtomCase(atom: string, heading: string, definitions: string[] = []): AtomCase {
  const source = [`## ${heading}`, '', '## About', '', ...definitions].join('\n');
  return { atom, source, content: manager.parse(source) };
}

const EMBED_CONTENT: JSONContent = {
  type: 'doc',
  content: [
    {
      type: 'heading',
      attrs: { level: 2 },
      content: [
        { type: 'text', text: 'About ' },
        { type: 'wikiLinkEmbed', attrs: { target: 'Some Page' } },
      ],
    },
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'About' }] },
  ],
};

const ATOM_CASES: AtomCase[] = [
  parsedAtomCase('wikiLink', 'About [[Some Page]]'),
  parsedAtomCase('tag', 'About #roadmap'),
  parsedAtomCase('mathInline', 'About $x^2$'),
  parsedAtomCase('footnoteReference', 'About[^1]', ['[^1]: A note.']),
  parsedAtomCase('image', 'About ![mark](assets/mark.png)'),
  parsedAtomCase('imageReference', 'About ![mark][logo]', ['[logo]: https://example.com/logo.png']),
  parsedAtomCase('userMention', 'About <@usr_7km2xp9qa4ls>'),
  { atom: 'wikiLinkEmbed', source: manager.serialize(EMBED_CONTENT), content: EMBED_CONTENT },
];

test.each(ATOM_CASES)(
  'a heading that holds $atom keeps its own row ahead of a later heading with its plain title',
  ({ atom, source, content }) => {
    const view = mount(content);
    const first = view.state.doc.firstChild;
    const atomTypes: string[] = [];
    first?.descendants((node) => {
      if (node.isAtom && !node.isText) atomTypes.push(node.type.name);
    });

    expect(first?.type.name).toBe('heading');
    expect(atomTypes).toEqual([atom]);
    expect(rowTargets(view, source)).toEqual([0, 1]);
  },
);

test('every inline atom the editor schema defines has a heading case', () => {
  const view = mount(manager.parse('# Schema'));
  const inlineAtoms = Object.values(view.state.schema.nodes)
    .filter((type) => type.isInline && type.isAtom && !type.isText && type.name !== 'hardBreak')
    .map((type) => type.name)
    .sort();

  expect(ATOM_CASES.map(({ atom }) => atom).sort()).toEqual(inlineAtoms);
});
