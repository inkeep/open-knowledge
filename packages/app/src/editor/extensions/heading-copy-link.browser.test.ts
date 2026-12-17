import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, expect, test, vi } from 'vitest';
import { copyLinkForHash } from '@/lib/document-link';
import { HeadingAnchors } from './heading-anchors';
import { HeadingCopyLink } from './heading-copy-link';

vi.mock('@/lib/document-link', () => ({ copyLinkForHash: vi.fn() }));

const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  document.body.replaceChildren();
  vi.mocked(copyLinkForHash).mockClear();
});

function clickHeadingLink(documentPath: string): void {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: [StarterKit, HeadingAnchors, HeadingCopyLink.configure({ documentPath })],
    content: '<h2>Intro</h2><p>Body</p>',
  });
  editors.push(editor);
  const marker = host.querySelector<HTMLElement>('.ok-heading-link');
  if (marker === null) throw new Error('setup: the heading rendered no copy-link marker');
  marker.click();
}

test('the copy link of a page heading addresses the page file and the heading', () => {
  clickHeadingLink('guides/setup.md');

  expect(copyLinkForHash).toHaveBeenCalledExactlyOnceWith('#/guides/setup.md#intro');
});

test('the copy link of a page the listing has not named yet addresses its own file', () => {
  clickHeadingLink('drafts/unlisted.mdx');

  expect(copyLinkForHash).toHaveBeenCalledExactlyOnceWith('#/drafts/unlisted.mdx#intro');
});
