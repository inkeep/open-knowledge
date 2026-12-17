import { MarkdownManager } from '@inkeep/openknowledge-core';
import { act, cleanup, renderHook } from '@testing-library/react';
import { Editor, type JSONContent } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { Plugin } from '@tiptap/pm/state';
import { updateYFragment } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import {
  noteArrivedAssetLinks,
  onArrivingAssetLinksNeedListing,
  resetArrivingAssetLinks,
  useArrivingAssetLink,
} from '@/lib/arriving-asset-links';
import { useAssetUploadViewForPath } from '../components/asset-upload-view';
import { useImageTargetExistence } from '../components/image-target-existence';
import { setEditorPath } from './doc-context';
import { sharedExtensions } from './shared';

const markdown = new MarkdownManager({ extensions: sharedExtensions });
function seed(doc: Y.Doc, schema: Editor['schema'], source: string | JSONContent): void {
  updateYFragment(
    doc,
    doc.getXmlFragment('default'),
    schema.nodeFromJSON(typeof source === 'string' ? markdown.parse(source) : source),
    { mapping: new Map(), isOMark: new Map() },
  );
}

async function openPage(documentPath: string, source: string, watched: readonly string[] = []) {
  const doc = new Y.Doc();
  const host = document.createElement('div');
  document.body.append(host);
  onTestFinished(() => {
    doc.destroy();
    host.remove();
  });

  const seedEditor = new Editor({ extensions: sharedExtensions });
  try {
    seed(doc, seedEditor.schema, source);
  } finally {
    seedEditor.destroy();
  }
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, Collaboration.configure({ document: doc })],
  });
  onTestFinished(() => editor.destroy());
  setEditorPath(editor, documentPath);
  await expect.poll(() => editor.isInitialized).toBe(true);

  const views = watched.map(
    (path) => [path, renderHook(() => useArrivingAssetLink(path))] as const,
  );
  return {
    editor,
    peerWrites(next: string | JSONContent) {
      const peer = new Y.Doc();
      try {
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
        seed(peer, editor.schema, next);
        act(() =>
          Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)), 'peer'),
        );
      } finally {
        peer.destroy();
      }
    },
    arriving: () =>
      views
        .filter(([, view]) => view.result.current)
        .map(([path]) => path)
        .sort(),
  };
}

function afterWorkTheEditScheduled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
});

afterEach(() => {
  cleanup();
  resetArrivingAssetLinks();
  window.history.replaceState(null, '', '/');
});

test('a link a collaborator adds is already arriving when the editor view first shows it', async () => {
  let noted = false;
  onTestFinished(
    onArrivingAssetLinksNeedListing(() => {
      noted = true;
    }),
  );
  const { editor, peerWrites } = await openPage('notes/page', 'Intro\n');
  expect(editor.state.doc.textContent).toBe('Intro');

  const notedWhenShown: boolean[] = [];
  editor.registerPlugin(
    new Plugin({
      view: () => ({
        update: () => {
          if (notedWhenShown.length === 0 && editor.getHTML().includes('shot.png'))
            notedWhenShown.push(noted);
        },
      }),
    }),
  );
  expect(noted).toBe(false);

  peerWrites('Intro\n\n![](shot.png)\n');

  expect(editor.getHTML()).toContain('shot.png');
  expect(noted).toBe(true);
  expect(notedWhenShown).toEqual([true]);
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

    page.peerWrites(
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

    page.peerWrites({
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

    expect(page.editor.getHTML()).toContain('local.png');
    await afterWorkTheEditScheduled();
    expect(page.arriving()).toEqual([]);
  });

  test('a collaborator editing around a link that was already on the page does not note it', async () => {
    const page = await openPage('page', 'hello ![](gone.png) there\n', ['gone.png']);

    page.peerWrites('hello, world ![](gone.png) and there\n');

    expect(page.editor.getText()).toContain('hello, world');
    await afterWorkTheEditScheduled();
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
