import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import type { JSONContent } from '@tiptap/core';
import { afterEach, describe, expect, test } from 'vitest';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { __resetPageListCacheForTests } from '../page-list-cache';
import { type SavedReference, savedReferences } from '../sidebar-drop-saved-references.test-helper';
import { sidebarDropSourceText } from '../sidebar-drop-source';
import { getSharedMarkdownManager } from '../utils/md-singleton';
import { effectiveWikiEmbedSrc, type TrackedFileListing } from '../wiki-embed-target';
import { type ExistingPathReference, existingPathInsertContent } from './existing-path-content';

const FROM_DOC = 'notes/today.md';

interface Drop {
  label: string;
  reference: ExistingPathReference;
  saved: SavedReference;
}

const BRAIN_WITH_FOLDER_NAMESAKES: TrackedFileListing = {
  assetPaths: new Set([
    'report.pdf',
    'notes/report.pdf',
    'config.json',
    'notes/config.json',
    'archive.zip',
    'notes/archive.zip',
    'docs/spec.pdf',
  ]),
};

function reopenedFiles(markdown: string, fromDocumentPath: string): (string | null)[] {
  const blocks = getSharedMarkdownManager().parse(markdown).content ?? [];
  return blocks
    .flatMap((block) => (block.type === 'paragraph' ? (block.content ?? []) : [block]))
    .map((node) => reopenedFile(node, fromDocumentPath));
}

function reopenedFile(node: JSONContent, fromDocumentPath: string): string | null {
  if (node.type === 'jsxComponent') {
    const src = effectiveWikiEmbedSrc(
      node.attrs?.componentName,
      node.attrs?.props ?? {},
      fromDocumentPath,
      BRAIN_WITH_FOLDER_NAMESAKES,
    );
    return typeof src === 'string'
      ? resolveAssetBrainPath(src, fromDocumentPath, { literal: false })
      : null;
  }
  const href = node.marks?.find((mark) => mark.type === 'link')?.attrs?.href;
  return typeof href === 'string'
    ? resolveAssetBrainPath(href, fromDocumentPath, { literal: false })
    : null;
}

describe('a root-level file dropped onto a page inside a folder', () => {
  test.each([
    {
      label: 'a PDF dropped onto notes/plan',
      path: 'report.pdf',
      fromDoc: 'notes/plan.md',
      source: '[report.pdf](../report.pdf)',
    },
    {
      label: 'a PDF dropped onto notes/deep/page',
      path: 'report.pdf',
      fromDoc: 'notes/deep/page.md',
      source: '[report.pdf](../../report.pdf)',
    },
    {
      label: 'a JSON file dropped onto notes/plan',
      path: 'config.json',
      fromDoc: 'notes/plan.md',
      source: '[config.json](../config.json)',
    },
    {
      label: 'a ZIP archive dropped onto notes/plan',
      path: 'archive.zip',
      fromDoc: 'notes/plan.md',
      source: '[archive.zip](../archive.zip)',
    },
  ])(
    '$label saves a link that reopens as that root file, never its namesake in the page folder',
    ({ path, fromDoc, source }) => {
      const saved = sidebarDropSourceText({ kind: 'file', path }, fromDoc);
      expect(reopenedFiles(saved, fromDoc)).toEqual([path]);
      expect(saved).toBe(source);
    },
  );

  test('the rich editor inserts a plain link to the root file instead of a file card', () => {
    expect(
      existingPathInsertContent({ kind: 'file', path: 'report.pdf' }, 'notes/plan.md'),
    ).toEqual({
      type: 'text',
      text: 'report.pdf',
      marks: [{ type: 'link', attrs: { href: '../report.pdf' } }],
    });
  });
});

