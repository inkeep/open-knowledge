import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import type { JSONContent } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { type SavedReference, savedReferences } from '../sidebar-drop-saved-references.test-helper';
import { sidebarDropSourceText } from '../sidebar-drop-source';
import { getSharedMarkdownManager } from '../utils/md-singleton';
import { effectiveWikiEmbedSrc, type TrackedFileListing } from '../wiki-embed-target';
import { type ExistingPathReference, existingPathInsertContent } from './existing-path-content';

const FROM_DOC = 'notes/today';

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

function reopenedFiles(markdown: string, fromDocName: string): (string | null)[] {
  const blocks = getSharedMarkdownManager().parse(markdown).content ?? [];
  return blocks
    .flatMap((block) => (block.type === 'paragraph' ? (block.content ?? []) : [block]))
    .map((node) => reopenedFile(node, fromDocName));
}

function reopenedFile(node: JSONContent, fromDocName: string): string | null {
  if (node.type === 'jsxComponent') {
    const src = effectiveWikiEmbedSrc(
      node.attrs?.componentName,
      node.attrs?.props ?? {},
      fromDocName,
      BRAIN_WITH_FOLDER_NAMESAKES,
    );
    return typeof src === 'string'
      ? resolveAssetBrainPath(src, fromDocName, { literal: false })
      : null;
  }
  const href = node.marks?.find((mark) => mark.type === 'link')?.attrs?.href;
  return typeof href === 'string'
    ? resolveAssetBrainPath(href, fromDocName, { literal: false })
    : null;
}

describe('a root-level file dropped onto a page inside a folder', () => {
  test.each([
    {
      label: 'a PDF dropped onto notes/plan',
      path: 'report.pdf',
      fromDoc: 'notes/plan',
      source: '[report.pdf](../report.pdf)',
    },
    {
      label: 'a PDF dropped onto notes/deep/page',
      path: 'report.pdf',
      fromDoc: 'notes/deep/page',
      source: '[report.pdf](../../report.pdf)',
    },
    {
      label: 'a JSON file dropped onto notes/plan',
      path: 'config.json',
      fromDoc: 'notes/plan',
      source: '[config.json](../config.json)',
    },
    {
      label: 'a ZIP archive dropped onto notes/plan',
      path: 'archive.zip',
      fromDoc: 'notes/plan',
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
    expect(existingPathInsertContent({ kind: 'file', path: 'report.pdf' }, 'notes/plan')).toEqual({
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
      fromDoc: 'plan',
      source: '![[report.pdf]]',
    },
    {
      label: 'a PDF in the page folder dropped onto notes/plan',
      path: 'notes/report.pdf',
      fromDoc: 'notes/plan',
      source: '![[notes/report.pdf]]',
    },
    {
      label: 'a PDF in another folder dropped onto notes/today',
      path: 'docs/spec.pdf',
      fromDoc: 'notes/today',
      source: '![[docs/spec.pdf]]',
    },
  ])('$label still saves a card that reopens as that file', ({ path, fromDoc, source }) => {
    const saved = sidebarDropSourceText({ kind: 'file', path }, fromDoc);
    expect(reopenedFiles(saved, fromDoc)).toEqual([path]);
    expect(saved).toBe(source);
  });

  test('the rich editor still inserts a file card for a root-level file on a root-level page', () => {
    expect(existingPathInsertContent({ kind: 'file', path: 'report.pdf' }, 'plan')).toEqual(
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
    expect(existingPathInsertContent({ kind: 'file', path }, 'notes/plan')).toEqual(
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
    reference: { kind: 'page', docName: `notes/${name}` },
    saved: { target: `notes/${name}`, text: name },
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
      reference: { kind: 'page', docName: 'C#/notes' },
      saved: { target: 'C#/notes', text: 'notes' },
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
      reference: { kind: 'page', docName: 'Re: Meeting' },
      saved: { target: 'Re: Meeting', text: 'Re: Meeting' },
    },
    {
      label: 'a top-level page named Re: Meeting dropped into a top-level page',
      fromDoc: 'today',
      reference: { kind: 'page', docName: 'Re: Meeting' },
      saved: { target: 'Re: Meeting', text: 'Re: Meeting' },
    },
    {
      label: 'a page named Re: Meeting inside a folder',
      fromDoc: FROM_DOC,
      reference: { kind: 'page', docName: 'notes/Re: Meeting' },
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
      reference: { kind: 'page', docName: 'notes/Plain' },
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
      reference: { kind: 'page', docName: 'notes/a ' },
      saved: { target: 'notes/a ', text: 'a ' },
    },
    {
      label: 'a page starting with a space',
      reference: { kind: 'page', docName: ' a' },
      saved: { target: ' a', text: ' a' },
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
  test('a page links to its doc name as a plain wiki link', () => {
    expect(
      existingPathInsertContent({ kind: 'page', docName: 'notes/Intro' }, 'notes/Home'),
    ).toEqual({ type: 'wikiLink', attrs: { target: 'notes/Intro', alias: null, anchor: null } });
  });

  test('an image embeds the existing path as a root-anchored img', () => {
    expect(
      existingPathInsertContent({ kind: 'file', path: 'assets/photo.png' }, 'notes/Home'),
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
    expect(existingPathInsertContent({ kind: 'file', path: 'photo.png' }, 'notes/Home')).toEqual(
      expect.objectContaining({
        attrs: expect.objectContaining({ props: { src: '/photo.png' } }),
      }),
    );
  });

  test('a video embeds the existing path with controls', () => {
    expect(existingPathInsertContent({ kind: 'file', path: 'media/clip.mp4' }, 'Home')).toEqual({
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
    expect(existingPathInsertContent({ kind: 'file', path: 'media/song.mp3' }, 'Home')).toEqual({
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
    expect(existingPathInsertContent({ kind: 'file', path: 'docs/report.pdf' }, 'Home')).toEqual({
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
    });
  });

  test('a structured-text document embeds as a file attachment', () => {
    expect(existingPathInsertContent({ kind: 'file', path: 'data/config.json' }, 'Home')).toEqual(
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
      existingPathInsertContent({ kind: 'file', path: 'diagrams/flow.mmd' }, 'diagrams/readme'),
    ).toEqual({
      type: 'text',
      text: 'flow.mmd',
      marks: [{ type: 'link', attrs: { href: 'flow.mmd' } }],
    });
  });

  test('a link from a deeper page climbs to the file', () => {
    expect(
      existingPathInsertContent({ kind: 'file', path: 'assets/flow.mmd' }, 'notes/deep/page'),
    ).toEqual({
      type: 'text',
      text: 'flow.mmd',
      marks: [{ type: 'link', attrs: { href: '../../assets/flow.mmd' } }],
    });
  });

  test('a link from a parent page descends into the sub folder', () => {
    expect(
      existingPathInsertContent({ kind: 'file', path: 'notes/sub/flow.mmd' }, 'notes/page'),
    ).toEqual({
      type: 'text',
      text: 'flow.mmd',
      marks: [{ type: 'link', attrs: { href: './sub/flow.mmd' } }],
    });
  });
});
