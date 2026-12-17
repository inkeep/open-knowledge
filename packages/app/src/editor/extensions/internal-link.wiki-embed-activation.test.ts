import { createTargetNamespace } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { getInteractionLayer } from '../interaction-layer-host';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from '../page-list-cache';
import { installDomGlobals } from '../walk-currency-test-harness';
import { InternalLink } from './internal-link';
import { markIdentityKey } from './mark-identity';
import { toWikiLinkSlug } from './wiki-link-helpers';

let restoreDomGlobals: (() => void) | null = null;

beforeAll(() => {
  restoreDomGlobals = installDomGlobals();
});

afterAll(() => {
  restoreDomGlobals?.();
  restoreDomGlobals = null;
});

const liveEditors = new Set<Editor>();

const PAGES = createTargetNamespace('document', ['R2Wiki', 'sub/deep/Rel']);

beforeEach(() => {
  __resetPageListCacheForTests();
  setPageListCache({
    pages: PAGES,
    folderPaths: createTargetNamespace('folder', ['media', 'Assets', 'Assets/Mixed', 'sub']),
    assetPaths: createTargetNamespace('file', [
      'media/photo.png',
      'Assets/Mixed/pic.png',
      'a/b/twin.png',
      'zz/twin.png',
    ]),
    filePaths: createTargetNamespace('file', []),
    pagesBySlug: buildPagesBySlugIndex(PAGES, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(PAGES, toWikiLinkSlug),
  });
  globalThis.window.location.hash = '';
});

afterEach(() => {
  for (const editor of liveEditors) editor.destroy();
  liveEditors.clear();
  __resetPageListCacheForTests();
});

function mountInlineEmbed(target: string, documentPath: string, href = target) {
  const host = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    content: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: target,
              marks: [{ type: 'link', attrs: { href, target, sourceForm: 'wikiembed' } }],
            },
          ],
        },
      ],
    },
    extensions: [StarterKit.configure({ link: false }), InternalLink.configure({ documentPath })],
  });
  liveEditors.add(editor);
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)));
  const nodeId = [...(markIdentityKey.getState(editor.state)?.byId.keys() ?? [])][0];
  if (nodeId === undefined) throw new Error(`setup: no link mark id for ${target}`);
  const registration = getInteractionLayer(editor).getRegistration(nodeId);
  if (!registration?.handlePrimary) throw new Error('setup: no handlePrimary hook');
  return {
    activate: (newTab = false) => registration.handlePrimary?.({ nodeId, type: 'link', newTab }),
    currentHash: () => globalThis.window.location.hash,
  };
}

describe('clicking an inline wiki embed the server left unresolved', () => {
  test('a folder-case target opens the stored file', () => {
    const { activate, currentHash } = mountInlineEmbed('assets/mixed/pic.png', 'R2Wiki');

    expect(activate(false)).toBe(true);
    expect(currentHash()).toBe('#/__asset__/Assets/Mixed/pic.png');
  });

  test('a folder target from a nested document resolves from the project root', () => {
    const { activate, currentHash } = mountInlineEmbed('media/photo.png', 'sub/deep/Rel');

    expect(activate(false)).toBe(true);
    expect(currentHash()).toBe('#/__asset__/media/photo.png');
  });

  test('a bare file name opens the file the server rule picks for this document', () => {
    const fromRoot = mountInlineEmbed('twin.png', 'R2Wiki');
    expect(fromRoot.activate(false)).toBe(true);
    expect(fromRoot.currentHash()).toBe('#/__asset__/zz/twin.png');

    globalThis.window.location.hash = '';
    const fromA = mountInlineEmbed('twin.png', 'a/Near');
    expect(fromA.activate(false)).toBe(true);
    expect(fromA.currentHash()).toBe('#/__asset__/a/b/twin.png');
  });

  test('a missing target still returns false', () => {
    const { activate, currentHash } = mountInlineEmbed('media/nothere.png', 'R2Wiki');

    expect(activate(false)).toBe(false);
    expect(currentHash()).toBe('');
  });
});