describe('a file drop that already saves an exact file card', () => {
  test.each([
    {
      label: 'a root-level PDF dropped onto the root-level page plan',
      path: 'report.pdf',
      fromDoc: 'plan.md',
      source: '![[report.pdf]]',
    },
    {
      label: 'a PDF in the page folder dropped onto notes/plan',
      path: 'notes/report.pdf',
      fromDoc: 'notes/plan.md',
      source: '![[notes/report.pdf]]',
    },
    {
      label: 'a PDF in another folder dropped onto notes/today',
      path: 'docs/spec.pdf',
      fromDoc: 'notes/today.md',
      source: '![[docs/spec.pdf]]',
    },
  ])('$label still saves a card that reopens as that file', ({ path, fromDoc, source }) => {
    const saved = sidebarDropSourceText({ kind: 'file', path }, fromDoc);
    expect(reopenedFiles(saved, fromDoc)).toEqual([path]);
    expect(saved).toBe(source);
  });

  test('the rich editor still inserts a file card for a root-level file on a root-level page', () => {
    expect(existingPathInsertContent({ kind: 'file', path: 'report.pdf' }, 'plan.md')).toEqual(
      expect.objectContaining({
        type: 'jsxComponent',
        attrs: expect.objectContaining({
          componentName: 'WikiEmbedFile',
          props: expect.objectContaining({ target: 'report.pdf' }),
        }),
      }),
    );
  });
});

describe('a root-level media file dropped onto a page inside a folder', () => {
  test.each([
    { path: 'photo.png', componentName: 'img', src: '/photo.png' },
    { path: 'clip.mp4', componentName: 'video', src: '/clip.mp4' },
    { path: 'song.mp3', componentName: 'audio', src: '/song.mp3' },
  ])('$path still embeds as a root-anchored $componentName', ({ path, componentName, src }) => {
    expect(existingPathInsertContent({ kind: 'file', path }, 'notes/plan.md')).toEqual(
      expect.objectContaining({
        type: 'jsxComponent',
        attrs: expect.objectContaining({
          componentName,
          props: expect.objectContaining({ src }),
        }),
      }),
    );
  });
});

const WIKI_SYNTAX_NAMES = ['a]]b', 'a|b', 'a#b', 'a[b', 'a]b', '[a', 'a[', 'a [b] c'];

const DROPS: Drop[] = WIKI_SYNTAX_NAMES.flatMap((name): Drop[] => [
  {
    label: `a page named ${name}`,
    reference: { kind: 'page', documentPath: `notes/${name}.md` },
    saved: { target: `notes/${name}.md`, text: name },
  },
  {
    label: `an attachment named ${name}.pdf`,
    reference: { kind: 'file', path: `notes/${name}.pdf` },
    saved: { target: `notes/${name}.pdf`, text: `${name}.pdf` },
  },
  {
    label: `a JSON file named ${name}.json`,
    reference: { kind: 'file', path: `notes/${name}.json` },
    saved: { target: `notes/${name}.json`, text: `${name}.json` },
  },
  {
    label: `an image named ${name}.png`,
    reference: { kind: 'file', path: `notes/${name}.png` },
    saved: { target: `notes/${name}.png`, text: null },
  },
]);

describe('a sidebar drop from a folder whose name holds wiki-link syntax', () => {
  test.each([
    {
      label: 'a page in a folder named C#',
      reference: { kind: 'page', documentPath: 'C#/notes.md' },
      saved: { target: 'C#/notes.md', text: 'notes' },
    },
    {
      label: 'an attachment in folder Q3 [draft]',
      reference: { kind: 'file', path: 'Q3 [draft]/plan.pdf' },
      saved: { target: 'Q3 [draft]/plan.pdf', text: 'plan.pdf' },
    },
    {
      label: 'a JSON file in a folder named a|b',
      reference: { kind: 'file', path: 'a|b/x.json' },
      saved: { target: 'a|b/x.json', text: 'x.json' },
    },
  ] satisfies Drop[])('$label saves one link to that same path', ({ reference, saved }) => {
    expect(savedReferences(sidebarDropSourceText(reference, FROM_DOC), FROM_DOC)).toEqual([saved]);
  });
});

describe('a sidebar drop of a file whose path holds a question mark', () => {
  test.each([
    {
      label: 'an attachment in a folder named Why?',
      reference: { kind: 'file', path: 'Why?/plan.pdf' },
      saved: { target: 'Why?/plan.pdf', text: 'plan.pdf' },
    },
    {
      label: 'a JSON file named a?b.json',
      reference: { kind: 'file', path: 'notes/a?b.json' },
      saved: { target: 'notes/a?b.json', text: 'a?b.json' },
    },
  ] satisfies Drop[])('$label saves one link to that same path', ({ reference, saved }) => {
    expect(savedReferences(sidebarDropSourceText(reference, FROM_DOC), FROM_DOC)).toEqual([saved]);
  });
});

