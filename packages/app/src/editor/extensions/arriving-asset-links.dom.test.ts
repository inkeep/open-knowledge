import { MarkdownManager } from '@inkeep/openknowledge-core';
import { act, cleanup, renderHook } from '@testing-library/react';
import { Editor, type JSONContent } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { updateYFragment } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  noteArrivedAssetLinks,
  resetArrivingAssetLinks,
  useArrivingAssetLink,
} from '@/lib/arriving-asset-links';
import { useAssetUploadViewForPath } from '../components/asset-upload-view';
import { useImageTargetExistence } from '../components/image-target-existence';
import { setEditorDocName } from './doc-context';
import { sharedExtensions } from './shared';

const markdown = new MarkdownManager({ extensions: sharedExtensions });
const editors: Editor[] = [];

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function writeAsPeer(doc: Y.Doc, schema: Editor['schema'], source: string | JSONContent): void {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  updateYFragment(
    peer,
    peer.getXmlFragment('default'),
    schema.nodeFromJSON(typeof source === 'string' ? markdown.parse(source) : source),
    {
      mapping: new Map(),
      isOMark: new Map(),
    },
  );
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)), 'peer');
}

async function openPage(docName: string, source: string, watched: readonly string[]) {
  const doc = new Y.Doc();
  const seed = new Editor({ extensions: sharedExtensions });
  updateYFragment(
    doc,
    doc.getXmlFragment('default'),
    seed.schema.nodeFromJSON(markdown.parse(source)),
    {
      mapping: new Map(),
      isOMark: new Map(),
    },
  );
  seed.destroy();
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: [...sharedExtensions, Collaboration.configure({ document: doc })],
  });
  setEditorDocName(editor, docName);
  editors.push(editor);
  await tick();
  const views = watched.map(
    (path) => [path, renderHook(() => useArrivingAssetLink(path))] as const,
  );
  return {
    editor,
    peerWrites: async (next: string | JSONContent) => {
      act(() => writeAsPeer(doc, editor.schema, next));
      await tick();
    },
    arriving: () =>
      views
        .filter(([, view]) => view.result.current)
        .map(([path]) => path)
        .sort(),
  };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
});

afterEach(() => {
  cleanup();
  for (const editor of editors.splice(0)) editor.destroy();
  resetArrivingAssetLinks();
  window.history.replaceState(null, '', '/');
});

describe('asset links arriving in a page change', () => {
  test('a link a collaborator adds is noted at its project path; links the page opened with are not', async () => {
    const page = await openPage('notes/page', '![](old.png)\n\nIntro\n', [
      'notes/old.png',
      'old.png',
      'notes/inline.png',
      'inline.png',
      'notes/shot.png',
      'shot.png',
      'assets/clip.mp4',
      'assets/wiki.png',
    ]);
    expect(page.editor.getHTML()).toContain('old.png');
    expect(page.arriving()).toEqual([]);

    await page.peerWrites(
      '![](old.png)\n\nIntro with ![](inline.png) inside\n\n![](shot.png)\n\n![](/assets/clip.mp4)\n\n![[assets/wiki.png]]\n',
    );

    expect(page.editor.getHTML()).toContain('shot.png');
    expect(page.arriving()).toEqual([
      'assets/clip.mp4',
      'assets/wiki.png',
      'notes/inline.png',
      'notes/shot.png',
    ]);
  });

  test('an embed node a collaborator inserts is noted at the path it renders, not resolved against the page', async () => {
    const page = await openPage('notes/page', 'Intro\n', [
      'assets/diagram.png',
      'notes/diagram.png',
      'diagram.png',
    ]);

    await page.peerWrites({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Intro ' },
            {
              type: 'wikiLinkEmbed',
              attrs: { target: 'diagram.png', resolvedSrc: '/assets/diagram.png' },
            },
          ],
        },
      ],
    });

    expect(page.editor.getJSON().content?.[0]?.content?.[1]?.type).toBe('wikiLinkEmbed');
    expect(page.arriving()).toEqual(['assets/diagram.png']);
  });

  test('a link the user inserts in this window is not noted', async () => {
    const page = await openPage('page', 'Intro\n', ['local.png']);

    act(() => {
      page.editor.commands.insertContentAt(
        page.editor.state.doc.content.size,
        markdown.parse('![](local.png)\n').content ?? [],
      );
    });
    await tick();

    expect(page.editor.getHTML()).toContain('local.png');
    expect(page.arriving()).toEqual([]);
  });

  test('a collaborator editing around a link that was already on the page does not note it', async () => {
    const page = await openPage('page', 'hello ![](gone.png) there\n', ['gone.png']);

    await page.peerWrites('hello, world ![](gone.png) and there\n');

    expect(page.editor.getText()).toContain('hello, world');
    expect(page.arriving()).toEqual([]);
  });
});

describe('asset views watching an arriving link', () => {
  test('a view of one asset path re-renders when that path arrives, not when another one does', () => {
    let renders = 0;
    renderHook(() => {
      renders += 1;
      return [useImageTargetExistence('/assets/a.png'), useAssetUploadViewForPath('assets/a.png')];
    });
    const before = renders;

    act(() => noteArrivedAssetLinks(['assets/b.png']));
    expect(renders).toBe(before);

    act(() => noteArrivedAssetLinks(['assets/a.png']));
    expect(renders).toBe(before + 1);
  });
});
