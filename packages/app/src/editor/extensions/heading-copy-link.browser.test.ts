import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, expect, test, vi } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { copyLinkForHash } from '@/lib/document-link';
import { HeadingAnchors } from './heading-anchors';
import { HeadingCopyLink } from './heading-copy-link';

vi.mock('@/lib/document-link', () => ({ copyLinkForHash: vi.fn() }));

const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  document.body.replaceChildren();
  __resetPageListCacheForTests();
  vi.mocked(copyLinkForHash).mockClear();
});

function clickHeadingLink(docName: string): void {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: [StarterKit, HeadingAnchors, HeadingCopyLink.configure({ docName })],
    content: '<h2>Intro</h2><p>Body</p>',
  });
  editors.push(editor);
  const marker = host.querySelector<HTMLElement>('.ok-heading-link');
  if (marker === null) throw new Error('setup: the heading rendered no copy-link marker');
  marker.click();
}

test('the copy link of a listed page heading addresses the page file and the heading', () => {
  setPageListCache({
    pages: new Set(['guides/setup']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(
      new Map([['guides/setup', storedDocumentPath('guides/setup.md')]]),
      true,
    ),
  });

  clickHeadingLink('guides/setup');

  expect(copyLinkForHash).toHaveBeenCalledExactlyOnceWith('#/guides/setup.md#intro');
});

test('the copy link of a page the listing does not hold copies nothing', () => {
  setPageListCache({
    pages: new Set(['guides/setup']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(
      new Map([['guides/setup', storedDocumentPath('guides/setup.md')]]),
      true,
    ),
  });

  clickHeadingLink('drafts/unlisted');

  expect(copyLinkForHash).not.toHaveBeenCalled();
});
