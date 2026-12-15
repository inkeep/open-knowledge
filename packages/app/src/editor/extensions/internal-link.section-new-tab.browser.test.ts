import { createTargetNamespace } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { documentIndexOf } from '../document-index';
import { getInteractionLayer } from '../interaction-layer-host';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from '../page-list-cache';
import { InternalLink } from './internal-link';
import { markIdentityKey } from './mark-identity';
import { toWikiLinkSlug } from './wiki-link-helpers';

const PAGES = createTargetNamespace('document', ['R2Code', 'notes/plan']);
const liveEditors = new Set<Editor>();

beforeEach(() => {
  __resetPageListCacheForTests();
  setPageListCache({
    pages: PAGES,
    folderPaths: createTargetNamespace('folder', ['notes']),
    assetPaths: createTargetNamespace('file', []),
    filePaths: createTargetNamespace('file', []),
    pagesBySlug: buildPagesBySlugIndex(PAGES, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(PAGES, toWikiLinkSlug),
    documentIndex: documentIndexOf(
      new Map(Array.from(PAGES, (page) => [page, storedDocumentPath(`${page}.md`)])),
      true,
    ),
  });
  window.location.hash = '#/R2Code.md';
});

afterEach(() => {
  for (const editor of liveEditors) editor.destroy();
  liveEditors.clear();
  document.body.replaceChildren();
  __resetPageListCacheForTests();
  vi.restoreAllMocks();
  window.location.hash = '';
});

function newTabActivation(href: string): () => boolean | undefined {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    content: `<p><a href="${href}">go</a></p>`,
    extensions: [
      StarterKit.configure({ link: false }),
      InternalLink.configure({ docName: 'R2Code' }),
    ],
  });
  liveEditors.add(editor);
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)));

  const nodeId = [...(markIdentityKey.getState(editor.state)?.byId.keys() ?? [])][0];
  if (nodeId === undefined) throw new Error(`setup: no link mark id parsed for href ${href}`);
  const registration = getInteractionLayer(editor).getRegistration(nodeId);
  if (!registration?.handlePrimary) {
    throw new Error('setup: link mark did not register a handlePrimary hook');
  }
  return () => registration.handlePrimary?.({ nodeId, type: 'link', newTab: true });
}

describe('a Cmd/Ctrl click on a rich-text section link', () => {
  test.each([
    { href: 'notes/plan.md#my%20heading', opened: '#/notes/plan.md#my%20heading' },
    { href: '#my%20heading', opened: '#/R2Code.md#my%20heading' },
  ])('$href opens a new tab at the heading, decoded once', ({ href, opened }) => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const activate = newTabActivation(href);

    expect(activate()).toBe(true);
    expect(open).toHaveBeenCalledWith(opened, '_blank', 'noopener,noreferrer');
  });
});
