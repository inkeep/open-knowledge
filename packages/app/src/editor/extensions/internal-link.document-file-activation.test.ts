import { createTargetNamespace } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { documentIndexOf } from '../document-index';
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

const PAGES = createTargetNamespace('document', ['R2Code', 'docs/script.py', 'code/data.json']);

function listedAt(paths: Record<string, string>) {
  return documentIndexOf(
    new Map(Object.entries(paths).map(([docName, path]) => [docName, storedDocumentPath(path)])),
    true,
  );
}

beforeEach(() => {
  __resetPageListCacheForTests();
  setPageListCache({
    pages: PAGES,
    documentIndex: listedAt({
      R2Code: 'R2Code.md',
      'docs/script.py': 'docs/script.py',
      'code/data.json': 'code/data.json',
    }),
    folderPaths: createTargetNamespace('folder', ['docs', 'code', 'media']),
    assetPaths: createTargetNamespace('file', ['media/photo.png']),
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

function mountLink(href: string): {
  activate: (newTab?: boolean) => boolean | undefined;
  currentHash: () => string;
} {
  const host = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    content: `<p><a href="${href}">go</a></p>`,
    extensions: [
      StarterKit.configure({ link: false }),
      InternalLink.configure({ docName: 'R2Code.md' }),
    ],
  });
  liveEditors.add(editor);

  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)));

  const nodeId = [...(markIdentityKey.getState(editor.state)?.byId.keys() ?? [])][0];
  if (nodeId === undefined) {
    throw new Error(`setup: no link mark id parsed for href ${href}`);
  }
  const registration = getInteractionLayer(editor).getRegistration(nodeId);
  if (!registration?.handlePrimary) {
    throw new Error('setup: link mark did not register a handlePrimary hook');
  }
  return {
    activate: (newTab = false) => registration.handlePrimary?.({ nodeId, type: 'link', newTab }),
    currentHash: () => globalThis.window.location.hash,
  };
}

describe('markdown link whose path has a file extension and names a document', () => {
  test('a plain click opens the document', () => {
    const { activate, currentHash } = mountLink('docs/script.py');

    expect(activate(false)).toBe(true);
    expect(currentHash()).toBe('#/docs/script.py');
  });

  test('a Cmd/Ctrl click opens the document in a new app tab', () => {
    const open = vi.fn(() => null);
    const w = globalThis.window as unknown as { open: unknown };
    const originalOpen = w.open;
    w.open = open;
    try {
      const { activate, currentHash } = mountLink('code/data.json');

      expect(activate(true)).toBe(true);
      expect(open).toHaveBeenCalledWith('#/code/data.json', '_blank', 'noopener,noreferrer');
      expect(currentHash()).toBe('');
    } finally {
      w.open = originalOpen;
    }
  });

  test('a link to a path that is neither a document nor a file still returns false', () => {
    const { activate, currentHash } = mountLink('code/missing.py');

    expect(activate(false)).toBe(false);
    expect(currentHash()).toBe('');
  });

  test('a link to an uploaded asset keeps opening the asset preview', () => {
    const { activate, currentHash } = mountLink('media/photo.png');

    expect(activate(false)).toBe(true);
    expect(currentHash()).toBe('#/__asset__/media/photo.png');
  });
});
