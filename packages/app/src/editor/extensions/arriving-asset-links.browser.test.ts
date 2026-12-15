import { MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { Plugin } from '@tiptap/pm/state';
import { updateYFragment } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  onArrivingAssetLinksNeedListing,
  resetArrivingAssetLinks,
} from '@/lib/arriving-asset-links';
import { setEditorDocName } from './doc-context';
import { sharedExtensions } from './shared';

const markdown = new MarkdownManager({ extensions: sharedExtensions });
const cleanups: (() => void)[] = [];

beforeEach(() => {
  window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  resetArrivingAssetLinks();
  window.history.replaceState(null, '', '/');
  document.body.replaceChildren();
});

function seed(doc: Y.Doc, schema: Editor['schema'], source: string): void {
  updateYFragment(doc, doc.getXmlFragment('default'), schema.nodeFromJSON(markdown.parse(source)), {
    mapping: new Map(),
    isOMark: new Map(),
  });
}

function hasImage(editor: Editor, src: string): boolean {
  return editor.getHTML().includes(src);
}

test('a link a collaborator adds is already arriving when the editor view first shows it', async () => {
  let noted = false;
  cleanups.push(
    onArrivingAssetLinksNeedListing(() => {
      noted = true;
    }),
  );
  const doc = new Y.Doc();
  const seedEditor = new Editor({ extensions: sharedExtensions });
  seed(doc, seedEditor.schema, 'Intro\n');
  seedEditor.destroy();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, Collaboration.configure({ document: doc })],
  });
  setEditorDocName(editor, 'notes/page');
  cleanups.push(() => editor.destroy());
  await expect.poll(() => editor.state.doc.textContent).toBe('Intro');

  const notedWhenShown: boolean[] = [];
  editor.registerPlugin(
    new Plugin({
      view: () => ({
        update: () => {
          if (notedWhenShown.length === 0 && hasImage(editor, 'shot.png'))
            notedWhenShown.push(noted);
        },
      }),
    }),
  );
  expect(noted).toBe(false);

  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  seed(peer, editor.schema, 'Intro\n\n![](shot.png)\n');
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)), 'peer');

  await expect.poll(() => hasImage(editor, 'shot.png')).toBe(true);
  expect(noted).toBe(true);
  expect(notedWhenShown).toEqual([true]);
});