describe('a sidebar drop of a page whose name reads as a link scheme', () => {
  test.each([
    {
      label: 'a top-level page named Re: Meeting',
      fromDoc: FROM_DOC,
      reference: { kind: 'page', documentPath: 'Re: Meeting.md' },
      saved: { target: 'Re: Meeting.md', text: 'Re: Meeting' },
    },
    {
      label: 'a top-level page named Re: Meeting dropped into a top-level page',
      fromDoc: 'today.md',
      reference: { kind: 'page', documentPath: 'Re: Meeting.md' },
      saved: { target: 'Re: Meeting.md', text: 'Re: Meeting' },
    },
    {
      label: 'a page named Re: Meeting inside a folder',
      fromDoc: FROM_DOC,
      reference: { kind: 'page', documentPath: 'notes/Re: Meeting.md' },
      saved: { target: 'notes/Re: Meeting', text: null },
    },
  ] satisfies (Drop & { fromDoc: string })[])(
    '$label saves one reference to that same page',
    ({ fromDoc, reference, saved }) => {
      expect(savedReferences(sidebarDropSourceText(reference, fromDoc), fromDoc)).toEqual([saved]);
    },
  );
});

describe('a sidebar drop of an ordinary name', () => {
  test.each([
    {
      label: 'a page',
      reference: { kind: 'page', documentPath: 'notes/Plain.md' },
      saved: { target: 'notes/Plain', text: null },
    },
    {
      label: 'an attachment',
      reference: { kind: 'file', path: 'notes/plain.pdf' },
      saved: { target: 'notes/plain.pdf', text: null },
    },
    {
      label: 'a JSON file',
      reference: { kind: 'file', path: 'notes/plain.json' },
      saved: { target: 'notes/plain.json', text: null },
    },
    {
      label: 'a Mermaid file',
      reference: { kind: 'file', path: 'notes/plain.mmd' },
      saved: { target: 'notes/plain.mmd', text: 'plain.mmd' },
    },
  ] satisfies Drop[])('$label saves one reference to that same path', ({ reference, saved }) => {
    expect(savedReferences(sidebarDropSourceText(reference, FROM_DOC), FROM_DOC)).toEqual([saved]);
  });
});

describe('a sidebar drop of a name the wiki-link form would trim', () => {
  test.each([
    {
      label: 'a page ending in a space',
      reference: { kind: 'page', documentPath: 'notes/a .md' },
      saved: { target: 'notes/a .md', text: 'a ' },
    },
    {
      label: 'a page starting with a space',
      reference: { kind: 'page', documentPath: ' a.md' },
      saved: { target: ' a.md', text: ' a' },
    },
    {
      label: 'an attachment starting with a space',
      reference: { kind: 'file', path: ' a.pdf' },
      saved: { target: ' a.pdf', text: ' a.pdf' },
    },
    {
      label: 'a JSON file starting with a space',
      reference: { kind: 'file', path: ' a.json' },
      saved: { target: ' a.json', text: ' a.json' },
    },
  ] satisfies Drop[])(
    '$label saves one link, named as dropped, to that same path',
    ({ reference, saved }) => {
      expect(savedReferences(sidebarDropSourceText(reference, FROM_DOC), FROM_DOC)).toEqual([
        saved,
      ]);
    },
  );
});

describe('a sidebar drop of a name that holds wiki-link syntax', () => {
  test.each(DROPS)(
    '$label saves one reference, named as dropped, to that same path',
    ({ reference, saved }) => {
      expect(savedReferences(sidebarDropSourceText(reference, FROM_DOC), FROM_DOC)).toEqual([
        saved,
      ]);
    },
  );
});

