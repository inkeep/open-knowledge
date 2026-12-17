import { MarkdownManager } from '@inkeep/openknowledge-core';
import {
  CLOUD_ASSET_WRITE_LINKED_PATH_MAX_LENGTH,
  CLOUD_ASSET_WRITE_LINKED_PATHS_MAX,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { updateYFragment } from '@tiptap/y-tiptap';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { setEditorPath } from '../extensions/doc-context';
import { sharedExtensions } from '../extensions/shared';
import { pageLinkedAssetPaths } from './page-linked-asset-paths';

const markdown = new MarkdownManager({ extensions: sharedExtensions });
const pages: { editor: Editor; doc: Y.Doc }[] = [];

function openPage(documentPath: string, body: string, frontmatter = ''): Editor {
  const doc = new Y.Doc();
  const seed = new Editor({ element: null, extensions: sharedExtensions });
  updateYFragment(
    doc,
    doc.getXmlFragment('default'),
    seed.schema.nodeFromJSON(markdown.parse(body)),
    {
      mapping: new Map(),
      isOMark: new Map(),
    },
  );
  seed.destroy();
  doc.getText('source').insert(0, `${frontmatter}${body}`);
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: [...sharedExtensions, Collaboration.configure({ document: doc })],
  });
  setEditorPath(editor, documentPath);
  pages.push({ editor, doc });
  return editor;
}

afterEach(() => {
  for (const { editor, doc } of pages.splice(0)) {
    editor.destroy();
    doc.destroy();
  }
});

describe('the asset paths a page already links', () => {
  test('every way the body links a file is read at the project path the page resolves it to', () => {
    const editor = openPage(
      'notes/page',
      [
        '![](diagram.png)',
        '',
        'Inline ![](inline.png) text',
        '',
        '<img src="/media/hero.png" />',
        '',
        'See [the report](report.pdf) and [a site](https://example.com/x.png)',
        '',
        '![[assets/wiki.png]]',
        '',
      ].join('\n'),
    );

    expect(pageLinkedAssetPaths(editor).sort()).toEqual([
      'assets/wiki.png',
      'media/hero.png',
      'notes/assets/wiki.png',
      'notes/diagram.png',
      'notes/inline.png',
      'notes/report.pdf',
    ]);
  });

  test('a wiki link or embed is read both where it renders and where a rename of the page beside it would resolve it', () => {
    const editor = openPage('notes/page', '![[figure.png]]\n\nSee [[guide.pdf]] for more\n');

    expect(pageLinkedAssetPaths(editor).sort()).toEqual([
      'figure.png',
      'guide.pdf',
      'notes/figure.png',
      'notes/guide.pdf',
    ]);
  });

  test('a video poster is read beside the video it belongs to', () => {
    const editor = openPage(
      'notes/page',
      '<video src="/media/clip.mp4" poster="/media/thumb.png" controls />\n\n<video src="clip-2.mp4" poster="thumb-2.png" />\n',
    );

    expect(pageLinkedAssetPaths(editor).sort()).toEqual([
      'media/clip.mp4',
      'media/thumb.png',
      'notes/clip-2.mp4',
      'notes/thumb-2.png',
    ]);
  });

  test('the page cover and banner are read from its frontmatter', () => {
    const editor = openPage(
      'notes/page',
      'Body text\n',
      '---\ncover: /covers/top.png\nbanner: "[[art/banner.png]]"\ntitle: Page\n---\n\n',
    );

    expect(pageLinkedAssetPaths(editor).sort()).toEqual(['art/banner.png', 'covers/top.png']);
  });

  test('a file the page links twice is listed once', () => {
    const editor = openPage(
      'notes/page',
      '![](diagram.png)\n\n![](/notes/diagram.png)\n',
      '---\ncover: /notes/diagram.png\n---\n\n',
    );

    expect(pageLinkedAssetPaths(editor)).toEqual(['notes/diagram.png']);
  });

  test('a root page whose cover and body both link a teammate file at the project root lists that one path', () => {
    const editor = openPage(
      'shared',
      'Teammate ![](/diagram.png)\n',
      '---\ncover: /diagram.png\n---\n\n',
    );

    expect(pageLinkedAssetPaths(editor)).toEqual(['diagram.png']);
  });

  test('a path too long for the write call is left out rather than refusing the drop', () => {
    const long = `${'x'.repeat(CLOUD_ASSET_WRITE_LINKED_PATH_MAX_LENGTH)}.png`;
    const editor = openPage('page', `![](/${long})\n\n![](short.png)\n`);

    expect(pageLinkedAssetPaths(editor)).toEqual(['short.png']);
  });

  test('a page linking more files than the write call accepts sends only as many as it accepts', () => {
    const body = Array.from(
      { length: CLOUD_ASSET_WRITE_LINKED_PATHS_MAX + 5 },
      (_, index) => `![](shot-${index}.png)`,
    ).join('\n\n');
    const editor = openPage('page', `${body}\n`);

    const paths = pageLinkedAssetPaths(editor);
    expect(paths).toHaveLength(CLOUD_ASSET_WRITE_LINKED_PATHS_MAX);
    expect(paths[0]).toBe('shot-0.png');
  });
});