describe('existingPathInsertContent', () => {
  afterEach(() => __resetPageListCacheForTests());

  test('a page beside a same-stem sibling links with its extension so the link opens it', () => {
    publishListedDocuments(['notes/plan.md', 'notes/plan.mdx']);
    expect(
      existingPathInsertContent({ kind: 'page', documentPath: 'notes/plan.mdx' }, 'notes/Home.md'),
    ).toEqual({
      type: 'wikiLink',
      attrs: { target: 'notes/plan.mdx', alias: null, anchor: null },
    });
  });

  test('a page links to its path as plain wiki link text without the extension', () => {
    expect(
      existingPathInsertContent({ kind: 'page', documentPath: 'notes/Intro.md' }, 'notes/Home.md'),
    ).toEqual({ type: 'wikiLink', attrs: { target: 'notes/Intro', alias: null, anchor: null } });
  });

  test('an image embeds the existing path as a root-anchored img', () => {
    expect(
      existingPathInsertContent({ kind: 'file', path: 'assets/photo.png' }, 'notes/Home.md'),
    ).toEqual({
      type: 'jsxComponent',
      attrs: {
        componentName: 'img',
        kind: 'element',
        attributes: [],
        sourceRaw: '',
        sourceDirty: true,
        props: { src: '/assets/photo.png' },
      },
    });
  });

  test('a root-level image keeps a single leading slash', () => {
    expect(existingPathInsertContent({ kind: 'file', path: 'photo.png' }, 'notes/Home.md')).toEqual(
      expect.objectContaining({
        attrs: expect.objectContaining({ props: { src: '/photo.png' } }),
      }),
    );
  });

  test('a video embeds the existing path with controls', () => {
    expect(existingPathInsertContent({ kind: 'file', path: 'media/clip.mp4' }, 'Home.md')).toEqual({
      type: 'jsxComponent',
      attrs: {
        componentName: 'video',
        kind: 'element',
        attributes: [],
        sourceRaw: '',
        sourceDirty: true,
        props: { src: '/media/clip.mp4', controls: true },
      },
    });
  });

  test('an audio file embeds the existing path with controls', () => {
    expect(existingPathInsertContent({ kind: 'file', path: 'media/song.mp3' }, 'Home.md')).toEqual({
      type: 'jsxComponent',
      attrs: {
        componentName: 'audio',
        kind: 'element',
        attributes: [],
        sourceRaw: '',
        sourceDirty: true,
        props: { src: '/media/song.mp3', controls: true },
      },
    });
  });

  test('a file attachment embeds the existing path with no size', () => {
    expect(existingPathInsertContent({ kind: 'file', path: 'docs/report.pdf' }, 'Home.md')).toEqual(
      {
        type: 'jsxComponent',
        attrs: {
          componentName: 'WikiEmbedFile',
          kind: 'element',
          attributes: [],
          sourceRaw: '',
          sourceDirty: true,
          props: {
            src: '/docs/report.pdf',
            target: 'docs/report.pdf',
            alias: null,
            anchor: null,
            size: null,
          },
        },
      },
    );
  });

  test('a structured-text document embeds as a file attachment', () => {
    expect(
      existingPathInsertContent({ kind: 'file', path: 'data/config.json' }, 'Home.md'),
    ).toEqual(
      expect.objectContaining({
        attrs: expect.objectContaining({
          componentName: 'WikiEmbedFile',
          props: expect.objectContaining({ src: '/data/config.json', target: 'data/config.json' }),
        }),
      }),
    );
  });

  test('any other file links by its name to the shortest path from the page', () => {
    expect(
      existingPathInsertContent({ kind: 'file', path: 'diagrams/flow.mmd' }, 'diagrams/readme.md'),
    ).toEqual({
      type: 'text',
      text: 'flow.mmd',
      marks: [{ type: 'link', attrs: { href: 'flow.mmd' } }],
    });
  });

  test('a link from a deeper page climbs to the file', () => {
    expect(
      existingPathInsertContent({ kind: 'file', path: 'assets/flow.mmd' }, 'notes/deep/page.md'),
    ).toEqual({
      type: 'text',
      text: 'flow.mmd',
      marks: [{ type: 'link', attrs: { href: '../../assets/flow.mmd' } }],
    });
  });

  test('a link from a parent page descends into the sub folder', () => {
    expect(
      existingPathInsertContent({ kind: 'file', path: 'notes/sub/flow.mmd' }, 'notes/page.md'),
    ).toEqual({
      type: 'text',
      text: 'flow.mmd',
      marks: [{ type: 'link', attrs: { href: './sub/flow.mmd' } }],
    });
  });
});
